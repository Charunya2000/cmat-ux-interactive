"""
Tests for live reference data: routing rules, Book of Business (BoB) matching,
combined SharePoint workbooks, the Graph sync and the reference-data endpoints.
"""

from __future__ import annotations

import io
import json
import sys
import urllib.error
from pathlib import Path

import openpyxl
import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent))

import parse_file as pf
import reference_data as rd
from reference_data import ReferencePaths
from roster_store import load_roster_override, parse_roster_xlsx

XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
WORKBOOK_URL = "https://contoso.sharepoint.com/:x:/s/cmat/EcombinedWorkbook"

ROSTER_ROWS = [
    ["Name", "Level", "Capsule", "Team Lead"],
    ["Jordan Rivera", 4, "Capsule II", "Keva Peairs"],
]
ROUTING_ROWS = [
    ["Market", "Capsule", "Director Review", "Team Lead", "Preferred PCs", "Handling", "Aliases", "Roster Tag", "Notes"],
    ["Colorado", "II", "Yes", "Keva Peairs", "Jordan Rivera / Casey Kim", "Standard", "CO; Denver", "colorado", "Front Range"],
    ["Hawaii", "capsule 3", "", "", "", "Huddle", "", "", ""],
    ["Mid-Atlantic", "Auto", "no", "", "", "BoB reference", "MAS", "", ""],
    ["colorado", "I", "", "", "", "", "", "", "duplicate market is ignored"],
]
BOB_ROWS = [
    ["Proposal Name", "Display Name", "Request Type", "Opportunity Type", "Business Line", "Region",
     "Complexity", "In Scope", "Lead PC", "Support PCs", "QA Reviewer"],
    ["CalPERS - 2025 - CA - Report", "CalPERS", "RFI", "Renewal Business", "Strategic", "California (CA)",
     2.0, "Y", "lead@kp.org", "support@kp.org", "qa@kp.org"],
    ["Acme Manufacturing Group - 2026 - CO", "Acme Manufacturing Group", "RFP", "New Business", "Mid-Market",
     "Colorado (CO)", 3, "No", "acme.lead@kp.org", "", ""],
]


def _workbook_bytes(sheets: dict[str, list[list]]) -> bytes:
    wb = openpyxl.Workbook()
    wb.remove(wb.active)
    for title, rows in sheets.items():
        ws = wb.create_sheet(title)
        for row in rows:
            ws.append(row)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _combined_workbook() -> bytes:
    return _workbook_bytes({"PC Roster": ROSTER_ROWS, "Routing": ROUTING_ROWS, "PROJECTS_CMAT": BOB_ROWS})


@pytest.fixture(autouse=True)
def _isolated_reference_env(monkeypatch):
    # Empty values (not delenv) so load_env_file() cannot re-populate them from parser_server/.env.
    for name in (
        "CMAT_SHAREPOINT_WORKBOOK_URL",
        "CMAT_SHAREPOINT_ROSTER_URL",
        "CMAT_SHAREPOINT_ROUTING_URL",
        "CMAT_SHAREPOINT_BOB_URL",
        "CMAT_REQUIRE_LIVE_DATA",
        "CMAT_API_KEY",
    ):
        monkeypatch.setenv(name, "")
    monkeypatch.setattr(rd, "_LAST_SYNCED", {})
    monkeypatch.setattr(
        rd,
        "_SYNC_STATE",
        {"syncing": False, "lastSyncAt": None, "datasets": {n: rd._blank_dataset_status() for n in rd.DATASETS}},
    )


@pytest.fixture
def ref_paths(tmp_path: Path) -> ReferencePaths:
    return ReferencePaths(roster=tmp_path / "roster.json", routing=tmp_path / "routing.json", bob=tmp_path / "bob.json")


@pytest.fixture
def api(ref_paths: ReferencePaths, monkeypatch) -> TestClient:
    monkeypatch.setattr(pf, "REFERENCE_PATHS", ref_paths)
    return TestClient(pf.app)


