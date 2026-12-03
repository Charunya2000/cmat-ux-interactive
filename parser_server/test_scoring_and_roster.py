"""
Tests for Stage 2 backend upgrades:
1. Criteria-aware deterministic chunk selection (_select_relevant_chunks) on >100k char documents.
2. Deterministic candidate scoring (_compute_score_from_candidates) with verbatim verification & deduplication.
3. Dynamic consultant roster API (/roster, /roster/upload-xlsx, DELETE /roster).
"""

from __future__ import annotations

import io
import sys
from pathlib import Path

import openpyxl
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent))

import parse_file as pf


def test_select_relevant_chunks_preserves_middle_criterion_evidence():
    filler_block = ("General corporate history and standard introductory narrative. " * 45).strip()
    head_section = "## Overview\nKaiser Permanente Overview\n\n" + "\n\n".join(filler_block for _ in range(18))
    critical_middle = (
        "## Provider Network & Specialty Access\n"
        "Q42: Describe your PCP and specialist network access guarantees.\n"
        "Response: Kaiser Permanente provides 3,850 PCPs and 9,200 specialists with a 98.2% geo-access match "
        "within 15 miles and a $2.25 PEPM administrative fee guarantee."
    )
    tail_section = "\n\n".join(filler_block for _ in range(18)) + "\n\n## Closing Attestation\nSigned by Authorized Officer."
    huge_doc = f"{head_section}\n\n{critical_middle}\n\n{tail_section}"
    assert len(huge_doc) > 95000

    selected = pf._select_relevant_chunks(
        huge_doc,
        criteria_labels=["Provider Network & Access", "Administrative Fee Guarantee"],
        max_chars=30000,
    )
    assert len(selected) <= 31000
    assert "3,850 PCPs and 9,200 specialists" in selected
    assert "$2.25 PEPM administrative fee guarantee" in selected
    # Determinism check: repeated calls return identical string
    selected_again = pf._select_relevant_chunks(
        huge_doc,
        criteria_labels=["Provider Network & Access", "Administrative Fee Guarantee"],
        max_chars=30000,
    )
    assert selected == selected_again


def test_compute_score_from_candidates_verifies_quotes_and_deduplicates():
    response_text = (
        "Kaiser Permanente maintains 3,500 PCPs within 15 miles across Northern Virginia "
        "and holds NCQA Distinction in Multicultural Health Care with 96.4% member retention."
    )

    # Real numeric & acronym quotes present in response_text
    verified_score = pf._compute_score_from_candidates(
        "Provider Network and Quality",
        strength_candidates=[
            {
                "evidenceQuote": "3,500 PCPs within 15 miles across Northern Virginia",
                "significance": "Quantifies local PCP network density",
                "criterionId": "provider-network",
                "subArea": "PCP Access",
            },
            # Duplicate of the exact same quote should NOT double-count +15
            {
                "evidenceQuote": "3,500 PCPs within 15 miles across Northern Virginia",
                "significance": "Duplicate candidate",
                "criterionId": "provider-network",
                "subArea": "PCP Access",
            },
            {
                "evidenceQuote": "NCQA Distinction in Multicultural Health Care with 96.4% member retention",
                "significance": "Accreditation and retention metric",
                "criterionId": "provider-network",
                "subArea": "Quality",
            },
        ],
        gap_candidates=[],
        response_text=response_text,
    )

    # Hallucinated quote that does NOT exist in response_text gets 0 strength credit
    hallucinated_score = pf._compute_score_from_candidates(
        "Provider Network and Quality",
        strength_candidates=[
            {
                "evidenceQuote": "12,000 hospitals in every county nationwide with $0 copay",
                "significance": "Invented claim not in document",
                "criterionId": "provider-network",
                "subArea": "Network",
            }
        ],
        gap_candidates=[
            {
                "missingItem": "Out-of-area specialist disruption analysis table",
                "verifiableByAbsence": True,
            },
            # Duplicate gap should not double-penalize
            {
                "missingItem": "Out-of-area specialist disruption analysis table",
                "verifiableByAbsence": True,
            },
        ],
        response_text=response_text,
    )

    assert verified_score == 80  # 50 base + 15 + 15; no criterion-name bonus
    assert hallucinated_score == 40  # 50 base + 0 hallucinated - 10 deduped gap


