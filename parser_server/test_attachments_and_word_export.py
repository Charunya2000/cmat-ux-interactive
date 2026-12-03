"""
Automated tests for:
1. Outlook .msg parsing (including real workspace .msg sample if present)
2. .zip container unpacking + DOCX embedded file & hidden SharePoint hyperlink extraction
3. Companion-file matching for SharePoint links
4. /add-word-comments answer replacement (bold + yellow highlight) and comment injection
"""

import asyncio
import io
import json
import threading
import zipfile
from pathlib import Path

from docx import Document
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from fastapi.testclient import TestClient
from lxml import etree

from attachment_resolver import ingest_upload_batch
from parse_file import app, decrypt_office_bytes, parse_file


def _build_docx_with_sharepoint_link_and_embedding() -> bytes:
    doc = Document()
    p_q1 = doc.add_paragraph("Q1: Describe your provider network.")
    p_a1 = doc.add_paragraph("Response: Initial draft network answer.")

    p_q2 = doc.add_paragraph("Q2: Attach your fee schedule.")
    p_a2 = doc.add_paragraph("Response: See ")
    r_id = p_a2.part.relate_to(
        "https://kp.sharepoint.com/:x:/r/sites/CMAT/Shared%20Documents/KP_Fee_Schedule_2026.xlsx",
        RT.HYPERLINK,
        is_external=True,
    )
    hyperlink = OxmlElement("w:hyperlink")
    hyperlink.set(qn("r:id"), r_id)
    new_run = OxmlElement("w:r")
    r_text = OxmlElement("w:t")
    r_text.text = "Exhibit B Fee Schedule"
    new_run.append(r_text)
    hyperlink.append(new_run)
    p_a2._p.append(hyperlink)

    buf = io.BytesIO()
    doc.save(buf)
    base_docx = buf.getvalue()

    # Inject an embedded CSV inside word/embeddings/ to verify embedded extraction
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(base_docx), "r") as zin, zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            zout.writestr(item, zin.read(item.filename))
        zout.writestr("word/embeddings/Embedded_Roster.csv", b"Region,Providers\nMid-Atlantic,1850\n")
    return out.getvalue()


def test_docx_embedded_and_sharepoint_link_resolution():
    docx_bytes = _build_docx_with_sharepoint_link_and_embedding()

    # 1. Without companion file -> embedded CSV extracted, SharePoint link flagged unresolved
    batch1 = ingest_upload_batch(
        [("Proposal.docx", docx_bytes)],
        parse_file,
        decrypt_fn=decrypt_office_bytes,
    )
    assert any(a["name"] == "Embedded_Roster.csv" for a in batch1["attachments"])
    assert "1850" in batch1["rawText"]
    assert len(batch1["unresolvedLinks"]) == 1
    assert batch1["unresolvedLinks"][0]["displayName"] == "KP_Fee_Schedule_2026.xlsx"
    assert batch1["unresolvedLinks"][0]["isSharePoint"] is True

    # 2. With companion file uploaded -> SharePoint link auto-matched and cleared!
    batch2 = ingest_upload_batch(
        [
            ("Proposal.docx", docx_bytes),
            ("KP_Fee_Schedule_2026.csv", b"Plan,PEPM\nHMO,$42.50\n"),
        ],
        parse_file,
        decrypt_fn=decrypt_office_bytes,
    )
    assert len(batch2["unresolvedLinks"]) == 0
    assert any(a["kind"] == "sharepoint-companion" for a in batch2["attachments"])