def test_parse_routing_xlsx_normalizes_capsules_handling_and_lists():
    routes = rd.parse_routing_xlsx(_workbook_bytes({"Routing": ROUTING_ROWS}))

    assert [r["market"] for r in routes] == ["Colorado", "Hawaii", "Mid-Atlantic"]
    colorado, hawaii, mid_atlantic = routes
    assert colorado == {
        "market": "Colorado",
        "capsule": "Capsule II",
        "teamLead": "Keva Peairs",
        "preferredNames": ["Jordan Rivera", "Casey Kim"],
        "handling": "standard",
        "directorReview": True,
        "aliases": ["CO", "Denver"],
        "rosterTag": "colorado",
        "detail": "Front Range",
    }
    assert (hawaii["capsule"], hawaii["handling"], hawaii["directorReview"]) == ("Capsule III", "huddle", False)
    assert (mid_atlantic["capsule"], mid_atlantic["handling"], mid_atlantic["aliases"]) == ("", "bob-reference", ["MAS"])
    assert [rd.normalize_capsule(v) for v in ("1", "Capsule ii", "default", "Specialty", "4", "Capsule V")] == [
        "Capsule I", "Capsule II", "", "Specialty", "Capsule IV", "Capsule V",
    ]

    with pytest.raises(ValueError, match="No routing rows found"):
        rd.parse_routing_xlsx(_workbook_bytes({"Sheet1": [["Name", "Level"], ["Casey Kim", 3]]}))


def test_parse_bob_xlsx_and_match_parity():
    rows = rd.parse_bob_xlsx(_workbook_bytes({
        "PROJECTS_CMAT": BOB_ROWS,
        "PROJECTS_OUTOFSCOPE": [BOB_ROWS[0], ["Globex Retail - 2024", None, "RFP"]],
    }))

    assert len(rows) == 3
    calpers, acme, globex = rows
    assert set(calpers) == set(rd.BOB_FIELDS)
    assert (calpers["sourceSheet"], calpers["complexity"], calpers["inScope"]) == ("PROJECTS_CMAT", "2", "Yes")
    assert acme["inScope"] == "No"
    assert (globex["displayName"], globex["sourceSheet"]) == ("Globex Retail - 2024", "PROJECTS_OUTOFSCOPE")

    # Exact display name 70 + request type 10 + region hint 6 + in scope 4.
    exact = rd.match_bob(rows, {"client": "CalPERS", "requestType": "RFI", "markets": ["California (CA)"]})
    assert (exact["leadPc"], exact["matchScore"], exact["confidence"]) == ("lead@kp.org", 90, "high")
    # Substring client 45 + request type 10.
    partial = rd.match_bob(rows, {"client": "Acme Manufacturing", "requestType": "rfp"})
    assert (partial["displayName"], partial["matchScore"], partial["confidence"]) == ("Acme Manufacturing Group", 55, "medium")
    assert rd.match_bob(rows, {"client": "Acme Manufacturing"})["confidence"] == "low"
    # markets as a string with null siblings joins like JS Array.flat().join(" ").
    assert rd.match_bob(rows, {"client": "acme manufacturing group", "markets": "Colorado (CO)", "businessLine": None})[
        "matchScore"
    ] == 76
    assert rd.match_bob(rows, {"requestType": "RFI"}) is None
    # Substring 45 on an out-of-scope row (-3) falls below the 45 threshold.
    assert rd.match_bob(rows, {"client": "Globex"}) is None


def test_roster_parser_ignores_routing_and_bob_sheets():
    content = _workbook_bytes({
        "PC Roster": ROSTER_ROWS,
        "Routing": ROUTING_ROWS,
        "BoB": [["Proposal Name", "Client", "Proposal Consultant"], ["Acme RFP", "Acme", "Pat Lead"]],
    })

    parsed = parse_roster_xlsx(content)

    assert [entry["n"] for entry in parsed["pcRoster"]] == ["Jordan Rivera"]
    assert "qaRoster" not in parsed
    assert [rd.sheet_kind(n) for n in ("Routing Rules", "PROJECTS_OUTOFSCOPE", "Book of Business", "PC Roster")] == [
        "routing", "bob", "bob", None,
    ]


