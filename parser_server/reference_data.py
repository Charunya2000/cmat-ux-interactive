"""
Live reference data for the CMAT Assignment Agent.

Stores market routing rules and Book of Business (BoB) assignment history next to the
roster override, matches RFP profiles against the BoB server-side (so browsers never
download it), and keeps roster/routing/BoB in sync with SharePoint Excel workbooks
through Microsoft Graph.
"""

from __future__ import annotations

import base64
import io
import itertools
import json
import logging
import os
import re
import threading
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable

import attachment_resolver
from roster_store import _atomic_write, load_roster_override, parse_roster_xlsx, save_roster_override

logger = logging.getLogger("cmat.parser")

# Serialises routing/BoB writes and deletes across request threads and the sync thread.
REFERENCE_LOCK = threading.RLock()

DATASETS = ("roster", "routing", "bob")

MAX_ROUTES = 200
MAX_ROUTE_LIST_ITEMS = 20
MAX_BOB_ROWS = 50_000
HEADER_SCAN_ROWS = 10


@dataclass
class ReferencePaths:
    roster: Path
    routing: Path
    bob: Path


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def require_live_data() -> bool:
    return os.getenv("CMAT_REQUIRE_LIVE_DATA", "").strip().lower() in ("1", "true", "yes")


def _alnum_key(value: Any) -> str:
    return re.sub(r"[^a-z0-9]+", "", str(value or "").lower())


def sheet_kind(sheet_name: str) -> str | None:
    key = _alnum_key(sheet_name)
    if "routing" in key or "routes" in key or "rules" in key:
        return "routing"
    if "bob" in key or "bookofbusiness" in key or "projects" in key:
        return "bob"
    return None


def _cell_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, (datetime, date)):
        return value.strftime("%Y-%m-%d")
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()


def _map_columns(header_row: Iterable[Any], aliases: dict[str, tuple[str, ...]]) -> dict[str, int]:
    col_map: dict[str, int] = {}
    for idx, cell in enumerate(header_row):
        key = _alnum_key(cell)
        if not key:
            continue
        for field, names in aliases.items():
            if key in names:
                col_map.setdefault(field, idx)
                break
    return col_map


def _find_header(
    rows: list[tuple[Any, ...]],
    aliases: dict[str, tuple[str, ...]],
    is_header: Callable[[dict[str, int]], bool],
) -> tuple[int, dict[str, int]]:
    for idx, row in enumerate(rows):
        col_map = _map_columns(row or (), aliases)
        if is_header(col_map):
            return idx, col_map
    return -1, {}


def _row_values(row: tuple[Any, ...], col_map: dict[str, int]) -> dict[str, Any]:
    return {field: (row[idx] if idx < len(row) else None) for field, idx in col_map.items()}


def _iter_sheet_tables(
    file_bytes: bytes,
    label: str,
    aliases: dict[str, tuple[str, ...]],
    is_header: Callable[[dict[str, int]], bool],
    wanted_kind: str,
    only_named_sheets: bool,
) -> Iterable[tuple[str, dict[str, int], Iterable[tuple[Any, ...]]]]:
    """Yield (sheet name, column map, data rows) for every sheet with a matching header row."""
    import openpyxl

    attachment_resolver.ensure_zip_within_limits(file_bytes, label)
    wb = openpyxl.load_workbook(io.BytesIO(file_bytes), read_only=True, data_only=True)
    try:
        for sheet_name in wb.sheetnames:
            if only_named_sheets and sheet_kind(sheet_name) != wanted_kind:
                continue
            ws = wb[sheet_name]
            if not hasattr(ws, "iter_rows"):
                continue  # Chartsheets have no cells.
            # Stored sheet dimensions can be stale; read every row that is actually present.
            if hasattr(ws, "reset_dimensions"):
                ws.reset_dimensions()
            rows_iter = ws.iter_rows(values_only=True)
            head = list(itertools.islice(rows_iter, HEADER_SCAN_ROWS))
            header_idx, col_map = _find_header(head, aliases, is_header)
            if header_idx < 0:
                continue
            yield sheet_name, col_map, itertools.chain(head[header_idx + 1:], rows_iter)
    finally:
        wb.close()


# ── Routing rules ────────────────────────────────────────────────────────────

