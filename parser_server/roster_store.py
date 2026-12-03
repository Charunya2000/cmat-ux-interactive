"""
Dynamic Roster Override Store & Excel Importer for the CMAT Assignment Agent.
Allows proposal managers to update consultant PTO windows, active load, capacity,
and skill tags via JSON API or Excel upload without editing frontend JS source.
"""

from __future__ import annotations

import io
import json
import os
import re
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


# Serialises roster writes/deletes across request threads.
ROSTER_LOCK = threading.RLock()


def _atomic_write(path: Path, data: Any) -> None:
    tmp_path = path.with_suffix(f"{path.suffix}.{uuid.uuid4().hex}.tmp")
    tmp_path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    try:
        for attempt in range(5):
            try:
                os.replace(tmp_path, path)
                return
            except PermissionError:
                # Windows briefly locks a file another thread is reading.
                if attempt == 4:
                    raise
                time.sleep(0.05 * (attempt + 1))
    finally:
        tmp_path.unlink(missing_ok=True)


def normalize_roster_entry(raw: dict[str, Any], default_level: int = 3) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    name = str(raw.get("n") or raw.get("name") or "").strip()
    if not name:
        return None

    def _opt_int(val: Any) -> int | None:
        if val is None or val == "":
            return None
        try:
            return int(float(val))
        except (TypeError, ValueError):
            return None

    def _opt_float(val: Any) -> float | None:
        if val is None or val == "":
            return None
        try:
            return round(float(val), 2)
        except (TypeError, ValueError):
            return None

    level = _opt_int(raw.get("l") if "l" in raw else raw.get("level"))
    level = max(1, min(5, level if level is not None else default_level))

    capsule = str(raw.get("c") or raw.get("capsule") or "Capsule I").strip()
    director = str(raw.get("d") or raw.get("teamLead") or raw.get("director") or "").strip()
    cap = _opt_int(raw.get("cap") if "cap" in raw else raw.get("capacityScore"))
    active = _opt_int(raw.get("a") if "a" in raw else raw.get("activeProjects"))
    avg = _opt_float(raw.get("avg") if "avg" in raw else raw.get("avgComplexity"))

    raw_skills = raw.get("s") if "s" in raw else raw.get("skills")
    skills: list[str] = []
    if isinstance(raw_skills, str):
        skills = [s.strip().lower() for s in re.split(r"[,;|]+", raw_skills) if s.strip()]
    elif isinstance(raw_skills, list):
        skills = [str(s).strip().lower() for s in raw_skills if str(s).strip()]

    raw_hist = raw.get("h") if "h" in raw else raw.get("history")
    lead_h = 0
    support_h = 0
    if isinstance(raw_hist, dict):
        lead_h = _opt_int(raw_hist.get("lead")) or 0
        support_h = _opt_int(raw_hist.get("support")) or 0
    else:
        lead_h = _opt_int(raw.get("leadHistory")) or 0
        support_h = _opt_int(raw.get("supportHistory")) or 0

    raw_pto = raw.get("p") if "p" in raw else raw.get("pto")
    pto_ranges: list[list[str]] = []
    if isinstance(raw_pto, list):
        for item in raw_pto:
            if isinstance(item, (list, tuple)) and len(item) >= 2:
                start = str(item[0] or "").strip()
                end = str(item[1] or "").strip()
                label = str(item[2] if len(item) >= 3 else f"{name} - PTO").strip()
                if start and end:
                    pto_ranges.append([start, end, label])
    elif isinstance(raw_pto, str) and raw_pto.strip():
        for chunk in re.split(r"[;\n]+", raw_pto):
            m = re.search(r"(\d{4}-\d{2}-\d{2})\s*(?:to|\.\.|-|–)\s*(\d{4}-\d{2}-\d{2})", chunk)
            if m:
                pto_ranges.append([m.group(1), m.group(2), f"{name} - PTO"])
            else:
                single = re.search(r"(\d{4}-\d{2}-\d{2})", chunk)
                if single:
                    pto_ranges.append([single.group(1), single.group(1), f"{name} - PTO"])

    return {
        "n": name,
        "l": level,
        "c": capsule,
        "d": director,
        "cap": cap,
        "a": active,
        "avg": avg,
        "s": skills,
        "h": {"lead": lead_h, "support": support_h},
        "p": pto_ranges,
    }