def test_sharepoint_sync_imports_combined_workbook_and_skips_unchanged_etag(ref_paths, monkeypatch):
    monkeypatch.setenv("CMAT_SHAREPOINT_WORKBOOK_URL", WORKBOOK_URL)
    content = _combined_workbook()
    downloads: list[str] = []

    def fake_fetch(url: str, token: str):
        assert token == "fake-token"
        downloads.append(url)
        return "CMAT Live Data.xlsx", content, {"eTag": '"{ABC},1"', "lastModifiedDateTime": "2026-11-30T10:00:00Z"}

    status = rd.run_sharepoint_sync(ref_paths, fetch=fake_fetch, token_provider=lambda: "fake-token")

    assert downloads == [WORKBOOK_URL]  # One download shared by all three datasets.
    source = "sharepoint:CMAT Live Data.xlsx"
    for name, count in (("roster", 1), ("routing", 3), ("bob", 2)):
        dataset = status["datasets"][name]
        assert (dataset["configured"], dataset["ok"], dataset["error"], dataset["count"]) == (True, True, None, count)
        assert dataset["fileName"] == "CMAT Live Data.xlsx"
    roster = load_roster_override(ref_paths.roster)
    assert roster["source"] == source and [e["n"] for e in roster["pcRoster"]] == ["Jordan Rivera"]
    assert rd.load_routing(ref_paths.routing)["source"] == source
    assert rd.bob_summary(ref_paths.bob)["source"] == source
    assert status["lastSyncAt"] and status["syncing"] is False

    def _must_not_parse(*_args, **_kwargs):
        raise AssertionError("unchanged workbook was re-parsed")

    for parser in ("parse_roster_xlsx", "parse_routing_xlsx", "parse_bob_xlsx"):
        monkeypatch.setattr(rd, parser, _must_not_parse)
    routing_version = ref_paths.routing.stat().st_mtime_ns

    status = rd.run_sharepoint_sync(ref_paths, fetch=fake_fetch, token_provider=lambda: "fake-token")

    assert all(status["datasets"][name]["ok"] for name in rd.DATASETS)
    assert ref_paths.routing.stat().st_mtime_ns == routing_version


def test_sharepoint_sync_failure_keeps_data_and_reports_sanitized_errors(ref_paths, monkeypatch):
    monkeypatch.setenv("CMAT_SHAREPOINT_WORKBOOK_URL", WORKBOOK_URL)
    content = _combined_workbook()
    rd.run_sharepoint_sync(
        ref_paths,
        fetch=lambda url, token: ("CMAT Live Data.xlsx", content, {"eTag": "v1"}),
        token_provider=lambda: "fake-token",
    )
    routing_before = rd.load_routing(ref_paths.routing)

    monkeypatch.setenv("CMAT_SHAREPOINT_BOB_URL", "http://169.254.169.254/latest/meta-data")
    requested: list[str] = []

    def forbidden_urlopen(req, timeout=None):
        requested.append(req.full_url)
        raise urllib.error.HTTPError(req.full_url, 403, "Forbidden", {}, io.BytesIO(b""))

    monkeypatch.setattr(rd.urllib.request, "urlopen", forbidden_urlopen)
    status = rd.run_sharepoint_sync(ref_paths, token_provider=lambda: "secret-token-value")

    routing = status["datasets"]["routing"]
    assert routing["ok"] is False
    assert routing["error"] == "Microsoft Graph HTTP 403 — check the app's SharePoint read permission."
    assert routing["lastSuccessAt"] and routing["fileName"] == "CMAT Live Data.xlsx"
    assert status["datasets"]["bob"]["error"] == "The configured workbook link is not a SharePoint or OneDrive URL."
    assert all(url.startswith("https://graph.microsoft.com/") for url in requested)
    serialized = json.dumps(status)
    assert "secret-token-value" not in serialized and "sharepoint.com" not in serialized
    assert rd.load_routing(ref_paths.routing) == routing_before
    assert rd.bob_summary(ref_paths.bob)["count"] == 2


def test_routing_endpoints_upload_get_delete_lifecycle(api):
    assert api.get("/routing").json()["custom"] is False

    upload = api.post(
        "/routing/upload-xlsx",
        files={"file": ("Routing.xlsx", _workbook_bytes({"Routing": ROUTING_ROWS}), XLSX_MIME)},
    )
    assert upload.status_code == 200, upload.text
    assert (upload.json()["custom"], upload.json()["source"], len(upload.json()["routes"])) == (True, "Routing.xlsx", 3)
    assert api.get("/routing").json()["routes"][0]["capsule"] == "Capsule II"

    assert api.post("/routing", json={"routes": [{"market": ""}]}).status_code == 422
    assert api.post("/routing", content=b"{not json", headers={"Content-Type": "application/json"}).status_code == 400
    saved = api.post("/routing", json={"routes": [{"market": "Georgia", "capsule": "3"}]})
    assert saved.json()["routes"] == [{
        "market": "Georgia", "capsule": "Capsule III", "teamLead": "", "preferredNames": [], "handling": "standard",
        "directorReview": False, "aliases": [], "rosterTag": "", "detail": "",
    }]

    assert api.delete("/routing").json() == {"ok": True, "reset": True, "custom": False}
    assert api.get("/routing").json()["custom"] is False
    assert api.delete("/routing").json()["reset"] is False