ROUTING_COLUMN_ALIASES: dict[str, tuple[str, ...]] = {
    "market": ("market", "region", "marketregion", "servicearea", "serviceregion"),
    "capsule": ("capsule", "capsuleteam", "team"),
    "directorReview": ("directorreview", "consultdirector", "directorconsult"),
    "teamLead": ("teamlead", "capsulelead", "director", "lead", "manager"),
    "preferredNames": ("preferredpcs", "preferredpc", "preferredconsultants", "preferred", "primarypcs", "pcs"),
    "handling": ("handling", "specialhandling", "routetype", "type"),
    "aliases": ("aliases", "alias", "keywords", "synonyms", "aka"),
    "rosterTag": ("rostertag", "skilltag", "tag"),
    "detail": ("detail", "details", "notes", "guidance", "rationale", "comments"),
}

_CAPSULE_NAMES = {
    "i": "Capsule I",
    "1": "Capsule I",
    "ii": "Capsule II",
    "2": "Capsule II",
    "iii": "Capsule III",
    "3": "Capsule III",
    "iv": "Capsule IV",
    "4": "Capsule IV",
    "v": "Capsule V",
    "5": "Capsule V",
}


def normalize_capsule(value: Any) -> str:
    text = re.sub(r"\s+", " ", _cell_text(value)).strip()
    lowered = text.lower()
    if lowered in ("", "auto", "default", "any"):
        return ""
    if lowered in _CAPSULE_NAMES:
        return _CAPSULE_NAMES[lowered]
    match = re.fullmatch(r"capsule\s*[-#:]?\s*(i{1,3}|iv|v|[1-5])", lowered)
    if match:
        return _CAPSULE_NAMES[match.group(1)]
    return text[:60]


def _normalize_handling(value: Any) -> str:
    key = _alnum_key(_cell_text(value))
    if "huddle" in key:
        return "huddle"
    if "bob" in key or "book" in key or "preassign" in key:
        return "bob-reference"
    return "standard"