def test_zip_container_unpacking():
    zbuf = io.BytesIO()
    with zipfile.ZipFile(zbuf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("Main_RFP.txt", b"Q1: Confirm HIPAA compliance.\nResponse: Yes, fully compliant.")
        zf.writestr("Exhibit_A.csv", b"Metric,Target\nClaims Accuracy,99.2%")

    batch = ingest_upload_batch([("RFP_Bundle.zip", zbuf.getvalue())], parse_file)
    assert "Main_RFP.txt" in batch["fileNames"]
    assert "Exhibit_A.csv" in batch["fileNames"]
    assert "99.2%" in batch["rawText"]


def test_real_msg_file_if_present():
    sample_msg = Path(__file__).resolve().parent.parent / "source_files" / "ID 15 - PC Assignment Email.msg"
    if not sample_msg.exists():
        return
    res = parse_file(sample_msg.name, sample_msg.read_bytes())
    assert res["error"] is None
    assert "## Email:" in res["text"]
    assert len(res["text"]) > 50


def test_add_word_comments_replaces_final_answer_and_handles_no_comment():
    docx_bytes = _build_docx_with_sharepoint_link_and_embedding()
    client = TestClient(app)

    comments_payload = [
        {
            "questionText": "Q1: Describe your provider network.",
            "userComment": "",  # Final answer ONLY — previously skipped by backend!
            "finalAnswer": "Kaiser Permanente provides 24,000+ physicians across integrated medical centers.",
            "originalResponses": ["Initial draft network answer."],
        },
        {
            "questionText": "Q2: Attach your fee schedule.",
            "userComment": "Verify Exhibit B matches underwriting sign-off.",
            "finalAnswer": "",
            "originalResponses": [],
        },
    ]

    resp = client.post(
        "/add-word-comments",
        files={"file": ("Proposal.docx", docx_bytes, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
        data={"comments": json.dumps(comments_payload)},
    )
    assert resp.status_code == 200
    assert resp.headers.get("X-Replaced-Count") == "1"
    assert resp.headers.get("X-Injected-Count") == "1"

    with zipfile.ZipFile(io.BytesIO(resp.content)) as out_zip:
        doc_xml = out_zip.read("word/document.xml").decode("utf-8")
        comments_xml = out_zip.read("word/comments.xml").decode("utf-8")
        # Verify finalAnswer replaced old response and applied yellow highlight + bold
        assert "24,000+ physicians" in doc_xml
        assert "Initial draft network answer." not in doc_xml
        assert 'w:val="yellow"' in doc_xml
        assert "Verify Exhibit B matches underwriting sign-off." in comments_xml
        # Verify valid XML structure
        etree.fromstring(doc_xml.encode("utf-8"))


def test_qa_chat_accepts_dict_or_string_qareview_and_qa_sessions_preserves_preqa_metadata(monkeypatch, tmp_path):
    import parse_file as pf

    monkeypatch.setattr(pf, "call_llm_chat", lambda messages, **kwargs: "1. **Style Guide Summary** - Ready.\n4. **Final action** - Ready for QA.")
    client = TestClient(app)

    # 1. /qa-chat with dict qaReview
    r_dict = client.post(
        "/qa-chat",
        json={
            "question": "Review selected item",
            "qaReview": {"selectedItem": {"id": 1, "question": "Q1", "responses": [{"label": "Response", "value": "Yes."}]}},
            "rawText": "",
        },
    )
    assert r_dict.status_code == 200
    assert "Style Guide Summary" in r_dict.json()["answer"]

    # 2. /qa-chat with string qaReview (used by Track Changes / legacy callers) — must NOT return 422!
    r_str = client.post(
        "/qa-chat",
        json={
            "question": "Compare Pre-QA vs Post-QA",
            "qaReview": "",
            "rawText": "Q1: Pre vs Post",
        },
    )
    assert r_str.status_code == 200

    # 3. /compare with preQaResponse + currentResponse JSON parsing
    monkeypatch.setattr(
        pf,
        "call_llm_chat",
        lambda messages, **kwargs: '```json\n{"addressed":["Expanded KP acronym"],"not_addressed":[],"new_suggestions":[],"addressed_pct":100,"not_addressed_pct":0,"overall_summary":"All Pre-QA style items resolved."}\n```',
    )
    r_cmp = client.post(
        "/compare",
        json={
            "question": "Describe care coordination.",
            "preQaResponse": "KP coordinates care.",
            "currentResponse": "Kaiser Permanente coordinates care.",
            "preQaReview": "Replace KP acronym.",
            "currentReview": "Ready for QA.",
        },
    )
    assert r_cmp.status_code == 200
    assert r_cmp.json()["addressed_pct"] == 100

    # 4. /qa-sessions shallow merge preserves __preQaTag and __preQaRef across item auto-saves
    test_key = "__unit_test_post_qa.docx"
    try:
        client.post(
            "/qa-sessions",
            json={test_key: {"__preQaRef": "__unit_test_pre_qa.docx", "__preQaRefData": {"qa-1": {"question": "Q1", "finalAnswer": "Old"}}}},
        )
        # Subsequent auto-save from QaReaderPane only sends __contentHash + qa-1
        client.post(
            "/qa-sessions",
            json={test_key: {"__contentHash": "abc123", "qa-1": {"question": "Q1", "finalAnswer": "New"}}},
        )
        saved = client.get("/qa-sessions").json().get(test_key, {})
        assert saved.get("__preQaRef") == "__unit_test_pre_qa.docx"
        assert saved.get("__preQaRefData", {}).get("qa-1", {}).get("finalAnswer") == "Old"
        assert saved.get("qa-1", {}).get("finalAnswer") == "New"
    finally:
        client.delete(f"/qa-sessions/{test_key}")


def test_upload_routes_parse_off_event_loop_and_preserve_password_error(monkeypatch):
    import parse_file as server
    from fastapi import HTTPException, UploadFile
    import pytest

    event_thread = threading.get_ident()

    def ingest(uploads, parser, *, password, decrypt_fn):
        assert threading.get_ident() != event_thread
        assert uploads == [("draft.pdf", b"test")]
        assert password == "attempt"
        return {"errors": ["PASSWORD_INVALID"]}

    monkeypatch.setattr(server, "ingest_upload_batch", ingest)
    for route in (server.extract, server.extract_profile):
        upload = UploadFile(io.BytesIO(b"test"), filename="draft.pdf")
        with pytest.raises(HTTPException) as exc:
            asyncio.run(route(files=[upload], password="attempt"))
        assert (exc.value.status_code, exc.value.detail) == (422, "PASSWORD_INVALID")


def test_atomic_write_json_cleans_up_tmp_file_on_replace_failure(monkeypatch, tmp_path):
    import os
    import pytest
    import parse_file as pf

    target = tmp_path / "qa_sessions.json"
    monkeypatch.setattr(os, "replace", lambda src, dst: (_ for _ in ()).throw(OSError("replace failed")))
    with pytest.raises(OSError, match="replace failed"):
        pf._atomic_write_json(target, {"a": 1}, indent=2)
    assert list(tmp_path.glob("*.tmp")) == []
    assert not target.exists()


def test_qa_sessions_file_helpers_serialize_concurrent_writes(tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    import parse_file as pf

    sessions_path = tmp_path / "qa_sessions.json"

    def worker(i: int):
        pf._merge_qa_sessions_file(sessions_path, {f"file_{i}.docx": {"qa-1": {"finalAnswer": f"ans-{i}"}}})

    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(worker, range(24)))

    stored = pf._read_qa_sessions_file(sessions_path)
    assert len(stored) == 24
    for i in range(24):
        assert stored[f"file_{i}.docx"]["qa-1"]["finalAnswer"] == f"ans-{i}"

    removed, remaining = pf._delete_qa_session_file(sessions_path, "file_0.docx")
    assert removed is True
    assert "file_0.docx" not in remaining
    assert len(remaining) == 23

def test_oversized_office_zip_is_rejected_before_parsing(monkeypatch):
    import attachment_resolver

    monkeypatch.setattr(attachment_resolver, "MAX_ZIP_DECOMPRESSED_BYTES", 1024 * 1024)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
        zf.writestr("word/document.xml", b"\0" * (2 * 1024 * 1024))
    result = parse_file("bomb.docx", buf.getvalue())
    assert result["text"] == ""
    assert "allowed size" in result["error"]
    assert "PASSWORD" not in result["error"]


def test_graph_link_fetch_is_off_unless_enabled(monkeypatch):
    from attachment_resolver import try_fetch_sharepoint_via_graph

    monkeypatch.setenv("MS_GRAPH_ACCESS_TOKEN", "token-that-must-not-be-used")
    monkeypatch.delenv("CMAT_ENABLE_GRAPH_LINK_FETCH", raising=False)
    name, data, reason = try_fetch_sharepoint_via_graph("https://kp.sharepoint.com/sites/Finance/secret.xlsx")
    assert name is None and data is None
    assert "upload the linked file" in reason


def test_cors_rejects_arbitrary_azurewebsites_origin():
    client = TestClient(app)
    headers = {"Access-Control-Request-Method": "POST"}
    evil = client.options("/extract", headers={**headers, "Origin": "https://attacker.azurewebsites.net"})
    assert "access-control-allow-origin" not in evil.headers
    local = client.options("/extract", headers={**headers, "Origin": "http://localhost:5173"})
    assert local.headers.get("access-control-allow-origin") == "http://localhost:5173"


def test_ai_routes_are_rate_limited_per_client(monkeypatch):
    monkeypatch.setenv("CMAT_API_KEY", "")
    monkeypatch.setenv("CMAT_AI_RATE_LIMIT_PER_MIN", "1")
    monkeypatch.setenv("CMAT_TRUST_FORWARDED_FOR", "true")
    client = TestClient(app)
    headers = {"X-Forwarded-For": "203.0.113.77"}
    first = client.post("/chat/rate-limit-probe", headers=headers)
    second = client.post("/chat/rate-limit-probe", headers=headers)
    assert first.status_code == 404
    assert second.status_code == 429
    assert int(second.headers["retry-after"]) >= 1
    other = client.post("/chat/rate-limit-probe", headers={"X-Forwarded-For": "203.0.113.78"})
    assert other.status_code == 404

def test_zip_member_lying_about_size_is_rejected():
    from attachment_resolver import ArchiveTooLargeError, ensure_zip_within_limits

    buf = io.BytesIO()
    payload = b"\0" * (4 * 1024 * 1024)
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("word/document.xml", payload)
    data = bytearray(buf.getvalue())
    # Patch the declared uncompressed size (local + central headers) down to 64 bytes.
    real = len(payload).to_bytes(4, "little")
    fake = (64).to_bytes(4, "little")
    assert data.count(real) >= 2
    data = bytes(data).replace(real, fake)
    try:
        ensure_zip_within_limits(data, "liar.docx")
    except ArchiveTooLargeError as exc:
        assert "allowed size" in str(exc)
    else:
        raise AssertionError("header-forged zip member was not rejected")


def test_rate_limit_keys_on_proxy_appended_hop(monkeypatch):
    monkeypatch.setenv("CMAT_API_KEY", "")
    monkeypatch.setenv("CMAT_AI_RATE_LIMIT_PER_MIN", "1")
    monkeypatch.setenv("CMAT_TRUST_FORWARDED_FOR", "true")
    client = TestClient(app)
    first = client.post("/chat/spoof-probe", headers={"X-Forwarded-For": "1.1.1.1, 198.51.100.9:5555"})
    spoofed = client.post("/chat/spoof-probe", headers={"X-Forwarded-For": "2.2.2.2, 198.51.100.9:6666"})
    assert first.status_code == 404
    assert spoofed.status_code == 429


def test_chunked_upload_without_length_is_rejected(monkeypatch):
    monkeypatch.setenv("CMAT_API_KEY", "")
    client = TestClient(app)

    def body():
        yield b"chunk"

    response = client.post(
        "/extract",
        content=body(),
        headers={"Content-Type": "multipart/form-data; boundary=x"},
    )
    assert response.status_code == 411

def test_extract_profile_skips_ai_when_every_file_failed(monkeypatch):
    import parse_file as pf

    monkeypatch.setenv("CMAT_API_KEY", "")
    called = []
    monkeypatch.setattr(pf, "extract_intake_profile_with_provider", lambda *a, **k: called.append(1) or {})
    client = TestClient(app)
    response = client.post("/extract-profile", files={"files": ("old.xls", b"\xd0\xcf\x11\xe0junk", "application/vnd.ms-excel")})
    assert response.status_code == 422
    assert response.json()["detail"]
    assert called == []