def load_roster_override(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {"custom": False, "pcRoster": None, "qaRoster": None, "updatedAt": None}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        pc = data.get("pcRoster")
        qa = data.get("qaRoster")
        return {
            "custom": bool(pc or qa),
            "pcRoster": pc if isinstance(pc, list) else None,
            "qaRoster": qa if isinstance(qa, list) else None,
            "updatedAt": data.get("updatedAt"),
            "source": data.get("source") or "api",
        }
    except Exception:
        return {"custom": False, "pcRoster": None, "qaRoster": None, "updatedAt": None}


def save_roster_override(path: Path, payload: dict[str, Any], source: str = "api") -> dict[str, Any]:
    raw_pc = payload.get("pcRoster")
    raw_qa = payload.get("qaRoster")
    pc_list = [e for e in (normalize_roster_entry(x, 3) for x in (raw_pc or [])) if e] if isinstance(raw_pc, list) else None
    qa_list = [e for e in (normalize_roster_entry(x, 4) for x in (raw_qa or [])) if e] if isinstance(raw_qa, list) else None

    if pc_list is not None and len(pc_list) == 0:
        raise ValueError("pcRoster cannot be an empty list.")
    if qa_list is not None and len(qa_list) == 0:
        raise ValueError("qaRoster cannot be an empty list.")
    if pc_list is None and qa_list is None:
        raise ValueError("Provide at least one of pcRoster or qaRoster.")

    # Auto-derive QA roster (level + 1, capped at 5) when only PC roster is supplied
    if pc_list is not None and qa_list is None:
        qa_list = [
            {**entry, "l": min(5, int(entry["l"]) + 1)}
            for entry in pc_list
        ]

    record = {
        "custom": True,
        "pcRoster": pc_list,
        "qaRoster": qa_list,
        "updatedAt": datetime.now(timezone.utc).isoformat(),
        "source": source,
    }
    with ROSTER_LOCK:
        _atomic_write(path, record)
    return record


def parse_roster_xlsx(file_bytes: bytes) -> dict[str, list[dict[str, Any]]]:
    """
    Parse an Excel roster workbook into { pcRoster, qaRoster }.
    Supports a single sheet (auto-deriving QA levels) or separate PC / QA sheets.
    """
    import openpyxl
    from attachment_resolver import ensure_zip_within_limits
    from reference_data import sheet_kind

    ensure_zip_within_limits(file_bytes, "roster workbook")
    # Read-only streaming: combined workbooks can hold tens of thousands of BoB rows we skip.
    wb = openpyxl.load_workbook(io.BytesIO(file_bytes), read_only=True, data_only=True)
    sheet_rows: list[tuple[str, list[tuple[Any, ...]]]] = []
    try:
        for sheet_name in wb.sheetnames:
            # A combined SharePoint workbook also carries routing and Book of Business sheets.
            if sheet_kind(sheet_name) in ("routing", "bob"):
                continue
            ws = wb[sheet_name]
            if not hasattr(ws, "iter_rows"):
                continue  # Chartsheets have no cells.
            ws.reset_dimensions()  # Stored sheet dimensions can be stale; read every row present.
            sheet_rows.append((sheet_name, list(ws.iter_rows(values_only=True))))
    finally:
        wb.close()

    pc_entries: list[dict[str, Any]] = []
    qa_entries: list[dict[str, Any]] = []

    for sheet_name, rows in sheet_rows:
        if len(rows) < 2:
            continue

        header_idx = -1
        col_map: dict[str, int] = {}
        for r_idx, row in enumerate(rows[:10]):
            norm_cols = [re.sub(r"[^a-z0-9]+", "", str(c or "").lower()) for c in row]
            if any(c in ("name", "consultant", "pcname", "proposalconsultant") for c in norm_cols):
                header_idx = r_idx
                for c_idx, col_key in enumerate(norm_cols):
                    if col_key in ("name", "consultant", "pcname", "proposalconsultant"):
                        col_map.setdefault("name", c_idx)
                    elif col_key in ("level", "pclevel", "qalevel", "tier"):
                        col_map.setdefault("level", c_idx)
                    elif "capsule" in col_key:
                        col_map.setdefault("capsule", c_idx)
                    elif col_key in ("teamlead", "director", "manager", "lead"):
                        col_map.setdefault("teamLead", c_idx)
                    elif "cap" in col_key:
                        col_map.setdefault("cap", c_idx)
                    elif col_key in ("active", "activeprojects", "projects"):
                        col_map.setdefault("active", c_idx)
                    elif "avg" in col_key:
                        col_map.setdefault("avg", c_idx)
                    elif "skill" in col_key or "market" in col_key or "tag" in col_key:
                        col_map.setdefault("skills", c_idx)
                    elif "pto" in col_key or "leave" in col_key or "outofoffice" in col_key:
                        col_map.setdefault("pto", c_idx)
                    elif col_key in ("leadhistory", "leads"):
                        col_map.setdefault("leadHistory", c_idx)
                    elif col_key in ("supporthistory", "supports"):
                        col_map.setdefault("supportHistory", c_idx)
                break

        if header_idx < 0 or "name" not in col_map:
            continue

        is_qa_sheet = "qa" in sheet_name.lower()
        target = qa_entries if is_qa_sheet else pc_entries

        for row in rows[header_idx + 1:]:
            def _cell(key: str) -> Any:
                idx = col_map.get(key)
                if idx is None or idx >= len(row):
                    return None
                val = row[idx]
                if hasattr(val, "strftime"):
                    return val.strftime("%Y-%m-%d")
                return val

            entry = normalize_roster_entry(
                {
                    "name": _cell("name"),
                    "level": _cell("level"),
                    "capsule": _cell("capsule") or "Capsule I",
                    "teamLead": _cell("teamLead") or "",
                    "capacityScore": _cell("cap"),
                    "activeProjects": _cell("active"),
                    "avgComplexity": _cell("avg"),
                    "skills": _cell("skills") or "",
                    "pto": _cell("pto") or "",
                    "leadHistory": _cell("leadHistory"),
                    "supportHistory": _cell("supportHistory"),
                },
                default_level=4 if is_qa_sheet else 3,
            )
            if entry:
                target.append(entry)

    if not pc_entries and not qa_entries:
        raise ValueError("No valid roster rows found. Expected a header row with at least a 'Name' column.")

    result: dict[str, list[dict[str, Any]]] = {}
    if pc_entries:
        result["pcRoster"] = pc_entries
    if qa_entries:
        result["qaRoster"] = qa_entries
    return result