def test_approved_look_for_filter_excludes_unapproved_candidate_evidence():
    approved = [{"id": "network-explicit-1", "text": "Network access", "sourceQuote": "Network access"}]
    matching = {"lookForId": "network-explicit-1", "evidenceQuote": "Members have network access within 15 miles."}
    unapproved_id = {"lookForId": "network-suggestion-1", "evidenceQuote": "Network access for 3,500 providers."}
    mislabelled = {"lookForId": "network-explicit-1", "evidenceQuote": "Pharmacy mail-order turnaround is 2 days."}
    untagged = {"evidenceQuote": "Candidate without a guide reference."}
    candidates = [matching, unapproved_id, mislabelled, untagged]

    filtered = pf._filter_candidates_by_approved_look_fors(candidates, approved, "evidenceQuote")

    # An approved ID attached to unrelated content is rejected.
    assert filtered == [matching]
    # Provisional criteria (nothing approved) keep only untagged, broad evidence.
    assert pf._filter_candidates_by_approved_look_fors(candidates, [], "evidenceQuote") == [untagged]


def test_unapproved_gap_cannot_lower_score_via_approved_id():
    approved = [{"id": "svc-1", "text": "Response-time commitments", "sourceQuote": ""}]
    gaps = [
        {"lookForId": "svc-1", "missingItem": "County-level provider counts", "verifiableByAbsence": True},
        {"lookForId": "svc-1", "missingItem": "Response-time commitment for urgent calls", "verifiableByAbsence": True},
    ]

    kept = pf._filter_candidates_by_approved_look_fors(gaps, approved, "missingItem")
    assert kept == [gaps[1]]
    assert pf._compute_score_from_candidates("Service", [], kept, "text") == 40