def test_bob_match_endpoint_uses_stored_rows(api):
    assert api.post("/bob/match", json={"client": "CalPERS"}).json() == {"live": False, "match": None}
    assert api.post("/bob/match", json=["not", "a", "profile"]).status_code == 400

    upload = api.post("/bob/upload-xlsx", files={"file": ("BoB.xlsx", _workbook_bytes({"BoB": BOB_ROWS}), XLSX_MIME)})
    assert upload.status_code == 200, upload.text
    assert {k: upload.json()[k] for k in ("custom", "count", "source")} == {"custom": True, "count": 2, "source": "BoB.xlsx"}
    assert "rows" not in api.get("/bob").json()

    body = api.post(
        "/bob/match",
        json={"client": "CalPERS", "requestType": "RFI", "opportunityType": None, "businessLine": "", "markets": ["California (CA)"]},
    ).json()
    assert body["live"] is True
    assert (body["match"]["leadPc"], body["match"]["matchScore"], body["match"]["confidence"]) == ("lead@kp.org", 90, "high")
    assert api.post("/bob/match", json={"client": "Unknown Co"}).json() == {"live": True, "match": None}

    assert api.delete("/bob").json() == {"ok": True, "reset": True, "custom": False}
    assert api.post("/bob/match", json={"client": "CalPERS"}).json() == {"live": False, "match": None}


def test_reference_status_and_sync_endpoints(api, monkeypatch):
    monkeypatch.setenv("CMAT_REQUIRE_LIVE_DATA", "true")
    status = api.get("/reference-data/status").json()
    assert status["requireLiveData"] is True
    assert status["routing"] == {"live": False, "source": None, "updatedAt": None, "count": 0}
    assert status["roster"]["live"] is False and status["bob"]["live"] is False
    assert status["sharepoint"]["configured"] is False
    assert sorted(status["sharepoint"]["datasets"]) == ["bob", "roster", "routing"]

    api.post("/routing", json={"routes": [{"market": "Georgia", "capsule": "3"}]})
    routing = api.get("/reference-data/status").json()["routing"]
    assert (routing["live"], routing["source"], routing["count"]) == (True, "api", 1)

    not_configured = api.post("/reference-data/sync")
    assert not_configured.status_code == 400
    assert "isn't configured" in not_configured.json()["detail"]

    monkeypatch.setenv("CMAT_SHAREPOINT_WORKBOOK_URL", WORKBOOK_URL)
    content = _combined_workbook()
    monkeypatch.setattr(rd, "_default_token_provider", lambda: "fake-token")
    monkeypatch.setattr(rd, "fetch_sharepoint_file", lambda url, token: ("Live.xlsx", content, {"eTag": "v1"}))
    synced = api.post("/reference-data/sync")
    assert synced.status_code == 200, synced.text
    assert WORKBOOK_URL not in synced.text
    body = synced.json()
    assert (body["roster"]["live"], body["bob"]["count"], body["routing"]["source"]) == (True, 2, "sharepoint:Live.xlsx")
    assert body["sharepoint"]["configured"] is True and body["sharepoint"]["datasets"]["bob"]["ok"] is True

    monkeypatch.setenv("CMAT_API_KEY", "prod-secret-token-123")
    assert api.get("/bob").status_code == 401
    assert api.get("/reference-data/status").status_code == 401


def test_lifespan_starts_background_sync_only_when_configured(monkeypatch, ref_paths):
    started: list[ReferencePaths] = []
    stopped: list[bool] = []

    def fake_start(paths):
        started.append(paths)
        return lambda: stopped.append(True)

    monkeypatch.setattr(pf, "REFERENCE_PATHS", ref_paths)
    monkeypatch.setattr(pf, "start_background_sync", fake_start)
    with TestClient(pf.app):
        pass
    assert started == []

    monkeypatch.setenv("CMAT_SHAREPOINT_WORKBOOK_URL", WORKBOOK_URL)
    with TestClient(pf.app):
        assert started == [ref_paths]
    assert stopped == [True]