def _is_truthy_flag(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return _cell_text(value).lower() in ("yes", "y", "true", "1", "x")


def _split_list(value: Any, limit: int = MAX_ROUTE_LIST_ITEMS) -> list[str]:
    if isinstance(value, (list, tuple)):
        candidates = [_cell_text(item) for item in value]
    else:
        candidates = re.split(r"[,;/|\n]+", _cell_text(value))
    result: list[str] = []
    seen: set[str] = set()
    for item in candidates:
        clean = re.sub(r"\s+", " ", item).strip()[:120]
        if not clean or clean.casefold() in seen:
            continue
        seen.add(clean.casefold())
        result.append(clean)
        if len(result) >= limit:
            break
    return result


def normalize_route(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    market = re.sub(r"\s+", " ", _cell_text(raw.get("market"))).strip()
    if not market or len(market) > 80:
        return None
    return {
        "market": market,
        "capsule": normalize_capsule(raw.get("capsule")),
        "teamLead": _cell_text(raw.get("teamLead"))[:120],
        "preferredNames": _split_list(raw.get("preferredNames")),
        "handling": _normalize_handling(raw.get("handling")),
        "directorReview": _is_truthy_flag(raw.get("directorReview")),
        "aliases": _split_list(raw.get("aliases")),
        "rosterTag": _cell_text(raw.get("rosterTag"))[:80],
        "detail": _cell_text(raw.get("detail"))[:2000],
    }


def _normalize_routes(items: Iterable[Any]) -> list[dict[str, Any]]:
    routes: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in items:
        route = normalize_route(item)
        if not route or route["market"].casefold() in seen:
            continue
        seen.add(route["market"].casefold())
        routes.append(route)
        if len(routes) >= MAX_ROUTES:
            break
    return routes


def parse_routing_xlsx(file_bytes: bytes, only_named_sheets: bool = False) -> list[dict[str, Any]]:
    raw_routes: list[dict[str, Any]] = []
    tables = _iter_sheet_tables(
        file_bytes,
        "routing workbook",
        ROUTING_COLUMN_ALIASES,
        lambda cols: "market" in cols and "capsule" in cols,
        "routing",
        only_named_sheets,
    )
    for _sheet_name, col_map, rows in tables:
        for row in rows:
            if row:
                raw_routes.append(_row_values(row, col_map))
    routes = _normalize_routes(raw_routes)
    if not routes:
        raise ValueError("No routing rows found. Expected a sheet with 'Market' and 'Capsule' columns.")
    return routes


def load_routing(path: Path) -> dict[str, Any]:
    empty = {"custom": False, "routes": None, "updatedAt": None, "source": None}
    if not path.exists():
        return empty
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        routes = data.get("routes")
        if not isinstance(routes, list) or not routes:
            return empty
        return {
            "custom": True,
            "routes": routes,
            "updatedAt": data.get("updatedAt"),
            "source": data.get("source") or "api",
        }
    except Exception:
        return empty


def save_routing(path: Path, payload_or_routes: Any, source: str = "api") -> dict[str, Any]:
    raw_routes = payload_or_routes.get("routes") if isinstance(payload_or_routes, dict) else payload_or_routes
    if not isinstance(raw_routes, list):
        raise ValueError("Provide a routes list.")
    routes = _normalize_routes(raw_routes)
    if not routes:
        raise ValueError("routes cannot be empty.")
    record = {"custom": True, "routes": routes, "updatedAt": _now_iso(), "source": source}
    with REFERENCE_LOCK:
        _atomic_write(path, record)
    return record


def reset_routing(path: Path) -> bool:
    return _remove_file(path)


# ── Book of Business ─────────────────────────────────────────────────────────

BOB_FIELDS = (
    "sourceSheet",
    "proposalName",
    "displayName",
    "requestType",
    "opportunityType",
    "businessLine",
    "region",
    "complexity",
    "inScope",
    "leadPc",
    "supportPcs",
    "secondarySupport",
    "regionalSupport",
    "qaReviewer",
    "pctLead",
)

BOB_COLUMN_ALIASES: dict[str, tuple[str, ...]] = {
    "proposalName": ("proposalname", "proposal", "opportunityname", "projectname", "project", "rfpname"),
    "displayName": ("displayname", "client", "clientname", "account", "accountname", "groupname", "customer", "employer"),
    "requestType": ("requesttype", "rfptype", "type"),
    "opportunityType": ("opportunitytype", "opptype", "newrenewal"),
    "businessLine": ("businessline", "lob", "lineofbusiness", "segment"),
    "region": ("region", "market", "markets"),
    "complexity": ("complexity", "complexitylevel"),
    "inScope": ("inscope", "scope"),
    "leadPc": ("leadpc", "pclead", "leadconsultant", "primarypc", "proposalconsultant", "lead", "owner"),
    "supportPcs": ("supportpcs", "supportpc", "support"),
    "secondarySupport": ("secondarysupport",),
    "regionalSupport": ("regionalsupport",),
    "qaReviewer": ("qareviewer", "qa", "reviewer"),
    "pctLead": ("pctlead",),
}

_BOB_CACHE: dict[str, tuple[tuple[int, int], dict[str, Any]]] = {}
_BOB_MATCH_INDEX: dict[str, tuple[tuple[int, int], list[tuple[Any, ...]]]] = {}
_BOB_CACHE_LOCK = threading.Lock()


def _normalize_in_scope(value: str) -> str:
    lowered = value.lower()
    if lowered in ("yes", "y", "true", "x", "1"):
        return "Yes"
    if lowered in ("no", "n", "false", "0"):
        return "No"
    return value


def normalize_bob_row(raw: Any) -> dict[str, str] | None:
    if not isinstance(raw, dict):
        return None
    row = {field: _cell_text(raw.get(field))[:1000] for field in BOB_FIELDS}
    row["inScope"] = _normalize_in_scope(row["inScope"])
    if not row["displayName"]:
        row["displayName"] = row["proposalName"]
    if not row["displayName"]:
        return None
    return row


def parse_bob_xlsx(file_bytes: bytes, only_named_sheets: bool = False) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    tables = _iter_sheet_tables(
        file_bytes,
        "BoB workbook",
        BOB_COLUMN_ALIASES,
        lambda cols: "proposalName" in cols or "displayName" in cols,
        "bob",
        only_named_sheets,
    )
    for sheet_name, col_map, data_rows in tables:
        for raw in data_rows:
            if not raw:
                continue
            row = normalize_bob_row({**_row_values(raw, col_map), "sourceSheet": sheet_name})
            if row:
                rows.append(row)
                if len(rows) >= MAX_BOB_ROWS:
                    break
        if len(rows) >= MAX_BOB_ROWS:
            break
    if not rows:
        raise ValueError(
            "No Book of Business rows found. Expected a header row with a client or proposal name column."
        )
    return rows


def _empty_bob() -> dict[str, Any]:
    return {"custom": False, "rows": None, "updatedAt": None, "source": None}


def _bob_record_from_data(data: Any) -> dict[str, Any]:
    if not isinstance(data, dict):
        return _empty_bob()
    rows = data.get("rows")
    if not isinstance(rows, list) or not rows:
        return _empty_bob()
    return {
        "custom": True,
        "rows": rows,
        "updatedAt": data.get("updatedAt"),
        "source": data.get("source") or "api",
    }


def _file_signature(path: Path) -> tuple[int, int] | None:
    try:
        stat = path.stat()
    except OSError:
        return None
    return stat.st_mtime_ns, stat.st_size


def _remember_bob(path: Path, signature: tuple[int, int], record: dict[str, Any]) -> None:
    key = str(path)
    with _BOB_CACHE_LOCK:
        if key not in _BOB_CACHE and len(_BOB_CACHE) >= 4:
            _BOB_CACHE.clear()
            _BOB_MATCH_INDEX.clear()
        _BOB_CACHE[key] = (signature, record)
        _BOB_MATCH_INDEX.pop(key, None)


def _load_bob_versioned(path: Path) -> tuple[tuple[int, int] | None, dict[str, Any]]:
    signature = _file_signature(path)
    if signature is None:
        return None, _empty_bob()
    with _BOB_CACHE_LOCK:
        cached = _BOB_CACHE.get(str(path))
    if cached and cached[0] == signature:
        return signature, cached[1]
    try:
        record = _bob_record_from_data(json.loads(path.read_text(encoding="utf-8")))
    except Exception:
        return None, _empty_bob()
    if _file_signature(path) != signature:
        return None, record  # Replaced while reading; serve it but don't cache under a stale version.
    _remember_bob(path, signature, record)
    return signature, record


def load_bob(path: Path) -> dict[str, Any]:
    """Stored BoB rows; cached per file version so /bob/match does not re-read JSON. Treat rows as read-only."""
    return dict(_load_bob_versioned(path)[1])


def bob_summary(path: Path) -> dict[str, Any]:
    record = load_bob(path)
    return {
        "custom": record["custom"],
        "count": len(record["rows"] or []),
        "updatedAt": record["updatedAt"],
        "source": record["source"],
    }


def save_bob(path: Path, rows: Any, source: str = "api") -> dict[str, Any]:
    if not isinstance(rows, list):
        raise ValueError("Provide a list of Book of Business rows.")
    clean_rows = [row for row in (normalize_bob_row(raw) for raw in rows[:MAX_BOB_ROWS]) if row]
    if not clean_rows:
        raise ValueError("Book of Business rows cannot be empty.")
    record = {
        "custom": True,
        "rows": clean_rows,
        "updatedAt": _now_iso(),
        "source": source,
        "count": len(clean_rows),
    }
    with REFERENCE_LOCK:
        _atomic_write(path, record)
        signature = _file_signature(path)
        if signature is not None:
            _remember_bob(path, signature, _bob_record_from_data(record))
    return record


def reset_bob(path: Path) -> bool:
    removed = _remove_file(path)
    with _BOB_CACHE_LOCK:
        _BOB_CACHE.pop(str(path), None)
        _BOB_MATCH_INDEX.pop(str(path), None)
    return removed


def _remove_file(path: Path) -> bool:
    try:
        with REFERENCE_LOCK:
            path.unlink()
        return True
    except FileNotFoundError:
        return False


# BoB matching mirrors findBobAssignment() in src/intake/bobData.js; keep the two in step.

def _js_truthy(value: Any) -> bool:
    if value is None or isinstance(value, bool):
        return bool(value)
    if isinstance(value, (int, float)):
        return value == value and value != 0
    if isinstance(value, str):
        return value != ""
    return True


def _js_string(value: Any) -> str:
    """String(value) / Array.join() element conversion; null and undefined join as ""."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    if isinstance(value, (list, tuple)):
        return ",".join(_js_string(item) for item in value)
    if isinstance(value, dict):
        return "[object Object]"
    return str(value)


def _norm_text(value: Any) -> str:
    text = _js_string(value) if _js_truthy(value) else ""
    return re.sub(r"[^a-z0-9]+", " ", text.lower()).strip()


def _includes_either(a: str, b: str) -> bool:
    if not a or not b:
        return False
    return b in a or a in b


def _profile_hint(profile: dict[str, Any]) -> str:
    parts: list[Any] = []
    for value in (
        profile.get("markets"),
        profile.get("businessLine"),
        profile.get("requestType"),
        profile.get("opportunityType"),
    ):
        if isinstance(value, (list, tuple)):
            parts.extend(value)
        else:
            parts.append(value)
    return _norm_text(" ".join(_js_string(part) for part in parts))


def _prepare_bob_row(row: dict[str, Any]) -> tuple[Any, ...]:
    return (
        _norm_text(row.get("displayName")),
        _norm_text(row.get("proposalName")),
        _norm_text(row.get("requestType")),
        _norm_text(row.get("opportunityType")),
        _norm_text(row.get("businessLine")),
        _norm_text(row.get("region")),
        row.get("inScope") == "Yes",
        row.get("sourceSheet") == "PROJECTS_OUTOFSCOPE",
    )


def _score_prepared(prepared: tuple[Any, ...], client: str, request_type: str, opportunity_type: str, business_line: str, hint: str) -> int:
    display, proposal, row_request, row_opportunity, row_business, row_region, in_scope, out_of_scope = prepared
    score = 0
    if client and display and client == display:
        score += 70
    elif client and proposal and client == proposal:
        score += 65
    elif _includes_either(client, display):
        score += 45
    elif _includes_either(client, proposal):
        score += 38

    if request_type and row_request and _includes_either(request_type, row_request):
        score += 10
    if opportunity_type and row_opportunity and _includes_either(opportunity_type, row_opportunity):
        score += 8
    if business_line and row_business and _includes_either(business_line, row_business):
        score += 8
    if hint and row_region and (row_region in hint or hint in row_region):
        score += 6
    if in_scope:
        score += 4
    if out_of_scope:
        score -= 3
    return score


def match_bob(
    rows: list[dict[str, Any]],
    profile: Any,
    _prepared: list[tuple[Any, ...]] | None = None,
) -> dict[str, Any] | None:
    profile = profile if isinstance(profile, dict) else {}
    client = _norm_text(profile.get("client"))
    if not client:
        return None
    request_type = _norm_text(profile.get("requestType"))
    opportunity_type = _norm_text(profile.get("opportunityType"))
    business_line = _norm_text(profile.get("businessLine"))
    hint = _profile_hint(profile)

    best: dict[str, Any] | None = None
    best_score = -1
    for idx, row in enumerate(rows):
        if not isinstance(row, dict):
            continue
        prepared = _prepared[idx] if _prepared is not None else _prepare_bob_row(row)
        score = _score_prepared(prepared, client, request_type, opportunity_type, business_line, hint)
        if score > best_score:
            best = row
            best_score = score

    if best is None or best_score < 45:
        return None
    confidence = "high" if best_score >= 70 else "medium" if best_score >= 55 else "low"
    return {**best, "matchScore": best_score, "confidence": confidence}


def match_stored_bob(path: Path, profile: Any) -> dict[str, Any]:
    signature, record = _load_bob_versioned(path)
    rows = record.get("rows") or []
    if not record.get("custom") or not rows:
        return {"live": False, "match": None}
    key = str(path)
    with _BOB_CACHE_LOCK:
        cached = _BOB_MATCH_INDEX.get(key)
    if signature is not None and cached and cached[0] == signature:
        prepared = cached[1]
    else:
        # Normalised row text is computed once per stored version instead of on every request.
        prepared = [_prepare_bob_row(row) if isinstance(row, dict) else () for row in rows]
        if signature is not None:
            with _BOB_CACHE_LOCK:
                if key in _BOB_CACHE:
                    _BOB_MATCH_INDEX[key] = (signature, prepared)
    return {"live": True, "match": match_bob(rows, profile, _prepared=prepared)}


# ── SharePoint sync (Microsoft Graph) ────────────────────────────────────────

GRAPH_BASE_URL = "https://graph.microsoft.com/v1.0"
GRAPH_TIMEOUT_SECONDS = 30

_DATASET_URL_ENV = {
    "roster": "CMAT_SHAREPOINT_ROSTER_URL",
    "routing": "CMAT_SHAREPOINT_ROUTING_URL",
    "bob": "CMAT_SHAREPOINT_BOB_URL",
}


class SharePointSyncError(RuntimeError):
    """Sync failure whose message is short and safe to show users (no tokens or URLs)."""


def _blank_dataset_status() -> dict[str, Any]:
    return {
        "fileName": None,
        "ok": None,
        "error": None,
        "lastAttemptAt": None,
        "lastSuccessAt": None,
        "lastModified": None,
        "count": None,
    }


_SYNC_RUN_LOCK = threading.Lock()
_SYNC_STATE_LOCK = threading.Lock()
_SYNC_STATE: dict[str, Any] = {
    "syncing": False,
    "lastSyncAt": None,
    "datasets": {name: _blank_dataset_status() for name in DATASETS},
}
# dataset -> (eTag, stored path, source label) of the last successful import.
_LAST_SYNCED: dict[str, tuple[str, str, str]] = {}


def sharepoint_urls() -> dict[str, tuple[str, bool]]:
    """dataset -> (workbook URL, uses the shared workbook). Never expose these URLs to clients."""
    shared = os.getenv("CMAT_SHAREPOINT_WORKBOOK_URL", "").strip()
    urls: dict[str, tuple[str, bool]] = {}
    for dataset, env_name in _DATASET_URL_ENV.items():
        own = os.getenv(env_name, "").strip()
        if own:
            urls[dataset] = (own, bool(shared) and own == shared)
        elif shared:
            urls[dataset] = (shared, True)
    return urls


def sharepoint_configured() -> bool:
    return bool(sharepoint_urls())


def graph_auth_configured() -> bool:
    return bool(
        os.getenv("MS_GRAPH_ACCESS_TOKEN", "").strip()
        or (
            os.getenv("MS_GRAPH_TENANT_ID", "").strip()
            and os.getenv("MS_GRAPH_CLIENT_ID", "").strip()
            and os.getenv("MS_GRAPH_CLIENT_SECRET", "").strip()
        )
    )


def sync_minutes() -> int:
    try:
        minutes = int(float(os.getenv("CMAT_SHAREPOINT_SYNC_MINUTES", "15").strip() or "15"))
    except ValueError:
        minutes = 15
    return max(0, min(1440, minutes))


def _max_workbook_bytes() -> int:
    try:
        mb = float(os.getenv("CMAT_MAX_UPLOAD_MB", "50"))
        return max(1024 * 1024, int(mb * 1024 * 1024))
    except ValueError:
        return 50 * 1024 * 1024


def _graph_http_message(code: int) -> str:
    hints = {
        400: "the workbook link could not be read as a sharing link.",
        401: "the app credentials were rejected.",
        403: "check the app's SharePoint read permission.",
        404: "the workbook was not found or is not shared with the app.",
        429: "Graph is throttling requests; the next sync will retry.",
    }
    hint = hints.get(code)
    return f"Microsoft Graph HTTP {code} — {hint}" if hint else f"Microsoft Graph HTTP {code}."


def _graph_get(url: str, token: str, accept_json: bool) -> urllib.request.Request:
    req = urllib.request.Request(url, method="GET")
    if accept_json:
        req.add_header("Accept", "application/json")
    # Unredirected: /content 302s to a pre-authenticated download URL that must not receive the token.
    req.add_unredirected_header("Authorization", f"Bearer {token}")
    return req


def fetch_sharepoint_file(url: str, token: str) -> tuple[str, bytes, dict[str, Any]]:
    if not attachment_resolver.is_sharepoint_or_onedrive_url(url):
        raise SharePointSyncError("The configured workbook link is not a SharePoint or OneDrive URL.")
    if not token:
        raise SharePointSyncError("SharePoint authentication is not configured (MS_GRAPH_* settings).")
    encoded = "u!" + base64.urlsafe_b64encode(url.encode("utf-8")).decode("ascii").rstrip("=")
    item_url = f"{GRAPH_BASE_URL}/shares/{encoded}/driveItem"
    limit = _max_workbook_bytes()
    limit_mb = round(limit / (1024 * 1024), 1)
    try:
        with urllib.request.urlopen(_graph_get(item_url, token, True), timeout=GRAPH_TIMEOUT_SECONDS) as resp:
            item = json.loads(resp.read(2 * 1024 * 1024).decode("utf-8"))
        if not isinstance(item, dict):
            raise SharePointSyncError("Microsoft Graph returned an unexpected response.")
        if "folder" in item:
            raise SharePointSyncError("The configured link points to a folder, not an Excel workbook.")
        name = str(item.get("name") or "workbook.xlsx")[:200]
        try:
            size = int(item.get("size") or 0)
        except (TypeError, ValueError):
            size = 0
        if size > limit:
            raise SharePointSyncError(f"The workbook is larger than the {limit_mb} MB limit.")
        meta = {
            "name": name,
            "size": size,
            "eTag": item.get("eTag") or item.get("cTag"),
            "lastModifiedDateTime": item.get("lastModifiedDateTime"),
        }
        with urllib.request.urlopen(_graph_get(f"{item_url}/content", token, False), timeout=GRAPH_TIMEOUT_SECONDS) as resp:
            content = resp.read(limit + 1)
    except SharePointSyncError:
        raise
    except urllib.error.HTTPError as exc:
        code = exc.code
        exc.close()
        raise SharePointSyncError(_graph_http_message(code)) from None
    except (urllib.error.URLError, TimeoutError, OSError):
        raise SharePointSyncError("Could not reach Microsoft Graph. Check the server's network access.") from None
    except ValueError:
        raise SharePointSyncError("Microsoft Graph returned an unexpected response.") from None
    if len(content) > limit:
        raise SharePointSyncError(f"The workbook is larger than the {limit_mb} MB limit.")
    if not content:
        raise SharePointSyncError("The workbook download was empty.")
    return name, content, meta


def _default_token_provider() -> str:
    return attachment_resolver._acquire_graph_token()


def _dataset_status_update(dataset: str, **changes: Any) -> None:
    with _SYNC_STATE_LOCK:
        _SYNC_STATE["datasets"][dataset].update(changes)


def _stored_source(dataset: str, paths: ReferencePaths) -> str | None:
    if dataset == "roster":
        return load_roster_override(paths.roster).get("source")
    if dataset == "routing":
        return load_routing(paths.routing).get("source")
    return bob_summary(paths.bob).get("source")


def _dataset_path(dataset: str, paths: ReferencePaths) -> Path:
    return {"roster": paths.roster, "routing": paths.routing, "bob": paths.bob}[dataset]


def _import_dataset(dataset: str, content: bytes, shared: bool, paths: ReferencePaths, source: str) -> int:
    if dataset == "roster":
        parsed = parse_roster_xlsx(content)
        record = save_roster_override(paths.roster, parsed, source=source)
        return len(record.get("pcRoster") or [])
    if dataset == "routing":
        routes = parse_routing_xlsx(content, only_named_sheets=shared)
        return len(save_routing(paths.routing, routes, source=source)["routes"])
    rows = parse_bob_xlsx(content, only_named_sheets=shared)
    return int(save_bob(paths.bob, rows, source=source)["count"])


def _sync_dataset(
    dataset: str,
    download: tuple[str, bytes, dict[str, Any]],
    shared: bool,
    paths: ReferencePaths,
) -> None:
    name, content, meta = download
    source = f"sharepoint:{name}"
    etag = str(meta.get("eTag") or "")
    path_key = str(_dataset_path(dataset, paths))
    now = _now_iso()
    status = {"fileName": name, "lastAttemptAt": now, "lastModified": meta.get("lastModifiedDateTime")}

    # Unchanged workbook whose import is still the stored dataset: nothing to re-parse.
    if etag and _LAST_SYNCED.get(dataset) == (etag, path_key, source) and _stored_source(dataset, paths) == source:
        _dataset_status_update(dataset, ok=True, error=None, lastSuccessAt=now, **status)
        return

    try:
        count = _import_dataset(dataset, content, shared, paths, source)
    except ValueError as exc:
        message = str(exc)[:300]
        logger.warning("[sharepoint-sync] %s: %s could not be imported: %s", dataset, name, message)
        _dataset_status_update(dataset, ok=False, error=message, **status)
        return
    except Exception as exc:
        logger.warning("[sharepoint-sync] %s: %s could not be read (%s)", dataset, name, type(exc).__name__)
        _dataset_status_update(
            dataset, ok=False, error="Could not read the workbook. Make sure the link points to an .xlsx file.", **status
        )
        return

    if etag:
        _LAST_SYNCED[dataset] = (etag, path_key, source)
    else:
        _LAST_SYNCED.pop(dataset, None)
    logger.info("[sharepoint-sync] %s: imported %d records from %s", dataset, count, name)
    _dataset_status_update(dataset, ok=True, error=None, lastSuccessAt=now, count=count, **status)


def _record_dataset_error(dataset: str, message: str) -> None:
    logger.warning("[sharepoint-sync] %s: %s", dataset, message)
    _dataset_status_update(dataset, ok=False, error=message, lastAttemptAt=_now_iso())


def run_sharepoint_sync(
    paths: ReferencePaths,
    fetch: Callable[[str, str], tuple[str, bytes, dict[str, Any]]] | None = None,
    token_provider: Callable[[], str] | None = None,
) -> dict[str, Any]:
    """Pull configured SharePoint workbooks into the stores. Failed datasets keep their stored data."""
    fetch = fetch or fetch_sharepoint_file
    token_provider = token_provider or _default_token_provider
    with _SYNC_RUN_LOCK:
        with _SYNC_STATE_LOCK:
            _SYNC_STATE["syncing"] = True
        try:
            _run_sync_locked(paths, fetch, token_provider)
        finally:
            with _SYNC_STATE_LOCK:
                _SYNC_STATE["syncing"] = False
                _SYNC_STATE["lastSyncAt"] = _now_iso()
    return sharepoint_status()


def _run_sync_locked(
    paths: ReferencePaths,
    fetch: Callable[[str, str], tuple[str, bytes, dict[str, Any]]],
    token_provider: Callable[[], str],
) -> None:
    urls = sharepoint_urls()
    if not urls:
        return

    try:
        token = token_provider()
    except SharePointSyncError as exc:
        token, token_error = "", str(exc)
    except Exception as exc:
        logger.warning("[sharepoint-sync] Graph sign-in failed (%s)", type(exc).__name__)
        token, token_error = "", "Microsoft Graph sign-in failed. Check the MS_GRAPH_* settings."
    else:
        token_error = "" if token else "SharePoint authentication is not configured (MS_GRAPH_* settings)."
    if token_error:
        for dataset in urls:
            _record_dataset_error(dataset, token_error)
        return

    downloads: dict[str, tuple[str, bytes, dict[str, Any]] | str] = {}
    for dataset in DATASETS:
        if dataset not in urls:
            continue
        url, shared = urls[dataset]
        if url not in downloads:
            try:
                downloads[url] = fetch(url, token)
            except SharePointSyncError as exc:
                downloads[url] = str(exc)
            except Exception as exc:
                logger.warning("[sharepoint-sync] download failed (%s)", type(exc).__name__)
                downloads[url] = "Could not download the SharePoint workbook."
        result = downloads[url]
        if isinstance(result, str):
            _record_dataset_error(dataset, result)
            continue
        _sync_dataset(dataset, result, shared, paths)


def start_background_sync(paths: ReferencePaths) -> Callable[[], None]:
    """Sync now, then every CMAT_SHAREPOINT_SYNC_MINUTES (0 = startup only). Returns a stop callable."""
    stop_event = threading.Event()
    minutes = sync_minutes()

    def _worker() -> None:
        while not stop_event.is_set():
            try:
                run_sharepoint_sync(paths)
            except Exception as exc:
                logger.error("[sharepoint-sync] unexpected failure (%s)", type(exc).__name__)
            if minutes <= 0 or stop_event.wait(minutes * 60):
                return

    thread = threading.Thread(target=_worker, name="cmat-sharepoint-sync", daemon=True)
    thread.start()
    logger.info(
        "[sharepoint-sync] background sync started (%s)",
        f"every {minutes} min" if minutes else "startup and on demand only",
    )

    def stop() -> None:
        stop_event.set()
        thread.join(timeout=5)

    return stop


def sharepoint_status() -> dict[str, Any]:
    urls = sharepoint_urls()
    with _SYNC_STATE_LOCK:
        datasets = {
            name: {"configured": name in urls, **_SYNC_STATE["datasets"][name]}
            for name in DATASETS
        }
        syncing = bool(_SYNC_STATE["syncing"])
        last_sync = _SYNC_STATE["lastSyncAt"]
    return {
        "configured": bool(urls),
        "authConfigured": graph_auth_configured(),
        "syncMinutes": sync_minutes(),
        "syncing": syncing,
        "lastSyncAt": last_sync,
        "datasets": datasets,
    }


def reference_status(paths: ReferencePaths) -> dict[str, Any]:
    roster = load_roster_override(paths.roster)
    roster_live = bool(roster.get("custom"))
    routing = load_routing(paths.routing)
    bob = bob_summary(paths.bob)
    return {
        "requireLiveData": require_live_data(),
        "roster": {
            "live": roster_live,
            "source": roster.get("source") if roster_live else None,
            "updatedAt": roster.get("updatedAt") if roster_live else None,
            "pcCount": len(roster.get("pcRoster") or []),
            "qaCount": len(roster.get("qaRoster") or []),
        },
        "routing": {
            "live": routing["custom"],
            "source": routing["source"],
            "updatedAt": routing["updatedAt"],
            "count": len(routing["routes"] or []),
        },
        "bob": {
            "live": bob["custom"],
            "source": bob["source"],
            "updatedAt": bob["updatedAt"],
            "count": bob["count"],
        },
        "sharepoint": sharepoint_status(),
    }