def test_roster_xlsx_upload_and_lifecycle():
    assert pf.app is not None
    client = TestClient(pf.app)

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "PC Roster"
    ws.append(["Name", "Level", "Capsule", "Team Lead", "Capacity", "Active", "Avg Complexity", "Skills", "PTO"])
    ws.append([
        "Jordan Rivera",
        4,
        "Capsule II",
        "Keva Peairs",
        18,
        2,
        2.5,
        "colorado, consulting, self-funded",
        "2026-07-01 to 2026-07-05",
    ])
    ws.append([
        "Casey Kim",
        3,
        "Capsule I",
        "Melody Dennis",
        12,
        1,
        3.0,
        "mid-atlantic, fehb",
        "",
    ])
    buf = io.BytesIO()
    wb.save(buf)

    try:
        resp = client.post(
            "/roster/upload-xlsx",
            files={"file": ("CMAT_Roster_Test.xlsx", buf.getvalue(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["custom"] is True
        assert len(body["pcRoster"]) == 2
        assert len(body["qaRoster"]) == 2
        assert body["pcRoster"][0]["n"] == "Jordan Rivera"
        assert body["pcRoster"][0]["p"] == [["2026-07-01", "2026-07-05", "Jordan Rivera - PTO"]]
        # Auto-derived QA level = min(5, 4 + 1) = 5
        assert body["qaRoster"][0]["l"] == 5

        get_resp = client.get("/roster")
        assert get_resp.status_code == 200
        assert get_resp.json()["custom"] is True
    finally:
        del_resp = client.delete("/roster")
        assert del_resp.status_code == 200
        assert del_resp.json()["custom"] is False


def test_cmat_api_key_guard_and_upload_size_limit(monkeypatch):
    assert pf.app is not None
    client = TestClient(pf.app)

    monkeypatch.setenv("CMAT_API_KEY", "prod-secret-token-123")
    health_resp = client.get("/health")
    assert health_resp.status_code == 200
    assert health_resp.json()["authRequired"] is True

    unauth_resp = client.get("/roster")
    assert unauth_resp.status_code == 401

    unauth_title_resp = client.post("/generate-title", json={})
    assert unauth_title_resp.status_code == 401

    debug_off_resp = client.post(
        "/debug-docx",
        headers={"X-API-Key": "prod-secret-token-123"},
        files=[("file", ("x.docx", b"not-a-docx", "application/octet-stream"))],
    )
    assert debug_off_resp.status_code == 404

    bearer_resp = client.get("/roster", headers={"Authorization": "Bearer prod-secret-token-123"})
    assert bearer_resp.status_code == 200

    xkey_resp = client.get("/roster", headers={"X-API-Key": "prod-secret-token-123"})
    assert xkey_resp.status_code == 200

    monkeypatch.delenv("CMAT_API_KEY", raising=False)
    monkeypatch.setenv("CMAT_MAX_UPLOAD_MB", "1")

    oversized = b"A" * (1024 * 1024 + 2048)
    too_large_resp = client.post(
        "/extract",
        files=[("files", ("oversized.txt", oversized, "text/plain"))],
    )
    assert too_large_resp.status_code == 413


def test_mount_spa_dist_serves_index_and_assets(tmp_path: Path):
    from fastapi import FastAPI

    dist_dir = tmp_path / "dist"
    assets_dir = dist_dir / "assets"
    assets_dir.mkdir(parents=True)
    (dist_dir / "index.html").write_text("<!doctype html><title>CMAT SPA</title>", encoding="utf-8")
    (assets_dir / "app.js").write_text("console.log('cmat');", encoding="utf-8")

    spa_app = FastAPI()

    @spa_app.get("/health")
    def _health():
        return {"status": "ok"}

    assert pf.mount_spa_dist(spa_app, dist_dir) is True
    client = TestClient(spa_app)

    assert client.get("/health").json() == {"status": "ok"}
    root_resp = client.get("/")
    assert root_resp.status_code == 200
    assert "CMAT SPA" in root_resp.text

    asset_resp = client.get("/assets/app.js")
    assert asset_resp.status_code == 200
    assert "console.log('cmat')" in asset_resp.text

    # Unknown client-side route falls back to SPA index.html
    deep_resp = client.get("/intake/session-1")
    assert deep_resp.status_code == 200
    assert "CMAT SPA" in deep_resp.text


def test_score_with_rubric_llm_cache_miss_no_unbound_compact_prompt(monkeypatch):
    import json

    rubric_text = (
        "Evaluation Rubric\n"
        "1. Provider Network & Access | 50 points\n"
        "2. Cost and Fee Structure | 30 points\n"
        "3. Finalist Interviews | 20 points\n"
    )
    response_text = (
        "Q1: Describe your provider network.\n"
        "Response: Kaiser Permanente offers 3,500 PCPs within 15 miles across Virginia with 96.4% retention.\n"
        "Q2: Describe your fees.\n"
        "Response: Proposed $2.50 PEPM administrative fee."
    )

    locked = pf._parse_rubric_criteria(rubric_text)
    assert len(locked) == 3

    def _fake_llm_chat(messages, **kwargs):
        user_prompt = messages[-1]["content"]
        if "LOCKED RUBRIC CRITERIA" in user_prompt:
            return json.dumps({
                "rubricName": "Test County",
                "clientName": "Test County",
                "criteria": [
                    {
                        "id": locked[0]["id"],
                        "label": locked[0]["label"],
                        "weight": locked[0]["weight"],
                        "rationale": "Strong local network.",
                        "strengthCandidates": [
                            {
                                "evidenceQuote": "3,500 PCPs within 15 miles across Virginia with 96.4% retention",
                                "significance": "Quantifies network density",
                                "criterionId": locked[0]["id"],
                                "subArea": "Access",
                            }
                        ],
                        "gapCandidates": [],
                        "strengths": ["3,500 PCPs"],
                        "weaknesses": [],
                        "missingData": [],
                        "evidenceQuotes": ["3,500 PCPs within 15 miles across Virginia"],
                        "gaps": [],
                        "financial": False,
                        "postSubmission": False,
                    },
                    {
                        "id": locked[1]["id"],
                        "label": locked[1]["label"],
                        "weight": locked[1]["weight"],
                        "rationale": "Preliminary PEPM fee.",
                        "strengthCandidates": [
                            {
                                "evidenceQuote": "Proposed $2.50 PEPM administrative fee",
                                "significance": "Explicit admin fee",
                                "criterionId": locked[1]["id"],
                                "subArea": "Fees",
                            }
                        ],
                        "gapCandidates": [],
                        "strengths": [],
                        "weaknesses": [],
                        "missingData": [],
                        "evidenceQuotes": [],
                        "gaps": [],
                        "financial": True,
                        "postSubmission": False,
                    },
                    {
                        "id": locked[2]["id"],
                        "label": locked[2]["label"],
                        "weight": locked[2]["weight"],
                        "rationale": "Evaluated during finalist interviews.",
                        "strengthCandidates": [],
                        "gapCandidates": [],
                        "strengths": [],
                        "weaknesses": [],
                        "missingData": [],
                        "evidenceQuotes": [],
                        "gaps": [],
                        "financial": False,
                        "postSubmission": True,
                    },
                ],
                "documentIssues": {
                    "wrongClientMentions": [],
                    "refusedGuarantees": [],
                    "deferralsToAttachments": [],
                    "genericLanguage": [],
                },
            })
        # Criterion gap call
        return json.dumps({
            "summary": "Add county-level disruption table.",
            "topActions": ["Include ZIP disruption table"],
            "questions": [],
        })

    monkeypatch.setattr(pf, "RUBRIC_RESULT_CACHE", {})
    monkeypatch.setattr(pf, "EVIDENCE_EXTRACTION_CACHE", {})
    monkeypatch.setattr(pf, "_cache_put_evidence", lambda k, v: None)
    monkeypatch.setattr(pf, "_cache_put_rubric_result", lambda k, v: None)
    monkeypatch.setattr(pf, "call_llm_chat", _fake_llm_chat)

    res = pf.score_with_rubric_llm(
        response_text=response_text,
        rubric_text=rubric_text,
        file_names=["Response.docx"],
        rubric_file_name="Rubric.docx",
        provider="gpt",
        session_id="unit-cache-miss",
    )

    assert res["totalWeight"] == 100
    assert res["excludedWeight"] == 50  # 30 financial + 20 postSubmission
    assert res["scoreableWeight"] == 50
    assert 0 <= res["overall"] <= 50
    assert 0 <= res["scoreablePercent"] <= 100


def test_rubric_guide_requires_review_and_scores_only_approved_suggestions(monkeypatch, tmp_path):
    import json

    rubric_text = (
        "1. Network access: 50 points\n"
        "2. Service delivery: 50 points\n"
    )
    criteria = pf._parse_rubric_criteria(rubric_text)
    assert len(criteria) == 2

    def fake_llm_chat(messages, **kwargs):
        prompt = messages[-1]["content"]
        if "LOCKED RUBRIC CRITERIA" in prompt:
            return json.dumps(scoring_output)
        if "reviewable scoring guide" not in prompt:
            return "{}"
        return json.dumps({
            "criteria": [
                {
                    "id": criteria[0]["id"],
                    "explicitLookFors": [{
                        "text": "Provide PCP counts within 15 miles.",
                        "sourceQuote": "Network access",
                    }, {
                        "text": "Network access requirement",
                        "sourceQuote": "Network access",
                    }, {
                        "text": "access",
                        "sourceQuote": "Network access",
                    }, {
                        "text": "Invented requirement",
                        "sourceQuote": "Text that is not in the rubric",
                    }],
                    "suggestedLookFors": [{
                        "text": "Include local provider counts.",
                        "reason": "Makes regional access easier to assess.",
                    }],
                },
                {
                    "id": criteria[1]["id"],
                    "explicitLookFors": [],
                    "suggestedLookFors": [{
                        "text": "Include response-time commitments.",
                        "reason": "Could clarify service delivery.",
                    }],
                },
            ],
        })

    monkeypatch.setattr(pf, "RUBRIC_GUIDES_PATH", tmp_path / "rubric_guides.json")
    monkeypatch.setattr(pf, "RUBRIC_RESULT_CACHE_PATH", tmp_path / "rubric_result_cache.json")
    monkeypatch.setattr(pf, "EVIDENCE_EXTRACTION_CACHE_PATH", tmp_path / "evidence_extraction_cache.json")
    monkeypatch.setattr(pf, "RUBRIC_RESULT_CACHE", {})
    monkeypatch.setattr(pf, "EVIDENCE_EXTRACTION_CACHE", {})
    monkeypatch.setattr(pf, "USE_EVIDENCE_BASED_RUBRIC_SCORING", True)
    monkeypatch.setattr(pf, "call_llm_chat", fake_llm_chat)
    monkeypatch.delenv("CMAT_API_KEY", raising=False)
    client = TestClient(pf.app)
    scoring_output = {"criteria": []}

    pending = client.post("/rubric-guide", json={"rubricText": rubric_text}).json()
    assert pending["approved"] is False
    assert pending["criteria"][0]["explicitLookFors"] == [{
        "id": f'{criteria[0]["id"]}-explicit-1',
        "text": "Network access",  # verbatim rubric wording, not the model's paraphrase
        "sourceQuote": "Network access",
    }, {
        # repeated citations of one quote collapse; a verbatim fragment stays as its own item
        "id": f'{criteria[0]["id"]}-explicit-2',
        "text": "access",
        "sourceQuote": "Network access",
    }]
    assert pending["criteria"][1]["provisional"] is True
    selected_id = pending["criteria"][0]["suggestedLookFors"][0]["id"]

    blocked = client.post("/score-with-rubric", json={
        "responseText": "Response text",
        "rubricText": rubric_text,
    })
    assert blocked.status_code == 409

    approved = client.post("/rubric-guide/approve", json={
        "guideId": pending["guideId"],
        "selectedSuggestions": [{"id": selected_id, "text": "Include county-level provider counts."}],
    })
    assert approved.status_code == 200
    saved = approved.json()
    assert saved["approved"] is True
    assert saved["criteria"][0]["approvedLookFors"][-1]["text"] == "Include county-level provider counts."
    assert saved["criteria"][1]["provisional"] is True

    invalid = client.post("/rubric-guide/approve", json={
        "guideId": pending["guideId"],
        "selectedSuggestions": [{"id": "not-a-suggestion", "text": "Invented requirement"}],
    })
    assert invalid.status_code == 422

    # Full scoring run with the approved guide.
    saved = client.post("/rubric-guide/approve", json={
        "guideId": pending["guideId"],
        "selectedSuggestions": [{"id": selected_id, "text": "Include county-level provider counts."}],
    }).json()
    explicit_id = saved["criteria"][0]["approvedLookFors"][0]["id"]
    unchecked_id = saved["criteria"][1]["suggestedLookFors"][0]["id"]
    response_text = "Members have network access within 15 miles of 3,500 PCPs. Our service team answers calls."
    scoring_output["criteria"] = [
        {
            "id": criteria[0]["id"],
            "label": criteria[0]["label"],
            "weight": criteria[0]["weight"],
            "strengthCandidates": [{
                "evidenceQuote": "Members have network access within 15 miles of 3,500 PCPs.",
                "criterionId": criteria[0]["id"],
                "lookForId": explicit_id,
            }],
            "gapCandidates": [{
                # Approved ID, unrelated content: must not lower the score.
                "missingItem": "Pharmacy mail-order turnaround",
                "criterionId": criteria[0]["id"],
                "lookForId": explicit_id,
                "verifiableByAbsence": True,
            }],
        },
        {
            "id": criteria[1]["id"],
            "label": criteria[1]["label"],
            "weight": criteria[1]["weight"],
            "strengthCandidates": [],
            "gapCandidates": [{
                # Tied to a suggestion the reviewer left unchecked.
                "missingItem": "Response-time commitments",
                "criterionId": criteria[1]["id"],
                "lookForId": unchecked_id,
                "verifiableByAbsence": True,
            }],
        },
    ]
    stale = client.post("/score-with-rubric", json={
        "responseText": response_text,
        "rubricText": rubric_text,
        "rubricGuideId": saved["guideId"],
        "rubricGuideApprovalHash": "stale-hash",
    })
    assert stale.status_code == 409

    scored = client.post("/score-with-rubric", json={
        "responseText": response_text,
        "rubricText": rubric_text,
        "rubricGuideId": saved["guideId"],
        "rubricGuideApprovalHash": saved["approvalHash"],
    })
    assert scored.status_code == 200, scored.text
    by_id = {c["id"]: c for c in scored.json()["criteria"]}
    assert by_id[criteria[0]["id"]]["score"] == 65  # 50 + 15 verified strength; mislabelled gap ignored
    assert by_id[criteria[0]["id"]]["provisional"] is False
    assert by_id[criteria[1]["id"]]["score"] == 50  # unchecked suggestion gap ignored
    assert by_id[criteria[1]["id"]]["provisional"] is True
    assert scored.json()["provisionalCriteria"] == [criteria[1]["label"]]

    # Re-approve with criterion 2's suggestion; criterion 1's look-fors are unchanged.
    reapproved = client.post("/rubric-guide/approve", json={
        "guideId": pending["guideId"],
        "selectedSuggestions": [
            {"id": selected_id, "text": "Include county-level provider counts."},
            {"id": unchecked_id, "text": "Include response-time commitments."},
        ],
    }).json()
    assert reapproved["approvalHash"] != saved["approvalHash"]
    # Simulate model run-to-run variance on criterion 1: its strength disappears this time.
    scoring_output["criteria"][0]["strengthCandidates"] = []
    rescored = client.post("/score-with-rubric", json={
        "responseText": response_text,
        "rubricText": rubric_text,
        "rubricGuideId": reapproved["guideId"],
        "rubricGuideApprovalHash": reapproved["approvalHash"],
    })
    assert rescored.status_code == 200, rescored.text
    by_id = {c["id"]: c for c in rescored.json()["criteria"]}
    assert by_id[criteria[0]["id"]]["score"] == 65  # pinned: unchanged guide keeps its evidence
    assert by_id[criteria[1]["id"]]["score"] == 40  # newly approved look-for lets its matching gap count
    assert by_id[criteria[1]["id"]]["provisional"] is False

class _FakeStream:
    def __init__(self, events):
        import json as _json
        self._lines = [f"data: {_json.dumps(e)}\n".encode() for e in events]

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def __iter__(self):
        return iter(self._lines)


def _azure_env(monkeypatch, summary="auto"):
    import llm_gateway as gw
    monkeypatch.setenv("AZURE_OPENAI_ENDPOINT", "https://example.invalid/")
    monkeypatch.setenv("AZURE_OPENAI_DEPLOYMENT", "gpt-test")
    monkeypatch.setenv("AZURE_OPENAI_API_KEY", "k")
    monkeypatch.setenv("AZURE_OPENAI_REASONING_SUMMARY", summary)
    monkeypatch.setattr(gw, "_REASONING_UNSUPPORTED", False)
    return gw


def test_reasoning_summary_streams_as_separate_thinking_events(monkeypatch):
    import json
    gw = _azure_env(monkeypatch)
    seen = {}

    def fake_urlopen(request, timeout=None):
        seen["url"] = request.full_url
        seen["body"] = json.loads(request.data)
        return _FakeStream([
            {"type": "response.reasoning_summary_part.added"},
            {"type": "response.reasoning_summary_text.delta", "delta": "Checking scope"},
            {"type": "response.reasoning_summary_part.added"},
            {"type": "response.reasoning_summary_text.delta", "delta": "Drafting"},
            {"type": "response.output_text.delta", "delta": "Hello"},
            {"type": "response.completed"},
            {"type": "response.output_text.delta", "delta": "ignored"},
        ])

    monkeypatch.setattr(gw.urllib.request, "urlopen", fake_urlopen)
    frames = list(gw.stream_tokens_as_sse(gw.call_llm_chat_stream([{"role": "user", "content": "hi"}])))
    payloads = [json.loads(f[len("data: "):].strip()) for f in frames]
    assert payloads == [
        {"thinking": "Checking scope"},
        {"thinking": "\n\n"},
        {"thinking": "Drafting"},
        {"token": "Hello"},
        {"done": True},
    ]
    assert seen["url"].endswith("/openai/v1/responses")
    assert seen["body"]["reasoning"]["summary"] == "auto"
    assert "temperature" not in seen["body"]


def test_reasoning_unsupported_falls_back_to_chat_completions(monkeypatch):
    import urllib.error
    gw = _azure_env(monkeypatch)
    calls = []

    def fake_urlopen(request, timeout=None):
        calls.append(request.full_url)
        if "/responses" in request.full_url:
            raise urllib.error.HTTPError(request.full_url, 400, "bad", {}, io.BytesIO(b"{}"))
        return _FakeStream([{"choices": [{"delta": {"content": "Plain answer"}}]}])

    monkeypatch.setattr(gw.urllib.request, "urlopen", fake_urlopen)
    tokens = list(gw.call_llm_chat_stream([{"role": "user", "content": "hi"}]))
    assert tokens == ["Plain answer"]
    assert not any(isinstance(t, gw.ReasoningDelta) for t in tokens)
    # Unsupported is remembered, so the next call goes straight to chat completions.
    calls.clear()
    list(gw.call_llm_chat_stream([{"role": "user", "content": "hi"}]))
    assert len(calls) == 1 and "/chat/completions" in calls[0]


def test_reasoning_summary_off_by_default(monkeypatch):
    gw = _azure_env(monkeypatch, summary="")
    assert gw.reasoning_summary_mode() == ""
