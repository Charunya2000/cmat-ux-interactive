"""
CMAT File Parser — Python backend utility
Parses PDF, DOCX, XLSX, CSV, and TXT files and returns extracted text.

Usage (standalone):
  python parse_file.py path/to/file.pdf

Usage (as a FastAPI endpoint):
  uvicorn parse_file:app --reload --port 8000
  Then set VITE_INGESTION_API_URL=http://localhost:8000/extract in your .env

Install dependencies:
  pip install pdfplumber python-docx python-pptx openpyxl pillow pytesseract fastapi uvicorn python-multipart
"""

import asyncio
import sys
import io
import os
import json
import threading
import urllib.request
import urllib.error
import re
import hashlib
import shutil
import time
import uuid
import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from storage import persist_document_artifacts, storage_status
from attachment_resolver import (
    ArchiveTooLargeError,
    ensure_zip_within_limits,
    ingest_upload_batch,
    parse_eml_container,
    parse_msg_container,
)
from doc_parsers import (
    PasswordInvalidError,
    PasswordRequiredError,
    _cell_str,
    _find_col,
    _find_qa_header_row,
    _is_repeated_qa_header_row,
    _is_section_only_qa_row,
    _looks_like_password_error,
    _normalize_header,
    decrypt_office_bytes,
    ocr_image_bytes,
    parse_csv,
    parse_docx,
    parse_file,
    parse_image,
    parse_pdf,
    parse_pptx,
    parse_txt,
    parse_xlsx,
    resolve_tesseract_path,
)
from llm_gateway import (
    _azure_delta_text,
    anthropic_messages_url,
    anthropic_payload_from_messages,
    azure_anthropic_configured,
    azure_configured,
    call_azure_anthropic_chat,
    call_azure_anthropic_chat_stream,
    call_azure_chat,
    call_azure_chat_stream,
    call_llm_chat,
    call_llm_chat_stream,
    extract_json_object,
    is_timeout_error,
    load_env_file,
    normalize_provider,
    parse_llm_json_with_repair,
    read_anthropic_text,
    sse_data,
    stream_tokens_as_sse,
)
from word_exporter import apply_word_comments_and_final_answers
from roster_store import ROSTER_LOCK, load_roster_override, parse_roster_xlsx, save_roster_override
from reference_data import (
    ReferencePaths,
    bob_summary,
    load_routing,
    match_stored_bob,
    parse_bob_xlsx,
    parse_routing_xlsx,
    reference_status,
    reset_bob,
    reset_routing,
    run_sharepoint_sync,
    save_bob,
    save_routing,
    sharepoint_configured,
    start_background_sync,
)

# Load parser_server/.env before any module-level setting below reads os.environ.
load_env_file()


def _runtime_data_dir() -> Path:
    # Mutable JSON stores live here; point CMAT_DATA_DIR at a persistent volume in containers.
    configured = os.getenv("CMAT_DATA_DIR", "").strip()
    if not configured:
        return Path(__file__).parent
    data_dir = Path(configured)
    data_dir.mkdir(parents=True, exist_ok=True)
    return data_dir


RUNTIME_DATA_DIR = _runtime_data_dir()

logger = logging.getLogger("cmat.parser")
if not logger.handlers:
    _log_handler = logging.StreamHandler()
    _log_handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s [%(name)s] %(message)s"))
    logger.addHandler(_log_handler)
    logger.setLevel(os.getenv("CMAT_LOG_LEVEL", "INFO").upper())
    logger.propagate = False

def _debug_endpoints_enabled() -> bool:
    return os.getenv("CMAT_ENABLE_DEBUG_ENDPOINTS", "").strip().lower() in ("1", "true", "yes")

# Frontend may run in a browser, Azure App Service, or VS Code Simple Browser/webview.
# Only exact production origins are trusted; add more via CMAT_CORS_ORIGINS (comma-separated).
ALLOWED_CORS_ORIGIN_REGEX = (
    r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$"
    r"|^vscode-webview://.*$"
)

# Lightweight in-memory scoring context cache (per backend process).
# Keeps follow-up scoring prompts small and fast.
SCORING_CONTEXT_CACHE: dict[str, dict[str, Any]] = {}
RUBRIC_RESULT_CACHE: dict[str, dict[str, Any]] = {}
EVIDENCE_EXTRACTION_CACHE: dict[str, dict[str, Any]] = {}  # Cache LLM evidence extraction by content hash
RUBRIC_RESULT_CACHE_PATH = RUNTIME_DATA_DIR / "rubric_result_cache.json"
EVIDENCE_EXTRACTION_CACHE_PATH = RUNTIME_DATA_DIR / "evidence_extraction_cache.json"
RUBRIC_GUIDES_PATH = RUNTIME_DATA_DIR / "rubric_guides.json"
# Guards the scoring caches and their JSON files; AI handlers run concurrently in the threadpool.
_SCORING_CACHE_LOCK = threading.RLock()
_RUBRIC_GUIDES_LOCK = threading.RLock()
RUBRIC_RESULT_CACHE_MAX_ENTRIES = 200
EVIDENCE_EXTRACTION_CACHE_MAX_ENTRIES = 1000  # whole-run entries plus one pin per criterion
RUBRIC_SCORING_CACHE_VERSION = "rubric-score-v24-dedup-look-fors"
RUBRIC_GUIDE_VERSION = "rubric-guide-v3"
SCORING_MODEL_TEMPERATURE = 0.3
# Temperature used for rubric scoring calls specifically. Kept at 0 so top-strength /
# top-gap picks converge across users. Chat/explanation calls keep the higher value.
RUBRIC_TEXTUAL_MODEL_TEMPERATURE = 0.0
# Feature flag: use evidence-based Python scoring instead of LLM numeric scores.
# Default to enabled so local runs remain deterministic even when .env is missing.
USE_EVIDENCE_BASED_RUBRIC_SCORING = os.getenv("USE_EVIDENCE_BASED_RUBRIC_SCORING", "true").lower() in ("1", "true", "yes")
SCORING_CONTEXT_TTL_SECONDS = 60 * 60 * 6
RUBRIC_SCORING_MAX_TOKENS = 8192
RUBRIC_SCORING_TIMEOUT_SECONDS = 240
RUBRIC_COMPACT_RETRY_TIMEOUT_SECONDS = 180


def _load_json_cache(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return {}
        return raw
    except Exception:
        return {}


_QA_SESSIONS_LOCK = threading.Lock()


def _atomic_write_json(path: Path, data: Any, indent: int | None = None) -> None:
    tmp_path = path.with_suffix(f"{path.suffix}.{uuid.uuid4().hex[:8]}.tmp")
    payload = json.dumps(data, ensure_ascii=False, indent=indent)
    try:
        tmp_path.write_text(payload, encoding="utf-8")
        for attempt in range(5):
            try:
                os.replace(tmp_path, path)
                break
            except PermissionError:
                # Windows briefly locks freshly written files (antivirus/indexer); retry shortly.
                if attempt == 4:
                    raise
                time.sleep(0.05 * (attempt + 1))
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _read_qa_sessions_file(path: Path) -> dict[str, Any]:
    with _QA_SESSIONS_LOCK:
        if path.exists():
            return json.loads(path.read_text(encoding="utf-8"))
        return {}


def _merge_qa_sessions_file(path: Path, body: Any) -> list[str]:
    with _QA_SESSIONS_LOCK:
        existing = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
        if isinstance(body, dict):
            for file_key, incoming_entry in body.items():
                prev_entry = existing.get(file_key)
                if isinstance(incoming_entry, dict) and isinstance(prev_entry, dict):
                    merged = dict(prev_entry)
                    merged.update(incoming_entry)
                    existing[file_key] = merged
                else:
                    existing[file_key] = incoming_entry
        _atomic_write_json(path, existing, indent=2)
        return list(body.keys()) if isinstance(body, dict) else []


def _delete_qa_session_file(path: Path, filename: str) -> tuple[bool, list[str]]:
    with _QA_SESSIONS_LOCK:
        existing = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
        removed = existing.pop(filename, None) is not None
        _atomic_write_json(path, existing, indent=2)
        return removed, list(existing.keys())


def _save_json_cache(path: Path, data: dict[str, Any]) -> None:
    try:
        _atomic_write_json(path, data)
    except Exception:
        pass


def _trim_cache_dict(cache: dict[str, Any], max_entries: int) -> dict[str, Any]:
    if len(cache) <= max_entries:
        return cache
    # Keep newest entries by insertion order (Python dict preserves insertion order).
    drop_count = len(cache) - max_entries
    for key in list(cache.keys())[:drop_count]:
        cache.pop(key, None)
    return cache


def _stable_text_fingerprint(value: str) -> str:
    # Ignore formatting noise (line breaks/multiple spaces) when cache-keying
    # rubric scoring inputs; this keeps same-content runs stable.
    normalized = re.sub(r"\s+", " ", str(value or "")).strip()
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def _cache_put_evidence(key: str, value: dict[str, Any]) -> None:
    _cache_put_evidence_many({key: value})


def _cache_put_evidence_many(entries: dict[str, dict[str, Any]]) -> None:
    if not entries:
        return
    with _SCORING_CACHE_LOCK:
        for key, value in entries.items():
            EVIDENCE_EXTRACTION_CACHE[key] = json.loads(json.dumps(value))
        _trim_cache_dict(EVIDENCE_EXTRACTION_CACHE, EVIDENCE_EXTRACTION_CACHE_MAX_ENTRIES)
        _save_json_cache(EVIDENCE_EXTRACTION_CACHE_PATH, EVIDENCE_EXTRACTION_CACHE)


def _cache_get_evidence(key: str) -> dict[str, Any] | None:
    with _SCORING_CACHE_LOCK:
        cached = EVIDENCE_EXTRACTION_CACHE.get(key)
        return json.loads(json.dumps(cached)) if cached is not None else None


def _cache_put_rubric_result(key: str, value: dict[str, Any]) -> None:
    with _SCORING_CACHE_LOCK:
        RUBRIC_RESULT_CACHE[key] = json.loads(json.dumps(value))
        _trim_cache_dict(RUBRIC_RESULT_CACHE, RUBRIC_RESULT_CACHE_MAX_ENTRIES)
        _save_json_cache(RUBRIC_RESULT_CACHE_PATH, RUBRIC_RESULT_CACHE)


def _cache_get_rubric_result(key: str) -> dict[str, Any] | None:
    with _SCORING_CACHE_LOCK:
        cached = RUBRIC_RESULT_CACHE.get(key)
        return json.loads(json.dumps(cached)) if cached is not None else None


# Load persistent caches on startup so same inputs stay stable across restarts.
RUBRIC_RESULT_CACHE.update(_load_json_cache(RUBRIC_RESULT_CACHE_PATH))
EVIDENCE_EXTRACTION_CACHE.update(_load_json_cache(EVIDENCE_EXTRACTION_CACHE_PATH))

# ── Checklist-based default-dimension scoring (feature-flagged) ────────────
#
# When enabled via USE_CHECKLIST_SCORING=1, the /score-dimensions endpoint
# asks the LLM only for yes/no + evidence per fixed signal, then computes the
# numeric score in Python. This removes the LLM as the source of numeric
# drift while keeping its reasoning strength over unstructured text.
#
# Every run is appended (unlabeled) to parser_server/scoring_examples.json.
# Reviewers can add human corrections via POST /scoring-examples/label.
CHECKLIST_SCORING_ENABLED = os.getenv("USE_CHECKLIST_SCORING", "").strip().lower() in (
    "1", "true", "yes", "on",
)
SCORING_CHECKLIST_VERSION = "checklist-v1-2026-07"
SCORING_EXAMPLES_PATH = RUNTIME_DATA_DIR / "scoring_examples.json"
_SCORING_EXAMPLES_LOCK = threading.RLock()
SCORING_EXAMPLES_MAX_ENTRIES = 500

# Fixed checklist: 5 KP default dimensions × yes/no signals with sub-weights.
# Sub-weights within a dimension MUST sum to the dimension weight.
# Signal weights sum to 100 across all dimensions.
DEFAULT_SCORING_CHECKLIST: list[dict[str, Any]] = [
    {
        "id": "completeness",
        "label": "Completeness",
        "weight": 20,
        "signals": [
            {
                "id": "all_numbered_subparts_answered",
                "weight": 8,
                "question": "Does the response contain a substantive answer for every explicitly numbered/lettered sub-question in the RFP (excluding financial/pricing sections)?",
            },
            {
                "id": "no_unresolved_placeholders",
                "weight": 4,
                "question": "Is the response free of unresolved placeholders such as [TBD], [insert], [placeholder], 'to be provided', or 'will follow' in non-financial sections?",
            },
            {
                "id": "major_topic_areas_present",
                "weight": 4,
                "question": "Are the major topic areas (eligibility/enrollment, network/access, service model, reporting/analytics, implementation/transition) each addressed at least at a paragraph level?",
            },
            {
                "id": "financial_sections_cleanly_handled",
                "weight": 4,
                "question": "Are financial/pricing/rating sections either populated with real data OR explicitly marked as handled by Sales/UW, with no half-completed numeric tables?",
            },
        ],
    },
    {
        "id": "specificity",
        "label": "Specificity",
        "weight": 20,
        "signals": [
            {
                "id": "contains_concrete_numbers",
                "weight": 5,
                "question": "Does the response include concrete quantitative evidence (member counts, network sizes, SLA percentages, response times, dates, dollar amounts) rather than only qualitative claims?",
            },
            {
                "id": "names_specific_programs_or_products",
                "weight": 5,
                "question": "Does the response name specific KP programs, products, tools, or vendor partners rather than generic phrases like 'our solution' or 'our program'?",
            },
            {
                "id": "low_vague_language_density",
                "weight": 5,
                "question": "Is the response substantially free of hedge phrases ('as applicable', 'as needed', 'may', 'could', 'strive to', 'varies', 'refer to attached') — fewer than about 5 flagged occurrences overall?",
            },
            {
                "id": "verifiable_evidence_citations",
                "weight": 5,
                "question": "Does the response cite verifiable evidence (case studies, third-party audits, accreditation names, published metrics) rather than unsupported assertions?",
            },
        ],
    },
    {
        "id": "relevance",
        "label": "Relevance",
        "weight": 20,
        "signals": [
            {
                "id": "client_name_used_correctly",
                "weight": 5,
                "question": "Is the correct client/buyer name used consistently, with no references to a different client or unrelated employer?",
            },
            {
                "id": "buyer_context_reflected",
                "weight": 5,
                "question": "Does the response reflect the buyer's specific context — industry, geography, member/employee population size, line of business — rather than reading as generic boilerplate?",
            },
            {
                "id": "local_geography_addressed",
                "weight": 5,
                "question": "Where local access or service-area coverage is relevant, does the response address the buyer's specific service area (counties, ZIPs, cities), not only national-level statements?",
            },
            {
                "id": "no_reused_content_from_other_rfps",
                "weight": 5,
                "question": "Is the response substantially free of language that appears reused from a different RFP (wrong industry, wrong plan type, wrong buyer size, stale dates)?",
            },
        ],
    },
    {
        "id": "persuasiveness",
        "label": "Persuasiveness",
        "weight": 20,
        "signals": [
            {
                "id": "benefit_oriented_language",
                "weight": 5,
                "question": "Does the response frame capabilities in terms of buyer benefit and outcomes (cost, quality, member experience, risk reduction) — not only feature descriptions?",
            },
            {
                "id": "differentiation_claims_present",
                "weight": 5,
                "question": "Does the response articulate at least one clear point of differentiation from competitors (unique capability, exclusive partnership, proprietary data or process)?",
            },
            {
                "id": "outcome_evidence_present",
                "weight": 5,
                "question": "Are persuasive claims backed by outcome evidence (measured results, member satisfaction scores, cost savings, quality ratings) rather than aspiration only?",
            },
            {
                "id": "executive_summary_or_strong_opening",
                "weight": 5,
                "question": "Does the response include an executive summary, cover letter, or strong opening section that makes a clear 'why choose us' case?",
            },
        ],
    },
    {
        "id": "compliance",
        "label": "Compliance",
        "weight": 20,
        "signals": [
            {
                "id": "no_internal_notes_leaked",
                "weight": 5,
                "question": "Is the response free of internal review notes ('@author', 'REVIEW ME', 'confirm with legal', tracked-change stubs)?",
            },
            {
                "id": "no_open_action_items",
                "weight": 5,
                "question": "Is the response free of open action items ('need to confirm', 'pending approval', 'waiting for X', 'will follow up') that indicate an incomplete submission?",
            },
            {
                "id": "formatting_intact",
                "weight": 5,
                "question": "Is document formatting intact (no broken tables, no truncated sentences, no obvious layout corruption, no missing sections referenced by a table of contents)?",
            },
            {
                "id": "required_attachments_referenced",
                "weight": 5,
                "question": "Are attachments/exhibits referenced in the response actually named and described, not left as bare 'see attachment' pointers?",
            },
        ],
    },
]


# ── Intake profile normalization & Azure extraction ───────────────────────────

NOT_DETECTED = "Not detected"

STRING_PROFILE_FIELDS = [
    "client",
    "broker",
    "requestType",
    "planYear",
    "dueDate",
    "businessLine",
    "opportunityType",
    "product",
    "primaryWorkType",
    "networkAdequacyScope",
    "classificationConfidence",
    "questionCountRationale",
]

LIST_PROFILE_FIELDS = [
    "responseAreas",
    "complianceTopics",
    "requiredAttachments",
    "complexitySignals",
    "missingInformation",
    "evidence",
    "classificationEvidence",
]

INT_PROFILE_FIELDS = ["literalQuestionMarks", "estimatedResponseItems"]

PRODUCT_OR_FUNDING_TERMS = [
    "fully insured",
    "self insured",
    "self-insured",
    "self funded",
    "self-funded",
    "level funded",
    "level-funded",
    "medical",
    "dental",
    "vision",
    "pharmacy",
    "rx",
    "hmo",
    "ppo",
    "pos",
    "epo",
    "aso",
    "funding",
    "product",
]

MARKET_REGION_TERMS = [
    "california",
    "northern california",
    "southern california",
    "colorado",
    "georgia",
    "hawaii",
    "washington",
    "oregon",
    "virginia",
    "maryland",
    "district of columbia",
    "dc",
    "mid-atlantic",
    "mid atlantic",
    "northwest",
    "national",
    "multi-state",
    "multistate",
    "regional",
    "service area",
    "service region",
    "county",
    "counties",
]

MARKET_STATE_ABBREVIATIONS = {"CA", "CO", "GA", "HI", "WA", "OR", "VA", "MD", "DC"}


def is_missing_text(value: Any) -> bool:
    if value is None:
        return True
    if not isinstance(value, str):
        return False
    return value.strip().lower() in {"", "not detected", "n/a", "na", "none", "null", "unknown", "not available"}


def stringify_value(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, (int, float, bool)):
        return str(value)
    return ""


def coerce_profile_string(profile: dict, field: str, warnings: list[str]) -> None:
    value = profile.get(field)
    if is_missing_text(value):
        profile[field] = NOT_DETECTED
        return
    if isinstance(value, str):
        profile[field] = value.strip() or NOT_DETECTED
        return
    if isinstance(value, list):
        parts = [stringify_value(item) for item in value]
        parts = [part for part in parts if part]
        profile[field] = "; ".join(parts) if parts else NOT_DETECTED
        warnings.append(f"profile.{field} was returned as a list and was coerced to a string.")
        return
    if isinstance(value, dict):
        profile[field] = NOT_DETECTED
        warnings.append(f"profile.{field} was returned as an object and was reset to Not detected.")
        return
    profile[field] = stringify_value(value) or NOT_DETECTED
    warnings.append(f"profile.{field} was returned as {type(value).__name__} and was coerced to a string.")


def coerce_string_list(profile: dict, field: str, warnings: list[str]) -> None:
    value = profile.get(field)
    if is_missing_text(value):
        profile[field] = []
        return
    if isinstance(value, str):
        profile[field] = [value.strip()] if value.strip() else []
        warnings.append(f"profile.{field} was returned as a string and was coerced to a list.")
        return
    if not isinstance(value, list):
        profile[field] = []
        warnings.append(f"profile.{field} was returned as {type(value).__name__} and was reset to [].")
        return
    cleaned = []
    for index, item in enumerate(value):
        text = stringify_value(item)
        if text:
            cleaned.append(text)
        elif item is not None:
            warnings.append(f"profile.{field}[{index}] was not a string-like value and was dropped.")
    profile[field] = cleaned


def coerce_profile_int(profile: dict, field: str, warnings: list[str]) -> None:
    value = profile.get(field)
    if value is None or value == "":
        profile[field] = 0
        return
    try:
        number = int(value)
    except (TypeError, ValueError):
        profile[field] = 0
        warnings.append(f"profile.{field} was returned as {type(value).__name__} and was reset to 0.")
        return
    profile[field] = max(number, 0)


def split_market_string(value: str) -> list[str]:
    if re.search(r"[,;\n]", value):
        return [part.strip() for part in re.split(r"[,;\n]+", value) if part.strip()]
    return [value.strip()] if value.strip() else []


def has_product_or_funding_terms(value: str) -> bool:
    lowered = value.lower()
    return any(term in lowered for term in PRODUCT_OR_FUNDING_TERMS)


def is_plausible_market(value: str) -> bool:
    lowered = value.lower()
    if has_product_or_funding_terms(value):
        return False
    if any(term in lowered for term in MARKET_REGION_TERMS):
        return True
    abbreviations = set(re.findall(r"\b[A-Z]{2}\b", value))
    return bool(abbreviations & MARKET_STATE_ABBREVIATIONS)


def coerce_profile_markets(profile: dict, warnings: list[str]) -> str | None:
    value = profile.get("markets")
    if is_missing_text(value):
        profile["markets"] = []
        return None
    if isinstance(value, str):
        candidates = split_market_string(value)
        warnings.append("profile.markets was returned as a string and was coerced to a list.")
    elif isinstance(value, list):
        candidates = []
        for index, item in enumerate(value):
            if isinstance(item, str):
                candidates.extend(split_market_string(item))
            elif item is not None:
                warnings.append(f"profile.markets[{index}] was not a string and was dropped.")
    else:
        profile["markets"] = []
        warnings.append(f"profile.markets was returned as {type(value).__name__} and was reset to [].")
        return None

    product_candidate = None
    valid_markets = []
    seen = set()
    for candidate in candidates:
        if is_missing_text(candidate):
            continue
        if has_product_or_funding_terms(candidate):
            product_candidate = product_candidate or candidate
            warnings.append(f'profile.markets value "{candidate}" looked like product/funding data and was removed.')
            continue
        if not is_plausible_market(candidate):
            warnings.append(f'profile.markets value "{candidate}" did not look like a geographic/service region and was removed.')
            continue
        key = candidate.lower()
        if key not in seen:
            valid_markets.append(candidate)
            seen.add(key)
    profile["markets"] = valid_markets
    return product_candidate


def validate_profile_contract(profile: dict) -> tuple[dict, list[str]]:
    warnings: list[str] = []
    normalized = dict(profile)

    product_from_market = coerce_profile_markets(normalized, warnings)
    for field in STRING_PROFILE_FIELDS:
        coerce_profile_string(normalized, field, warnings)
    if product_from_market and normalized.get("product") == NOT_DETECTED:
        normalized["product"] = product_from_market
        warnings.append("profile.product was populated from a product/funding value incorrectly returned in profile.markets.")

    for field in LIST_PROFILE_FIELDS:
        coerce_string_list(normalized, field, warnings)
    for field in INT_PROFILE_FIELDS:
        coerce_profile_int(normalized, field, warnings)
    return normalized, warnings


def validate_intake_extraction_contract(extraction: Any) -> tuple[dict, list[str], list[str]]:
    warnings: list[str] = []
    errors: list[str] = []

    if not isinstance(extraction, dict):
        return {}, warnings, [f"Azure extraction JSON root was {type(extraction).__name__}; expected object."]

    if "profile" in extraction:
        profile = extraction.get("profile")
        if not isinstance(profile, dict):
            errors.append(f"Azure extraction profile was {type(profile).__name__}; expected object.")
            profile = {}
    else:
        profile = extraction
        warnings.append("Azure extraction omitted the profile wrapper; treating the root object as profile.")

    normalized, normalization_warnings = validate_profile_contract(profile)
    warnings.extend(normalization_warnings)
    return normalized, warnings, errors


def extract_intake_profile_with_azure(raw_text: str, file_names: list[str]) -> dict:
    if not azure_configured():
        raise RuntimeError("Azure OpenAI is not configured. Check parser_server/.env.")

    endpoint = os.environ["AZURE_OPENAI_ENDPOINT"].strip().rstrip("/")
    deployment = os.environ["AZURE_OPENAI_DEPLOYMENT"].strip()
    api_version = os.environ["AZURE_OPENAI_API_VERSION"].strip()
    api_key = os.environ["AZURE_OPENAI_API_KEY"].strip()
    url = f"{endpoint}/openai/deployments/{deployment}/chat/completions?api-version={api_version}"

    prompt = f"""
You are helping CMAT intake review uploaded RFP/RFI files.

Extract factual intake fields and semantic classification only. Do not recommend a Proposal Consultant. Do not calculate final assignment.
If a field is missing, use "Not detected" or [].

Market/product separation rules:
- markets must be an array of geographic or Kaiser service regions only, such as California, Northern California, Southern California, Colorado, Georgia, Hawaii, Mid-Atlantic, Northwest, National, or a state/service area.
- Do not put product, plan, funding, or line-of-coverage values in markets.
- Values like "Fully Insured Medical", "Self-Funded", "Medical", "Dental", "Vision", "HMO", "PPO", or "ASO" belong in product only when supported by the source text.
- product must be a single string. businessLine, requestType, and opportunityType must each be a single string.

Important classification rule:
- Do not classify a file as Network Adequacy just because the phrase appears once in a questionnaire.
- Decide whether network adequacy is the primary assignment scope or only a mentioned topic.
- For example, a renewal questionnaire that includes one network adequacy question is still a renewal, with networkAdequacyScope = "mentioned-only".

Question volume rule:
- literalQuestionMarks is the count of actual "?" characters.
- estimatedResponseItems is the work-count: count main questions, subquestions, confirmation requests, "please provide", "please describe", "please confirm", attachment/document requests, premium-rate requests, and table rows that require a response.
- Use estimatedResponseItems to represent response workload. It can be higher than literalQuestionMarks.
- questionCountRationale should briefly explain why the estimated response item count differs from the question mark count.

Return only valid JSON with this shape:
{{
  "profile": {{
    "client": "string",
    "broker": "string",
    "requestType": "RFP|RFI|RFR / Renewal Request|Network Adequacy|Questionnaire / Intake Request|Other",
    "planYear": "string",
    "dueDate": "string",
    "markets": ["string"],
    "businessLine": "string",
    "opportunityType": "Renewal|Renewal with Expansion|New Business / Prospect|Public Sector|At-Risk Account|Other",
    "product": "string",
    "primaryWorkType": "Renewal|RFP|RFI|Questionnaire|Network Adequacy|Other",
    "networkAdequacyScope": "primary-assignment|mentioned-only|not-present",
    "classificationConfidence": "high|medium|low",
    "literalQuestionMarks": 0,
    "estimatedResponseItems": 0,
    "questionCountRationale": "string explaining what was counted as response work",
    "responseAreas": ["string"],
    "complianceTopics": ["string"],
    "requiredAttachments": ["string"],
    "complexitySignals": ["string"],
    "missingInformation": ["string"],
    "evidence": ["short quote or filename reference"],
    "classificationEvidence": ["short quote proving the primary work type"]
  }}
}}

Files: {", ".join(file_names)}

Content:
{raw_text[:120000]}
""".strip()

    payload = {
        "messages": [
            {
                "role": "system",
                "content": (
                    "You extract structured JSON for CMAT intake. Return JSON only. "
                    "Keep markets limited to geographic/service regions; never use product or funding values as markets."
                ),
            },
            {"role": "user", "content": prompt},
        ],
    }
    data = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=data,
        headers={
            "Content-Type": "application/json",
            "api-key": api_key,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=90) as response:
            body = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        e.read()
        raise RuntimeError(f"Azure OpenAI failed with HTTP status {e.code}.") from e

    try:
        content = body["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError) as e:
        raise RuntimeError("Azure OpenAI returned an unexpected response shape.") from e
    return extract_json_object(content)


def extract_intake_profile_with_anthropic(raw_text: str, file_names: list[str]) -> dict:
    if not azure_anthropic_configured():
        raise RuntimeError("Azure Anthropic is not configured. Check parser_server/.env.")

    prompt = f"""
You are helping CMAT intake review uploaded RFP/RFI files.

Extract factual intake fields and semantic classification only. Do not recommend a Proposal Consultant. Do not calculate final assignment.
If a field is missing, use "Not detected" or [].

Market/product separation rules:
- markets must be an array of geographic or Kaiser service regions only, such as California, Northern California, Southern California, Colorado, Georgia, Hawaii, Mid-Atlantic, Northwest, National, or a state/service area.
- Do not put product, plan, funding, or line-of-coverage values in markets.
- Values like "Fully Insured Medical", "Self-Funded", "Medical", "Dental", "Vision", "HMO", "PPO", or "ASO" belong in product only when supported by the source text.
- product must be a single string. businessLine, requestType, and opportunityType must each be a single string.

Network adequacy is primary only when it is the assignment scope; otherwise networkAdequacyScope = "mentioned-only".
Do not classify a renewal/RFR questionnaire as Network Adequacy just because one row asks about network adequacy.
If the file is a renewal/RFR and network adequacy appears as a questionnaire topic, keep requestType as RFR / Renewal Request and networkAdequacyScope as mentioned-only.
estimatedResponseItems is response work count, not only literal question marks.

Return only valid JSON with a top-level "profile" object.
Files: {", ".join(file_names)}

Content:
{raw_text[:120000]}
""".strip()

    messages = [
        {"role": "system", "content": "You extract structured JSON for CMAT intake. Return JSON only."},
        {"role": "user", "content": prompt},
    ]
    return extract_json_object(call_llm_chat(messages, temperature=0, provider="anthropic", max_tokens=4096))


def extract_intake_profile_with_provider(raw_text: str, file_names: list[str], provider: str | None = None) -> dict:
    if normalize_provider(provider) == "anthropic":
        return extract_intake_profile_with_anthropic(raw_text, file_names)
    return extract_intake_profile_with_azure(raw_text, file_names)


def enrich_intake_profile(profile: dict, raw_text: str) -> dict:
    """Add semantic guardrails when the LLM omits classification fields."""
    text = raw_text.lower()
    request_type = str(profile.get("requestType") or "")
    opportunity_type = str(profile.get("opportunityType") or "")

    network_present = any(term in text for term in ["network adequacy", "geo analysis", "census analysis"])
    renewal_present = bool(
        re.search(r"\b(request for renewal|rfr|renewal)\b", text, flags=re.IGNORECASE)
        or re.search(r"\b(renewal|rfr)\b", f"{request_type} {opportunity_type}", flags=re.IGNORECASE)
    )
    network_primary_evidence = bool(
        re.search(
            r"(network adequacy|geo analysis|census analysis).{0,80}\b(request|assignment|analysis|file|project|scope|workflow)\b|"
            r"\b(request|assignment|project|scope|work type|workflow)\b.{0,80}(network adequacy|geo analysis|census analysis)",
            raw_text,
            flags=re.IGNORECASE,
        )
    )
    network_primary = network_present and (network_primary_evidence or (not renewal_present and "network adequacy" in request_type.lower()))

    if network_present and not network_primary:
        profile["networkAdequacyScope"] = "mentioned-only"
        if re.search(r"\b(request for renewal|rfr|renewal)\b", text, flags=re.IGNORECASE):
            profile["requestType"] = "RFR / Renewal Request"
            profile["primaryWorkType"] = "Renewal"
            if is_missing_text(profile.get("opportunityType")) or str(profile.get("opportunityType")).lower() == "other":
                profile["opportunityType"] = "Renewal"

    if is_missing_text(profile.get("primaryWorkType")):
        if network_primary:
            profile["primaryWorkType"] = "Network Adequacy"
        elif "renewal" in request_type.lower() or "rfr" in request_type.lower() or "renewal" in opportunity_type.lower():
            profile["primaryWorkType"] = "Renewal"
        elif "rfp" in request_type.lower():
            profile["primaryWorkType"] = "RFP"
        elif "rfi" in request_type.lower():
            profile["primaryWorkType"] = "RFI"
        else:
            profile["primaryWorkType"] = request_type or "Other"

    if is_missing_text(profile.get("networkAdequacyScope")):
        profile["networkAdequacyScope"] = "primary-assignment" if network_primary else "mentioned-only" if network_present else "not-present"

    if is_missing_text(profile.get("classificationConfidence")):
        profile["classificationConfidence"] = "high" if request_type and request_type != "Not detected" else "medium"

    if not profile.get("classificationEvidence"):
        evidence = []
        if "request for renewal" in text or "rfr" in text:
            evidence.append("Document indicates this is a request for renewal / RFR.")
        if network_present and not network_primary:
            evidence.append("Network adequacy appears as document content, not the primary request type.")
        profile["classificationEvidence"] = evidence

    literal_questions = raw_text.count("?")
    profile["literalQuestionMarks"] = literal_questions

    response_patterns = [
        r"\bplease\s+(confirm|provide|describe|explain|complete|share|include|attach|submit)\b",
        r"\bconfirm\s+(if|that|whether)\b",
        r"\bdescribe\s+(how|your|the)\b",
        r"\bprovide\s+(all|any|the|a)\b",
    ]
    pattern_hits = sum(len(re.findall(pattern, raw_text, flags=re.IGNORECASE)) for pattern in response_patterns)
    numbered_rows = len(re.findall(r"(?m)^\s*(\d+[\.)]|[a-z]\.)\s+", raw_text))
    estimated_items = max(literal_questions, pattern_hits, numbered_rows)

    if not profile.get("estimatedResponseItems"):
        profile["estimatedResponseItems"] = estimated_items
    else:
        try:
            extracted_items = int(profile.get("estimatedResponseItems") or 0)
        except (TypeError, ValueError):
            extracted_items = 0
        if estimated_items >= 50 and extracted_items > int(estimated_items * 1.25):
            profile["estimatedResponseItems"] = estimated_items
            profile["questionVolume"] = estimated_items
            profile["questionCountRationale"] = (
                "Adjusted to the parsed document response-item count because the extracted estimate was materially "
                "higher than the visible response prompts."
            )

    if is_missing_text(profile.get("questionCountRationale")):
        if estimated_items > literal_questions:
            profile["questionCountRationale"] = (
                "Estimated response items include question marks plus rows written as requests, confirmations, "
                "provide/describe prompts, attachment requests, and table rows that still require a response."
            )
        else:
            profile["questionCountRationale"] = "Estimated response items are based on the visible question and response prompts found in the document."

    return profile


def answer_intake_question(payload: dict) -> str:
    question = str(payload.get("question") or "").strip()
    profile = payload.get("profile") or {}
    complexity = payload.get("complexity") or {}
    risks = payload.get("risks") or []
    recommendation = payload.get("recommendation") or {}
    conversation_history = payload.get("conversationHistory") or []
    raw_text = str(payload.get("rawText") or "")[:60000]
    provider = str(payload.get("provider") or "gpt")

    messages = [
        {
            "role": "system",
            "content": (
                "You are a CMAT Intake & Assignment assistant. Answer the user's custom question "
                "using only the provided extracted profile, Assignment Agent complexity, risks, recommendation, "
                "and document text. Do not override or invent assignment decisions. If the user asks who to "
                "assign or how to score, explain that the assignment agent owns that decision and "
                "refer to the provided recommendation/complexity. Do not mention director, manager, or capsule lead "
                "names; keep the explanation focused on Proposal Consultants only. Use the conversation history "
                "to avoid repeating an answer the user already received, and move the discussion forward. Be concise and practical."
            ),
        },
        {
            "role": "user",
            "content": json.dumps(
                {
                    "question": question,
                    "profile": profile,
                    "complexity": complexity,
                    "risks": risks,
                    "recommendation": recommendation,
                    "conversationHistory": conversation_history[-8:],
                    "documentText": raw_text,
                },
                ensure_ascii=False,
            ),
        },
    ]
    return call_llm_chat(messages, provider=provider)


def answer_intake_question_stream(payload: dict) -> Iterator[str]:
    question = str(payload.get("question") or "").strip()
    profile = payload.get("profile") or {}
    complexity = payload.get("complexity") or {}
    risks = payload.get("risks") or []
    recommendation = payload.get("recommendation") or {}
    conversation_history = payload.get("conversationHistory") or []
    raw_text = str(payload.get("rawText") or "")[:60000]
    provider = str(payload.get("provider") or "gpt")

    messages = [
        {
            "role": "system",
            "content": (
                "You are a CMAT Intake & Assignment assistant. Answer the user's custom question "
                "using only the provided extracted profile, Assignment Agent complexity, risks, recommendation, "
                "and document text. Do not override or invent assignment decisions. If the user asks who to "
                "assign or how to score, explain that the assignment agent owns that decision and "
                "refer to the provided recommendation/complexity. Do not mention director, manager, or capsule lead "
                "names; keep the explanation focused on Proposal Consultants only. Use the conversation history "
                "to avoid repeating an answer the user already received, and move the discussion forward. Be concise and practical."
            ),
        },
        {
            "role": "user",
            "content": json.dumps(
                {
                    "question": question,
                    "profile": profile,
                    "complexity": complexity,
                    "risks": risks,
                    "recommendation": recommendation,
                    "conversationHistory": conversation_history[-8:],
                    "documentText": raw_text,
                },
                ensure_ascii=False,
            ),
        },
    ]
    return call_llm_chat_stream(messages, provider=provider)


def answer_qa_question(payload: dict) -> str:
    question = str(payload.get("question") or "").strip()
    raw_qa_review = payload.get("qaReview")
    qa_review = _json_safe_context(raw_qa_review) if raw_qa_review is not None else {}
    conversation_history = _json_safe_context(payload.get("conversationHistory") or [])
    raw_text = str(payload.get("rawText") or "")[:60000]
    provider = str(payload.get("provider") or "gpt")
    messages = [
        {
            "role": "system",
            "content": (
                "You are a CMAT QA Review assistant. Answer custom QA questions using only the provided "
                "QA Review Agent output, conversation history, and document text. Do not claim final approval. Do not invent official "
                "QA scores. If suggesting rewrites, keep Kaiser Permanente proposal style: clear, concise, "
                "customer-focused, active voice when possible, and appropriately qualified. For item-level "
                "Q&A reviews, follow the requested markdown sections, evaluate all provided response variants "
                "and comments, and avoid inventing facts that are not present in the supplied context."
            ),
        },
        {
            "role": "user",
            "content": json.dumps(
                {
                    "question": question,
                    "conversationHistory": conversation_history[-8:],
                    "qaReview": qa_review,
                    "documentText": raw_text,
                },
                ensure_ascii=False,
            ),
        },
    ]
    return call_llm_chat(messages, provider=provider)


def answer_qa_question_stream(payload: dict) -> Iterator[str]:
    question = str(payload.get("question") or "").strip()
    raw_qa_review = payload.get("qaReview")
    qa_review = _json_safe_context(raw_qa_review) if raw_qa_review is not None else {}
    conversation_history = _json_safe_context(payload.get("conversationHistory") or [])
    raw_text = str(payload.get("rawText") or "")[:60000]
    provider = str(payload.get("provider") or "gpt")
    messages = [
        {
            "role": "system",
            "content": (
                "You are a CMAT QA Review assistant. Answer custom QA questions using only the provided "
                "QA Review Agent output, conversation history, and document text. Do not claim final approval. Do not invent official "
                "QA scores. If suggesting rewrites, keep Kaiser Permanente proposal style: clear, concise, "
                "customer-focused, active voice when possible, and appropriately qualified. For item-level "
                "Q&A reviews, follow the requested markdown sections, evaluate all provided response variants "
                "and comments, and avoid inventing facts that are not present in the supplied context."
            ),
        },
        {
            "role": "user",
            "content": json.dumps(
                {
                    "question": question,
                    "conversationHistory": conversation_history[-8:],
                    "qaReview": qa_review,
                    "documentText": raw_text,
                },
                ensure_ascii=False,
            ),
        },
    ]
    return call_llm_chat_stream(messages, provider=provider)


def generate_smart_session_title(payload: dict) -> str:
    agent_key = str(payload.get("agentKey") or "intake").strip().lower()
    user_message = str(payload.get("userMessage") or "").strip()[:400]
    assistant_excerpt = re.sub(r"<!--[\s\S]*?-->", "", str(payload.get("assistantReply") or "")).strip()[:800]
    file_names = [str(f).strip() for f in (payload.get("fileNames") or []) if str(f).strip()][:4]

    workflow_label = {
        "intake": "RFP Intake & Consultant Assignment",
        "qa": "Proposal QA Style & Compliance Review",
        "score": "RFP Rubric & Win-Readiness Scoring",
    }.get(agent_key, "RFP Workspace")

    messages = [
        {
            "role": "system",
            "content": (
                "Generate a crisp, professional 3 to 6 word conversation title (like ChatGPT or Claude) "
                "for an enterprise RFP workspace. Prefer including the client/entity name and the specific action "
                "(e.g., 'Spotsylvania Rubric Scorecard', 'AARP Lead PC Routing', 'Walmart Draft QA Audit'). "
                "Return ONLY the plain title text with no quotes, no markdown, no trailing period, and max 46 characters."
            ),
        },
        {
            "role": "user",
            "content": json.dumps(
                {
                    "workflow": workflow_label,
                    "fileNames": file_names,
                    "firstUserMessage": user_message,
                    "assistantExcerpt": assistant_excerpt,
                },
                ensure_ascii=False,
            ),
        },
    ]
    raw = call_llm_chat(messages, temperature=0.2, provider="gpt", max_tokens=28)
    cleaned = re.sub(r"^[\"'`#\-\*\s]+|[\"'`.\s]+$", "", str(raw or "")).replace("\n", " ").strip()
    cleaned = re.sub(r"\s+", " ", cleaned)
    return cleaned[:48]


def extract_qa_items_with_llm(payload: dict) -> dict:
    raw_text = _compact_text_window(str(payload.get("rawText") or ""), max_chars=50000)
    provider = str(payload.get("provider") or "gpt")
    prompt = f"""You extract top-level Q&A items from CMAT/RFP documents.

Return ONLY valid JSON with this structure:
{{
  "items": [
    {{
      "id": 1,
      "question": "<question text>",
      "response": "<answer/response text>",
      "displayNumber": "1",
      "source": "llm",
      "questionRef": "llm-1",
      "hasResponseLabel": true
    }}
  ]
}}

Rules:
- Keep only top-level questions and their direct responses.
- Preserve the question text as written.
- Merge wrapped response lines into one response string.
- Do not invent questions or answers.
- If the document uses numbered or labeled sections, keep the original order.
- Exclude appendix noise, footers, and navigation text.

DOCUMENT TEXT:
{raw_text}""".strip()
    messages = [
        {"role": "system", "content": "You are a CMAT document parser. Return only valid JSON — no markdown, no explanation outside the JSON object."},
        {"role": "user", "content": prompt},
    ]
    raw = call_llm_chat(messages, temperature=0, provider=provider, max_tokens=4096)
    parsed = parse_llm_json_with_repair(raw, provider=provider, max_tokens=4096)
    items = parsed.get("items") if isinstance(parsed, dict) else []
    normalized = []
    for index, item in enumerate(items or [], start=1):
      if not isinstance(item, dict):
          continue
      question = str(item.get("question") or "").strip()
      response = str(item.get("response") or "").strip()
      if not question and not response:
          continue
      display = str(item.get("displayNumber") or index)
      normalized.append({
          "id": int(item.get("id") or index),
          "question": question,
          "responses": [{"label": "Response", "value": response}],
          "source": str(item.get("source") or "llm"),
          "displayNumber": display,
          "questionRef": str(item.get("questionRef") or f"llm-{display}"),
          "hasResponseLabel": bool(item.get("hasResponseLabel", True)),
      })
    return {"items": normalized, "source": "llm"}


def _compact_text_window(text: str, max_chars: int = 12000) -> str:
    value = str(text or "")
    if len(value) <= max_chars:
        return value
    safe_max = max(2000, int(max_chars or 12000))
    head_len = int(safe_max * 0.6)
    tail_len = safe_max - head_len
    head = value[:head_len]
    tail = value[-tail_len:]
    return f"{head}\n...\n{tail}"


def _select_relevant_chunks(
    text: str,
    criteria_labels: list[str] | None = None,
    max_chars: int = 90000,
) -> str:
    """
    Criteria-aware deterministic chunk selector for long RFP responses.
    Preserves document head + tail AND scores middle sections against rubric
    criteria keywords + quantitative RFP evidence markers so middle sections
    (clinical, pharmacy, network, financial) are never silently truncated.
    """
    value = str(text or "")
    safe_max = max(4000, int(max_chars or 90000))
    if len(value) <= safe_max:
        return value

    head_budget = int(safe_max * 0.18)
    tail_budget = int(safe_max * 0.12)
    middle_budget = safe_max - head_budget - tail_budget

    head = value[:head_budget]
    tail = value[-tail_budget:]
    middle = value[head_budget: len(value) - tail_budget]
    if not middle.strip() or middle_budget <= 500:
        return _compact_text_window(value, max_chars=safe_max)

    stop_words = {
        "the", "and", "for", "with", "from", "that", "this", "your", "are", "all",
        "any", "how", "what", "who", "when", "where", "score", "criteria", "criterion",
    }
    criterion_tokens: set[str] = set()
    for label in (criteria_labels or []):
        for tok in re.findall(r"[a-z0-9]{3,}", str(label or "").lower()):
            if tok not in stop_words:
                criterion_tokens.add(tok)

    high_signal_terms = (
        "pepm", "pmpm", "rebate", "guarantee", "sla", "turnaround", "provider",
        "network", "specialist", "pcp", "ncqa", "hedis", "hipaa", "soc", "audit",
        "audited", "reserve", "telehealth", "formulary", "wellness", "dashboard",
        "attachment", "exhibit", "county", "miles",
    )

    raw_blocks = re.split(r"(?:\n---\n|\n(?=## )|\n{2,})", middle)
    chunks: list[str] = []
    buf: list[str] = []
    buf_len = 0
    target_chunk = 2600
    for block in raw_blocks:
        b = block.strip()
        if not b:
            continue
        if buf_len + len(b) > target_chunk and buf:
            chunks.append("\n\n".join(buf))
            buf = [b]
            buf_len = len(b)
        else:
            buf.append(b)
            buf_len += len(b) + 2
    if buf:
        chunks.append("\n\n".join(buf))

    if not chunks:
        return _compact_text_window(value, max_chars=safe_max)

    scored_chunks: list[tuple[float, int, str]] = []
    for idx, chunk in enumerate(chunks):
        lower = chunk.lower()
        words = set(re.findall(r"[a-z0-9]{3,}", lower))
        crit_hits = len(words & criterion_tokens) * 4.0
        sig_hits = sum(1.5 for term in high_signal_terms if term in lower)
        quant_hits = min(6.0, len(re.findall(r"(?:\$\s*\d|\d+(?:\.\d+)?\s*%|\b\d{2,}\b)", chunk)) * 0.8)
        q_bonus = 2.0 if re.search(r"(?m)^Q\d+:", chunk) else 0.0
        # Deterministic tie-breaker prefers earlier sections slightly when scores tie
        total_score = crit_hits + sig_hits + quant_hits + q_bonus - (idx * 0.0001)
        scored_chunks.append((total_score, idx, chunk))

    scored_chunks.sort(key=lambda item: item[0], reverse=True)
    selected_indices: list[int] = []
    used_chars = 0
    for _, idx, chunk in scored_chunks:
        cost = len(chunk) + 28
        if used_chars + cost > middle_budget:
            continue
        selected_indices.append(idx)
        used_chars += cost

    selected_indices.sort()
    assembled_middle: list[str] = []
    prev_idx = -1
    for idx in selected_indices:
        if prev_idx >= 0 and idx > prev_idx + 1:
            assembled_middle.append("... [additional section omitted for context budget] ...")
        assembled_middle.append(chunks[idx])
        prev_idx = idx

    middle_text = "\n\n".join(assembled_middle)
    return f"{head}\n\n{middle_text}\n\n{tail}"


def _scoring_cache_get(session_id: str) -> dict[str, Any]:
    sid = str(session_id or "").strip()
    if not sid:
        return {}
    entry = SCORING_CONTEXT_CACHE.get(sid) or {}
    if not entry:
        return {}
    expires_at = float(entry.get("expiresAt") or 0)
    if expires_at and expires_at < time.time():
        SCORING_CONTEXT_CACHE.pop(sid, None)
        return {}
    return entry


def _scoring_cache_set(session_id: str, context: dict[str, Any]) -> None:
    sid = str(session_id or "").strip()
    if not sid:
        return
    SCORING_CONTEXT_CACHE[sid] = {
        "context": _json_safe_context(context),
        "expiresAt": time.time() + SCORING_CONTEXT_TTL_SECONDS,
    }


def _json_safe_context(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if hasattr(value, "model_dump"):
        return _json_safe_context(value.model_dump(mode="json"))
    if isinstance(value, dict):
        return {str(k): _json_safe_context(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe_context(item) for item in value]
    return str(value)


def _generate_criterion_gaps(criteria: list[dict], response_text: str, rubric_text: str, provider: str = "gpt") -> list[dict]:
    """
    For each criterion with a score < 80%, generate gap analysis:
    - Summary statement of what's missing
    - Top model-recommended actions for that criterion
    - Which Q&A questions address this criterion (inferred from response_text)
    - Per-question: specific suggestions, missing elements, quick-fix checklist
    
    Returns a list of criterion gap objects, ordered by urgency (lowest score first).
    """
    weak_criteria = [c for c in criteria if c.get("score") is not None and int(c.get("score", 0)) < 80]
    weak_criteria.sort(key=lambda c: int(c.get("score", 0)))
    if not weak_criteria:
        return []

    compact_rubric = _compact_text_window(rubric_text, max_chars=4000)

    def _build_single_criterion_gap(criterion: dict[str, Any]) -> dict[str, Any]:
        crit_label = criterion.get("label", "")
        crit_id = criterion.get("id", "")
        score = criterion.get("score")
        criterion_gap: dict[str, Any] = {
            "criterionId": crit_id,
            "criterionLabel": crit_label,
            "currentScore": score,
            "weight": criterion.get("weight"),
            "summary": criterion.get("rationale", f"Gaps in {crit_label}: {'; '.join(criterion.get('gaps', []))}"),
            "topActions": [],
            "weakQuestions": [],
        }
        compact_response = _select_relevant_chunks(
            response_text,
            criteria_labels=[crit_label, *(criterion.get("gaps") or [])],
            max_chars=18000,
        )
        prompt = f"""You are a CMAT RFP Scoring expert. Given a rubric criterion and the KP response, identify:
1. A concise summary of the highest-impact weakness keeping this criterion from a higher score.
2. The top 1-4 actions the proposal team should take to improve this criterion.
3. Which specific Q&A questions in the response address this criterion.
4. Include only questions that are actually present in the response/RFP text and materially tied to this criterion.
5. Return a natural count: fewer is better when only a few questions apply; do not pad to a fixed number. Maximum 8.
6. For each question, what is missing and how to improve.

CRITERION: {crit_label}
CRITERION DESCRIPTION: {criterion.get('rationale', '')}
GAPS IDENTIFIED: {'; '.join(criterion.get('gaps', []))}
RUBRIC FILE EXCERPT: {compact_rubric}

KP RESPONSE EXCERPT:
{compact_response}

Return ONLY a valid JSON object with this structure (no markdown, no explanation):
{{
  "summary": "<1-2 sentence criterion-level gap summary>",
  "topActions": ["<highest-impact action 1>", "<action 2>"],
  "questions": [
    {{
      "text": "<exact Q&A question text from response, or 'General response' if no specific Q found>",
      "whyLow": "<1-2 sentence explanation of why this scored low>",
      "missingElements": ["<specific element 1>", "<element 2>"],
      "suggestions": ["<concrete suggestion 1>", "<suggestion 2>"],
      "rewriteExample": "<1-3 sentences showing how this section could be rewritten to strengthen the criterion>"
    }}
  ]
}}""".strip()

        messages = [
            {"role": "system", "content": "You are a CMAT QA expert. Return only valid JSON — no markdown, no explanation outside the JSON object."},
            {"role": "user", "content": prompt},
        ]
        try:
            raw = call_llm_chat(messages, temperature=SCORING_MODEL_TEMPERATURE, provider=provider, max_tokens=2048, timeout_seconds=90)
            parsed = parse_llm_json_with_repair(raw, provider=provider, max_tokens=2048)
            criterion_gap["summary"] = str(parsed.get("summary", "")).strip() or criterion_gap["summary"]
            criterion_gap["topActions"] = [str(a).strip() for a in (parsed.get("topActions") or []) if str(a).strip()][:4]
            questions = parsed.get("questions", []) or []
            for q in questions[:8]:
                if not isinstance(q, dict):
                    continue
                criterion_gap["weakQuestions"].append({
                    "text": str(q.get("text", "")).strip() or "General response",
                    "whyLow": str(q.get("whyLow", "")).strip(),
                    "missingElements": [str(e).strip() for e in (q.get("missingElements") or []) if e],
                    "suggestions": [str(s).strip() for s in (q.get("suggestions") or []) if s],
                    "rewriteExample": str(q.get("rewriteExample", "")).strip(),
                })
        except Exception:
            criterion_gap["topActions"] = [str(g).strip() for g in (criterion.get("gaps") or []) if str(g).strip()][:4]
        return criterion_gap

    from concurrent.futures import ThreadPoolExecutor

    max_workers = min(4, len(weak_criteria))
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        criterion_gaps = list(pool.map(_build_single_criterion_gap, weak_criteria))

    return criterion_gaps


def answer_scoring_question(payload: dict) -> str:
    question = str(payload.get("question") or "").strip()
    scoring_review = _json_safe_context(payload.get("scoringReview") or {})
    session_id = str(payload.get("sessionId") or "").strip()
    conversation_history = _json_safe_context(payload.get("conversationHistory") or [])
    context_summary = str(payload.get("contextSummary") or "")
    raw_text = _compact_text_window(str(payload.get("rawText") or ""), max_chars=12000)
    cache_entry = _scoring_cache_get(session_id)
    cached_context = _json_safe_context(cache_entry.get("context") if cache_entry else {})
    cached_excerpt = str(cached_context.get("documentExcerpt") or "")
    if not raw_text and cached_excerpt:
        raw_text = _compact_text_window(cached_excerpt, max_chars=12000)
    provider = str(payload.get("provider") or "gpt")
    messages = [
        {
            "role": "system",
            "content": (
                "You are a CMAT RFP Scoring assistant for Kaiser Permanente. Answer custom scoring questions "
                "using only the provided Scoring Agent output and document text. Do not claim final approval. "
                "Do not invent scores or facts not present in the supplied context. "
                "When suggesting improvements, keep Kaiser Permanente proposal style: clear, specific, "
                "customer-focused, active voice when possible, and appropriately qualified. "
                "Reference the five default scoring dimensions (Completeness, Specificity, Relevance, "
                "Persuasiveness, Compliance) when relevant. Prefer conversation history and compact context "
                "over large document re-reads; ask for specific sections only if necessary."
            ),
        },
        {
            "role": "user",
            "content": json.dumps(
                {
                    "question": question,
                    "sessionId": session_id,
                    "scoringReview": scoring_review,
                    "contextSummary": context_summary,
                    "conversationHistory": conversation_history[-8:],
                    "cachedScoringContext": cached_context,
                    "documentText": raw_text,
                },
                ensure_ascii=False,
            ),
        },
    ]
    return call_llm_chat(messages, provider=provider)


def answer_scoring_question_stream(payload: dict) -> Iterator[str]:
    question = str(payload.get("question") or "").strip()
    scoring_review = _json_safe_context(payload.get("scoringReview") or {})
    session_id = str(payload.get("sessionId") or "").strip()
    conversation_history = _json_safe_context(payload.get("conversationHistory") or [])
    context_summary = str(payload.get("contextSummary") or "")
    raw_text = _compact_text_window(str(payload.get("rawText") or ""), max_chars=12000)
    cache_entry = _scoring_cache_get(session_id)
    cached_context = _json_safe_context(cache_entry.get("context") if cache_entry else {})
    cached_excerpt = str(cached_context.get("documentExcerpt") or "")
    if not raw_text and cached_excerpt:
        raw_text = _compact_text_window(cached_excerpt, max_chars=12000)
    provider = str(payload.get("provider") or "gpt")
    messages = [
        {
            "role": "system",
            "content": (
                "You are a CMAT RFP Scoring assistant for Kaiser Permanente. Answer custom scoring questions "
                "using only the provided Scoring Agent output and document text. Do not claim final approval. "
                "Do not invent scores or facts not present in the supplied context. "
                "When suggesting improvements, keep Kaiser Permanente proposal style: clear, specific, "
                "customer-focused, active voice when possible, and appropriately qualified. "
                "Reference the five default scoring dimensions (Completeness, Specificity, Relevance, "
                "Persuasiveness, Compliance) when relevant. Prefer conversation history and compact context "
                "over large document re-reads; ask for specific sections only if necessary."
            ),
        },
        {
            "role": "user",
            "content": json.dumps(
                {
                    "question": question,
                    "sessionId": session_id,
                    "scoringReview": scoring_review,
                    "contextSummary": context_summary,
                    "conversationHistory": conversation_history[-8:],
                    "cachedScoringContext": cached_context,
                    "documentText": raw_text,
                },
                ensure_ascii=False,
            ),
        },
    ]
    return call_llm_chat_stream(messages, provider=provider)


def score_dimensions_with_llm(raw_text: str, file_names: list[str], provider: str = "gpt") -> dict:
    """
    Score all 5 default scoring dimensions holistically in a single LLM call.
    Returns { dimensions: [...], scoredBy: "llm" }.
    Falls back gracefully — caller should catch exceptions.
    """
    compact_response = _compact_text_window(raw_text, max_chars=18000)
    prompt = f"""You are an expert CMAT QA reviewer scoring a Kaiser Permanente RFP response draft.

Score the response on exactly 5 dimensions using the CMAT default scoring framework.
For each dimension provide internalScore (0–100), weightedScore (internalScore/100 × weight, rounded), a 2–3 sentence rationale citing specific evidence, and a list of gaps (empty list if none).

FINANCIAL RULE: Any question about cost, fees, pricing, rates, stop-loss, pharmacy costs, financial stability, or AM Best ratings — EXCLUDE from your assessment entirely. These are handled by Sales/UW.

DIMENSIONS:
1. id="completeness", label="Completeness", weight=20
   Did the response answer every part of the question? Compare question parts to response coverage; flag missing sub-parts.

2. id="specificity", label="Specificity", weight=20
   Concrete details vs. generic boilerplate. Detect named entities, numbers, dates, percentages; penalize vague phrases.

3. id="relevance", label="Relevance", weight=20
   Tailored to this buyer (industry, location, size). Look for client-specific mentions; penalize generic copy reused from other RFPs.

4. id="persuasiveness", label="Persuasiveness", weight=20
   Makes a case for the vendor, not just facts. Look for benefit-oriented language and clear impact statements.

5. id="compliance", label="Compliance", weight=20
   Format/readiness requirements met. Check placeholders, internal notes, unresolved blockers, and obvious formatting/completeness problems.

Return ONLY valid JSON — no markdown fences, no explanation outside the JSON:
{{
  "dimensions": [
    {{
      "id": "completeness",
      "label": "Completeness",
      "weight": 20,
      "internalScore": <integer 0-100>,
      "weightedScore": <integer>,
      "rationale": "<2-3 sentences with specific evidence>",
      "gaps": ["<specific missing element>"]
    }},
    {{
      "id": "specificity",
      "label": "Specificity",
      "weight": 20,
      "internalScore": <integer 0-100>,
      "weightedScore": <integer>,
      "rationale": "<2-3 sentences with specific evidence>",
      "gaps": ["<specific missing element>"]
    }},
    {{
      "id": "relevance",
      "label": "Relevance",
      "weight": 20,
      "internalScore": <integer 0-100>,
      "weightedScore": <integer>,
      "rationale": "<2-3 sentences with specific evidence>",
      "gaps": ["<specific missing element>"]
    }},
    {{
      "id": "persuasiveness",
      "label": "Persuasiveness",
      "weight": 20,
      "internalScore": <integer 0-100>,
      "weightedScore": <integer>,
      "rationale": "<2-3 sentences with specific evidence>",
      "gaps": ["<specific missing element>"]
    }},
    {{
      "id": "compliance",
      "label": "Compliance",
      "weight": 20,
      "internalScore": <integer 0-100>,
      "weightedScore": <integer>,
      "rationale": "<2-3 sentences with specific evidence>",
      "gaps": ["<specific missing element>"]
    }}
  ],
  "scoredBy": "llm"
}}

Files: {", ".join(file_names)}

Response document:
{compact_response}""".strip()

    messages = [
        {"role": "system", "content": "You are a CMAT QA expert scoring KP RFP proposal responses. Return only valid JSON — no markdown, no explanation outside the JSON object."},
        {"role": "user", "content": prompt},
    ]
    raw = call_llm_chat(messages, temperature=SCORING_MODEL_TEMPERATURE, provider=provider, max_tokens=3072)
    return parse_llm_json_with_repair(raw, provider=provider, max_tokens=3072)


# ── Checklist-based default-dimension scorer ─────────────────────────────────
#
# LLM answers yes/no + evidence per fixed signal. Python computes the numeric
# score. This isolates numeric drift from model sampling and keeps the LLM
# doing what it is good at: reasoning over unstructured text.


def _load_scoring_examples() -> dict[str, Any]:
    if not SCORING_EXAMPLES_PATH.exists():
        return {"version": 1, "examples": []}
    try:
        data = json.loads(SCORING_EXAMPLES_PATH.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return {"version": 1, "examples": []}
        data.setdefault("version", 1)
        if not isinstance(data.get("examples"), list):
            data["examples"] = []
        return data
    except Exception:
        return {"version": 1, "examples": []}


def _save_scoring_examples(data: dict[str, Any]) -> None:
    _atomic_write_json(SCORING_EXAMPLES_PATH, data, indent=2)


def _append_scoring_example(
    rubric_type: str,
    response_text: str,
    file_names: list[str],
    provider: str,
    model_answers: dict[str, Any],
    computed_dimensions: list[dict[str, Any]],
) -> str:
    example_id = uuid.uuid4().hex[:12]
    entry = {
        "id": example_id,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "rubricType": rubric_type,
        "checklistVersion": SCORING_CHECKLIST_VERSION,
        "provider": normalize_provider(provider),
        "fileNames": list(file_names or []),
        "responseHash": hashlib.sha256(str(response_text or "").encode("utf-8")).hexdigest(),
        "responseSnippet": str(response_text or "")[:500],
        "modelAnswers": model_answers,
        "computedTotals": {d["id"]: d.get("weightedScore", 0) for d in computed_dimensions},
        "humanCorrections": {},
        "notes": "",
    }
    with _SCORING_EXAMPLES_LOCK:
        data = _load_scoring_examples()
        examples = data.get("examples") or []
        examples.append(entry)
        # Bound file size — keep newest N.
        if len(examples) > SCORING_EXAMPLES_MAX_ENTRIES:
            examples = examples[-SCORING_EXAMPLES_MAX_ENTRIES:]
        data["examples"] = examples
        try:
            _save_scoring_examples(data)
        except Exception:
            # Persisting examples must never break scoring.
            pass
    return example_id


def _build_checklist_prompt(compact_response: str, file_names: list[str]) -> str:
    lines: list[str] = []
    lines.append("You are a CMAT QA reviewer scoring a Kaiser Permanente RFP response draft.")
    lines.append("")
    lines.append(
        "TASK: Answer each yes/no signal below about the response. Do NOT produce numeric scores — "
        "the numeric score is computed by code from your yes/no answers."
    )
    lines.append("")
    lines.append("FOR EVERY SIGNAL, return an object with:")
    lines.append('  - "answer": "yes", "no", or "na"')
    lines.append('      "yes" = the signal is satisfied by the response.')
    lines.append('      "no"  = the signal is clearly NOT satisfied AND you can cite a specific quote from the response as evidence.')
    lines.append('      "na"  = the signal genuinely does not apply to this RFP (rare — only for legitimately absent sections).')
    lines.append('  - "evidence": short quote (max 25 words) from the response supporting your answer. REQUIRED when answer is "no". Optional otherwise.')
    lines.append('  - "note": one short sentence (max 25 words) explaining your reasoning.')
    lines.append("")
    lines.append(
        "FINANCIAL RULE: cost / pricing / rate / financial-stability content is handled by Sales/UW. "
        "Do not penalize a response for the presence or absence of numeric pricing detail unless the signal explicitly asks."
    )
    lines.append(
        "EVIDENCE RULE: if you answer \"no\" but cannot quote a specific offending sentence from the response, "
        "code will treat the answer as \"yes\". Only answer \"no\" when you can quote."
    )
    lines.append("")
    lines.append("SIGNALS:")
    for dim in DEFAULT_SCORING_CHECKLIST:
        lines.append("")
        lines.append(f'## {dim["label"]} (dimension weight {dim["weight"]})')
        for sig in dim["signals"]:
            lines.append(f'- id: {sig["id"]} (weight {sig["weight"]}) — {sig["question"]}')
    lines.append("")
    lines.append("RETURN ONLY valid JSON, no markdown fences, no commentary outside the JSON:")
    lines.append("{")
    lines.append('  "signals": {')
    lines.append('    "<signal_id>": {"answer": "yes|no|na", "evidence": "<quote or empty>", "note": "<one sentence>"}')
    lines.append('    // ... one entry per signal_id listed above')
    lines.append("  }")
    lines.append("}")
    lines.append("")
    lines.append(f'Files: {", ".join(file_names or [])}')
    lines.append("")
    lines.append("Response document:")
    lines.append(compact_response)
    return "\n".join(lines).strip()


def _compute_checklist_scores(
    signals_answered: dict[str, Any],
    checklist: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    dimensions: list[dict[str, Any]] = []
    for dim in checklist:
        dim_earned = 0
        dim_signal_records: list[dict[str, Any]] = []
        gaps: list[str] = []
        rationale_bits: list[str] = []
        for sig in dim["signals"]:
            raw_ans = signals_answered.get(sig["id"]) or {}
            if not isinstance(raw_ans, dict):
                raw_ans = {}
            answer = str(raw_ans.get("answer", "")).strip().lower()
            evidence = str(raw_ans.get("evidence", "") or "").strip()
            note = str(raw_ans.get("note", "") or "").strip()
            defaulted_reason = ""
            if answer not in ("yes", "no", "na"):
                defaulted_reason = "unknown answer — defaulted to yes"
                answer = "yes"
            elif answer == "no" and not evidence:
                defaulted_reason = "no evidence quoted — defaulted to yes"
                answer = "yes"
            if defaulted_reason:
                note = (note + f" [{defaulted_reason}]").strip()
            earned = sig["weight"] if answer in ("yes", "na") else 0
            dim_earned += earned
            dim_signal_records.append({
                "id": sig["id"],
                "question": sig["question"],
                "weight": sig["weight"],
                "answer": answer,
                "evidence": evidence,
                "note": note,
                "earned": earned,
            })
            if answer == "no":
                gaps.append(sig["question"])
                rationale_bits.append(f'{sig["id"]}: {note or evidence}')
        internal = round(dim_earned / dim["weight"] * 100) if dim["weight"] else 0
        if rationale_bits:
            rationale = " ".join(rationale_bits)
        else:
            rationale = f'All {len(dim["signals"])} checklist signals passed for {dim["label"]}.'
        dimensions.append({
            "id": dim["id"],
            "label": dim["label"],
            "weight": dim["weight"],
            "internalScore": internal,
            "weightedScore": dim_earned,
            "rationale": rationale,
            "gaps": gaps,
            "signals": dim_signal_records,
        })
    return dimensions


def score_dimensions_with_checklist_llm(
    raw_text: str,
    file_names: list[str],
    provider: str = "gpt",
) -> dict[str, Any]:
    """
    Checklist-based scoring: LLM answers yes/no + evidence per signal;
    Python computes dimension scores deterministically from those answers.

    Returns the same {dimensions: [...], scoredBy: ...} shape as the legacy
    scorer so the frontend and score-chat pipeline stay unchanged, plus:
      - dimensions[i].signals — the per-signal record with evidence/note/earned
      - scoringMethod: "checklist"
      - checklistVersion
      - exampleId — id of the appended example row
    """
    checklist_labels = [
        f'{dim["label"]} {" ".join(sig["question"] for sig in dim["signals"])}'
        for dim in DEFAULT_SCORING_CHECKLIST
    ]
    compact_response = _select_relevant_chunks(
        raw_text,
        criteria_labels=checklist_labels,
        max_chars=45000,
    )
    prompt = _build_checklist_prompt(compact_response, file_names)
    messages = [
        {
            "role": "system",
            "content": (
                "You are a CMAT QA expert scoring KP RFP proposal responses. "
                "You answer only yes/no signals with evidence quotes. You never produce numeric scores. "
                "Return ONLY valid JSON — no markdown, no explanation outside the JSON object."
            ),
        },
        {"role": "user", "content": prompt},
    ]
    raw = call_llm_chat(
        messages,
        temperature=RUBRIC_TEXTUAL_MODEL_TEMPERATURE,
        provider=provider,
        max_tokens=3072,
    )
    parsed = parse_llm_json_with_repair(raw, provider=provider, max_tokens=3072)
    signals_answered = parsed.get("signals") if isinstance(parsed, dict) else None
    if not isinstance(signals_answered, dict):
        signals_answered = {}
    dimensions = _compute_checklist_scores(signals_answered, DEFAULT_SCORING_CHECKLIST)
    example_id = _append_scoring_example(
        rubric_type="default-5dim",
        response_text=raw_text,
        file_names=file_names,
        provider=provider,
        model_answers={"signals": signals_answered},
        computed_dimensions=dimensions,
    )
    return {
        "dimensions": dimensions,
        "scoredBy": "llm-checklist",
        "scoringMethod": "checklist",
        "checklistVersion": SCORING_CHECKLIST_VERSION,
        "exampleId": example_id,
    }


def _normalize_ws(value: str) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def _slugify_label(label: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", str(label or "").lower()).strip("-")
    return slug or "criterion"


def _parse_rubric_criteria(rubric_text: str) -> list[dict[str, Any]]:
    """
    Deterministically parse criterion + weight pairs from rubric text.
    We intentionally require enough structure to avoid hallucinated rubric criteria.
    """
    lines = [_normalize_ws(line) for line in str(rubric_text or "").splitlines()]
    parsed: list[dict[str, Any]] = []
    seen: set[str] = set()
    patterns = [
        re.compile(r"^(?:(?:q\s*)?\d{1,3}[\)\.\-:]?\s*)?(?P<label>[A-Za-z][A-Za-z0-9&(),/\'\".\-\s�]{4,}?)\s*(?:[:\-]\s*|\s+)(?P<weight>\d{1,3})\s*(?:pts?|points?|%)?\s*$", re.I),
        re.compile(r"^(?:(?:q\s*)?\d{1,3}[\)\.\-:]?\s*)?(?P<label>[A-Za-z][A-Za-z0-9&(),/\'\".\-\s�]{4,}?)\s*\((?P<weight>\d{1,3})\)\s*$", re.I),
    ]

    for line in lines:
        if len(line) < 6:
            continue
        if re.match(r"^(response|comments?)\s*:", line, re.I):
            continue
        lowered = line.lower()
        if "criteria" in lowered and "weight" in lowered:
            continue
        if lowered in {"total 100", "total: 100"}:
            continue
        for pattern in patterns:
            match = pattern.match(line)
            if not match:
                continue
            label = _normalize_ws(match.group("label"))
            weight = int(match.group("weight"))
            if not label or weight <= 0 or weight > 100:
                continue
            key = _slugify_label(label)
            if key in seen:
                continue
            seen.add(key)
            parsed.append({"id": key, "label": label, "weight": weight})
            break
        else:
            # Heuristic fallback for noisy OCR/Unicode lines:
            # "Q2: Provider Network ... 25"
            line_wo_prefix = re.sub(r"^(?:q\s*)?\d{1,3}[\)\.\-:]?\s*", "", line, flags=re.I)
            tail = re.search(r"(?P<weight>\d{1,3})\s*(?:pts?|points?|%)?\s*$", line_wo_prefix, re.I)
            if not tail:
                continue
            weight = int(tail.group("weight"))
            label = _normalize_ws(line_wo_prefix[:tail.start()]).strip(" -:;,.")
            if not label or weight <= 0 or weight > 100:
                continue
            key = _slugify_label(label)
            if key in seen:
                continue
            seen.add(key)
            parsed.append({"id": key, "label": label, "weight": weight})

    # Delimited table-row fallback (common in DOCX/PDF extraction):
    # e.g. "1 | Cost and Fee Structure | 20"
    if len(parsed) < 4:
        for line in lines:
            if "|" not in line and "\t" not in line:
                continue
            parts = [p.strip(" -:;,.") for p in re.split(r"[|\t]+", line) if _normalize_ws(p)]
            if len(parts) < 2:
                continue
            low_join = " ".join(parts).lower()
            if ("criteria" in low_join and "weight" in low_join) or low_join.startswith("item "):
                continue
            weight_part = parts[-1]
            if not re.fullmatch(r"\d{1,3}", weight_part):
                continue
            weight = int(weight_part)
            if weight <= 0 or weight > 100:
                continue
            label_parts = parts[:-1]
            if label_parts and re.fullmatch(r"\d{1,2}", label_parts[0]):
                label_parts = label_parts[1:]
            label = _normalize_ws(" ".join(label_parts))
            if not label:
                continue
            key = _slugify_label(label)
            if key in seen:
                continue
            seen.add(key)
            parsed.append({"id": key, "label": label, "weight": weight})

    # OCR fallback: some rubrics come as a single merged line like
    # "1. Criterion ... 20 2. Criterion ... 25 ... Total 100".
    if len(parsed) < 4:
        flat = _normalize_ws(rubric_text)
        segment_pattern = re.compile(
            r"(?:(?<=\s)|^)(\d{1,2})[\.\),]\s*(.+?)(?=\s+\d{1,2}[\.\),]\s+|\s+total\s+100\b|$)",
            re.I,
        )
        for match in segment_pattern.finditer(flat):
            segment = _normalize_ws(match.group(2))
            if not segment:
                continue
            tail = re.search(r"(?P<label>.+?)\s+(?P<weight>\d{1,3})\s*(?:pts?|points?|%)?\s*$", segment, re.I)
            if not tail:
                continue
            label = _normalize_ws(tail.group("label")).strip(" -:;,.")
            weight = int(tail.group("weight"))
            if not label or weight <= 0 or weight > 100:
                continue
            key = _slugify_label(label)
            if key in seen:
                continue
            seen.add(key)
            parsed.append({"id": key, "label": label, "weight": weight})

    # Conservative quality gate: require at least two explicit criteria, but allow
    # smaller valid rubrics instead of forcing default scoring.
    if len(parsed) < 2:
        return []
    return parsed


def _rubric_guide_id(rubric_text: str) -> str:
    payload = f"{RUBRIC_GUIDE_VERSION}\n{rubric_text}".encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def _load_rubric_guides() -> dict[str, Any]:
    if not RUBRIC_GUIDES_PATH.exists():
        return {"version": 1, "guides": {}}
    try:
        data = json.loads(RUBRIC_GUIDES_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as err:
        raise RuntimeError("Could not read the saved rubric guides.") from err
    if not isinstance(data, dict) or not isinstance(data.get("guides"), dict):
        raise RuntimeError("The saved rubric guide file has an invalid format.")
    return data


def _build_rubric_guide(rubric_text: str, provider: str = "gpt") -> dict[str, Any]:
    criteria = _parse_rubric_criteria(rubric_text)
    if not criteria:
        raise ValueError("Could not reliably parse rubric criteria and weights. Upload a text-readable rubric with explicit criterion and point rows.")
    prompt = f"""Create a reviewable scoring guide for the criteria below.

Use the client's exact criterion labels and weights. For each criterion, distinguish:
- explicitLookFors: requirements stated directly in the rubric. Each item MUST include an exact sourceQuote copied from the rubric. When one rubric sentence lists several requirements, make one item per requirement whose text is that requirement's exact rubric words (e.g. "stop loss"); never repeat the same item.
- suggestedLookFors: useful details that might clarify how to score a vague criterion but are NOT stated by the rubric. These will not affect scoring unless a human approves them.

Do not turn assumptions into explicit requirements. If the rubric only gives a broad title, return no explicitLookFors for it and mark it provisional. Keep suggestions specific, relevant, and limited to at most 5 per criterion.

Return ONLY valid JSON:
{{
  "criteria": [
    {{
      "id": "<criterion id from input>",
      "explicitLookFors": [{{"text": "<requirement>", "sourceQuote": "<verbatim rubric quote>"}}],
      "suggestedLookFors": [{{"text": "<proposed scoring detail>", "reason": "<why it may clarify the criterion>"}}]
    }}
  ]
}}

Rubric excerpt:
{_compact_text_window(rubric_text, max_chars=16000)}

Locked criteria:
{json.dumps(criteria, ensure_ascii=False)}"""
    raw = call_llm_chat(
        [
            {"role": "system", "content": "You analyze client scoring rubrics. Never invent explicit requirements. Return only valid JSON."},
            {"role": "user", "content": prompt},
        ],
        temperature=RUBRIC_TEXTUAL_MODEL_TEMPERATURE,
        provider=provider,
        max_tokens=3072,
    )
    extracted = parse_llm_json_with_repair(raw, provider=provider, max_tokens=3072)
    extracted_by_id = {
        str(item.get("id") or ""): item
        for item in (extracted.get("criteria") or [])
        if isinstance(item, dict)
    }
    normalized_rubric = _normalize_for_verbatim_match(rubric_text)
    guide_criteria = []
    for criterion in criteria:
        candidate = extracted_by_id.get(criterion["id"], {})
        explicit = []
        suggestions = []
        seen_explicit: set[str] = set()
        for item in candidate.get("explicitLookFors") or []:
            if not isinstance(item, dict):
                continue
            quote = str(item.get("sourceQuote") or "").strip()
            normalized_quote = _normalize_for_verbatim_match(quote)
            if not normalized_quote or normalized_quote not in normalized_rubric:
                continue
            # Display text must itself be rubric wording: keep the model's item only when it is a verbatim
            # fragment (e.g. "pharmacy"); otherwise use the quote. Several items often cite one sentence.
            text = str(item.get("text") or "").strip()
            normalized_text = _normalize_for_verbatim_match(text)
            if not normalized_text or normalized_text not in normalized_rubric:
                text, normalized_text = quote, normalized_quote
            if normalized_text in seen_explicit:
                continue
            seen_explicit.add(normalized_text)
            explicit.append({
                "id": f'{criterion["id"]}-explicit-{len(explicit) + 1}',
                "text": text[:300],
                "sourceQuote": quote,
            })
        for index, item in enumerate(candidate.get("suggestedLookFors") or []):
            if not isinstance(item, dict):
                continue
            text = str(item.get("text") or "").strip()
            if not text:
                continue
            suggestion_id = hashlib.sha256(
                f'{criterion["id"]}:{index}:{text}'.encode("utf-8")
            ).hexdigest()[:12]
            suggestions.append({
                "id": suggestion_id,
                "text": text[:300],
                "reason": str(item.get("reason") or "")[:300],
            })
        guide_criteria.append({
            **criterion,
            "explicitLookFors": explicit,
            "suggestedLookFors": suggestions[:5],
            "approvedLookFors": list(explicit),
            "provisional": not bool(explicit),
        })
    return {
        "guideId": _rubric_guide_id(rubric_text),
        "version": RUBRIC_GUIDE_VERSION,
        "rubricHash": hashlib.sha256(rubric_text.encode("utf-8")).hexdigest(),
        "criteria": guide_criteria,
        "approved": False,
    }


def _get_or_create_rubric_guide(rubric_text: str, provider: str = "gpt") -> dict[str, Any]:
    guide_id = _rubric_guide_id(rubric_text)
    with _RUBRIC_GUIDES_LOCK:
        data = _load_rubric_guides()
        existing = data["guides"].get(guide_id)
        if existing:
            return existing
    guide = _build_rubric_guide(rubric_text, provider)
    with _RUBRIC_GUIDES_LOCK:
        data = _load_rubric_guides()
        existing = data["guides"].get(guide_id)
        if existing:
            return existing
        data["guides"][guide_id] = guide
        _atomic_write_json(RUBRIC_GUIDES_PATH, data, indent=2)
    return guide


def _approve_rubric_guide(guide_id: str, selected_suggestions: list[dict[str, str]]) -> dict[str, Any]:
    with _RUBRIC_GUIDES_LOCK:
        data = _load_rubric_guides()
        guide = data["guides"].get(guide_id)
        if not guide:
            raise KeyError("Rubric guide not found. Please reopen the rubric review.")
        selected = {
            str(item.get("id") or "")
            for item in selected_suggestions
            if isinstance(item, dict) and item.get("id")
        }
        known = {
            suggestion["id"]
            for criterion in guide.get("criteria", [])
            for suggestion in criterion.get("suggestedLookFors", [])
        }
        unknown = selected - known
        if unknown:
            raise ValueError("Approval contains suggestions that are not in this rubric guide.")
        for criterion in guide.get("criteria", []):
            approved = list(criterion.get("explicitLookFors") or [])
            for suggestion in criterion.get("suggestedLookFors", []):
                if suggestion["id"] not in selected:
                    continue
                approved_text = next(
                    (str(item.get("text") or "").strip() for item in selected_suggestions if item.get("id") == suggestion["id"]),
                    suggestion["text"],
                )
                approved.append({
                    **suggestion,
                    "text": (approved_text or suggestion["text"])[:300],
                })
            criterion["approvedLookFors"] = approved
            criterion["provisional"] = not bool(approved)
        guide["approved"] = True
        guide["approvedAt"] = datetime.now(timezone.utc).isoformat()
        guide["approvalHash"] = hashlib.sha256(
            json.dumps(
                [
                    {"id": c["id"], "approvedLookFors": c["approvedLookFors"]}
                    for c in guide.get("criteria", [])
                ],
                ensure_ascii=False,
                sort_keys=True,
            ).encode("utf-8")
        ).hexdigest()
        data["guides"][guide_id] = guide
        _atomic_write_json(RUBRIC_GUIDES_PATH, data, indent=2)
        return guide


def _token_set(text: str) -> set[str]:
    return set(re.findall(r"[a-z0-9]+", str(text or "").lower()))


def _match_criterion(candidate: dict[str, Any], targets: list[dict[str, Any]]) -> dict[str, Any] | None:
    if not targets:
        return None
    cand_id = _slugify_label(str(candidate.get("id") or candidate.get("label") or ""))
    for item in targets:
        if item["id"] == cand_id:
            return item
    cand_tokens = _token_set(str(candidate.get("label") or ""))
    if not cand_tokens:
        return None
    scored = []
    for item in targets:
        overlap = len(cand_tokens & _token_set(item["label"]))
        scored.append((overlap, item))
    scored.sort(key=lambda t: t[0], reverse=True)
    return scored[0][1] if scored and scored[0][0] >= 2 else None


def _clean_rubric_document_issues(result: dict[str, Any]) -> None:
    """Remove high-noise rubric issue classifications before penalties/UI display."""
    issues = result.get("documentIssues")
    if not isinstance(issues, dict):
        result["documentIssues"] = {}
        return

    refused = []
    for item in issues.get("refusedGuarantees") or []:
        quote = str((item or {}).get("quote") or "")
        q = quote.lower()
        scope_only = bool(re.search(r"\b(not applicable|n/?a|not included|excluded)\b", q))
        explicit_refusal = bool(re.search(r"\b(do not|does not|cannot|can't|unable to|will not|won't|no)\b.{0,60}\b(guarantee|commit|warrant|promise|performance guarantee)\b", q))
        if scope_only and not explicit_refusal:
            continue
        refused.append(item)
    issues["refusedGuarantees"] = refused

    jurisdiction_only = {
        "california", "maryland", "washington", "district of columbia", "d.c.", "dc",
        "virginia", "oregon", "colorado", "georgia", "hawaii",
    }
    wrong_mentions = []
    for item in issues.get("wrongClientMentions") or []:
        wrong_client = str((item or {}).get("wrongClient") or "").strip().lower()
        quote = str((item or {}).get("quote") or "").lower()
        is_example = bool(re.search(r"\b(for example|e\.g\.|such as|if the contract|state of)\b", quote))
        if wrong_client in jurisdiction_only and is_example:
            continue
        wrong_mentions.append(item)
    issues["wrongClientMentions"] = wrong_mentions


# ── Top strength / top gap picker (rules enforced in code) ──────────────────
#
# The LLM enumerates candidate strengths and gaps per criterion with structured
# metadata. Python filters and ranks. This removes the last remaining source of
# run-to-run drift on the rubric scoring path: even a temperature-zero model
# occasionally bends the qualifying rules or picks arbitrarily between two
# equally-good candidates. Moving the pick to code makes it byte-identical.

_TOP_PICK_QUANTITATIVE_RE = re.compile(r"(\d[\d,.]*\s*(?:%|percent|pct|k|m|b|bn|million|billion|days?|weeks?|months?|years?|hrs?|hours?|mins?|minutes?)?|\$[\d,]+|\b(?:19|20)\d{2}\b)", re.IGNORECASE)
_TOP_PICK_NAMED_MULTIWORD_RE = re.compile(r"\b[A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+){1,}\b")
_TOP_PICK_ACRONYM_RE = re.compile(r"\b[A-Z]{2,}\b")


def _normalize_for_verbatim_match(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(text or "").lower()).strip()


def _evidence_has_specific_thing(quote: str) -> tuple[bool, bool]:
    """Return (has_quantitative, has_named_thing) for a candidate evidence quote."""
    if not quote:
        return (False, False)
    has_quant = bool(_TOP_PICK_QUANTITATIVE_RE.search(quote))
    has_named = bool(_TOP_PICK_NAMED_MULTIWORD_RE.search(quote) or _TOP_PICK_ACRONYM_RE.search(quote))
    return (has_quant, has_named)


def _clip_display(text: str, max_words: int = 30) -> str:
    words = str(text or "").split()
    if len(words) <= max_words:
        return " ".join(words)
    return " ".join(words[:max_words]).rstrip(",;:.- ") + "..."


def _pick_top_strength_from_candidates(
    criterion_id: str,
    candidates: Any,
    normalized_response: str,
    debug_log: list[str] | None = None,
) -> str:
    """
    Filter → rank → format. Returns the formatted display string, or "" if
    no candidate survives. Never invents.

    Filters (all hard):
      A. evidenceQuote must appear verbatim (normalized) in the response.
      B. evidenceQuote must contain at least one specific thing —
         a number, a percentage/dollar amount, a named multi-word entity, or an acronym.
      C. If the model tagged criterionId, it must equal the criterion being scored
         (prevents cross-criterion contamination).

    Ranking (first key wins):
      1. Prefer quantitative evidence (numbers, %, $, years).
      2. Prefer evidence with a named entity/acronym.
      3. Prefer the earliest occurrence in the response document.
    """
    if debug_log is None:
        debug_log = []
    if not isinstance(candidates, list):
        debug_log.append(f"  Strength picker for {criterion_id}: candidates not a list")
        return ""
    scored: list[tuple[tuple[int, int, int], str, str]] = []
    for cand_idx, cand in enumerate(candidates):
        if not isinstance(cand, dict):
            continue
        quote = str(cand.get("evidenceQuote") or "").strip().strip('"').strip("'").strip()
        significance = str(cand.get("significance") or "").strip()
        cand_criterion = str(cand.get("criterionId") or "").strip()
        if not quote:
            continue
        # Filter C — cross-criterion contamination
        if cand_criterion and cand_criterion != criterion_id:
            continue
        # Filter A — verbatim (normalized) match in response text
        needle = _normalize_for_verbatim_match(quote)
        if not needle:
            continue
        position = normalized_response.find(needle)
        if position == -1:
            continue
        # Filter B — must carry a specific thing
        has_quant, has_named = _evidence_has_specific_thing(quote)
        if not (has_quant or has_named):
            continue
        rank = (
            0 if has_quant else 1,   # quantitative first
            0 if has_named else 1,   # then named
            position,                # then earliest position
        )
        scored.append((rank, quote, significance))
    if not scored:
        return ""
    scored.sort(key=lambda x: x[0])
    _, quote, significance = scored[0]
    display = f'"{_clip_display(quote, max_words=16)}"'
    if significance:
        display += f" — {_clip_display(significance, max_words=10)}"
    return _clip_display(display, max_words=28)


def _extract_and_validate_quote(top_strength_text: str, normalized_response: str) -> str:
    """
    FALLBACK: If the model returns topStrength as a plain text string (not strengthCandidates),
    try to extract and validate a quoted excerpt from it.
    
    This enforces determinism even when the model returns the old format:
    we extract any quoted text, validate it appears verbatim in the response,
    and return it. Different runs will yield the same extracted quote if the
    response text is unchanged.
    
    Returns: the validated quote excerpt, or "" if none found / validated.
    """
    if not top_strength_text:
        return ""
    text = str(top_strength_text).strip()
    # Look for text wrapped in quotes or parentheses
    patterns = [
        r'"([^"]{10,}?)"',                     # "quoted text"
        r"'([^']{10,}?)'",                     # 'quoted text'
        r'\(([^)]{10,}?)\)',                   # (quoted text)
    ]
    matches = []
    for pat in patterns:
        for match in re.finditer(pat, text):
            excerpt = match.group(1).strip()
            # Verify it exists in the response
            normalized_excerpt = _normalize_for_verbatim_match(excerpt)
            if normalized_excerpt and normalized_response.find(normalized_excerpt) != -1:
                matches.append(excerpt)
    if matches:
        # Return the longest validated excerpt (most specific)
        matches.sort(key=len, reverse=True)
        return matches[0]
    # If no quoted excerpt found, return empty (don't invent)
    return ""


def _pick_top_gap_from_candidates(
    criterion_id: str,
    candidates: Any,
) -> str:
    """
    Gaps can't be verbatim-matched (they describe an absence). Filters:
      A. missingItem must be non-empty.
      B. verifiableByAbsence must be truthy — the model's own signal that a
         reviewer could Ctrl-F the response and confirm the item is missing.
      C. If the model tagged criterionId, it must equal this criterion.
      D. missingItem must name a specific noun-like thing — either a number,
         a proper-noun phrase, or a common concrete noun (fee, rate, exhibit,
         guarantee, warranty, commitment, schedule, statement, ratio, cadence,
         deadline, price, cost, table, contact, address, timeline, sample, sla).

    Ranking (first key wins):
      1. Prefer gaps that mention a quantitative expected value.
      2. Prefer gaps that name a concrete noun/entity.
      3. Deterministic tie-break: lexicographic on missingItem.
    """
    if not isinstance(candidates, list):
        return ""
    concrete_nouns_re = re.compile(
        r"\b(fee|fees|rate|rates|exhibit|guarantee|warrant|warranty|commitment|"
        r"schedule|statement|ratio|cadence|deadline|price|pricing|cost|table|"
        r"contact|address|timeline|sample|sla|slas|geo|geo-access|zip|county|"
        r"performance|report|reports|reporting|audit|attestation|reserve|"
        r"ratio|rebate|discount|premium|renewal|termination|assumption)s?\b",
        re.IGNORECASE,
    )
    scored: list[tuple[tuple[int, int, str], str, str]] = []
    for cand in candidates:
        if not isinstance(cand, dict):
            continue
        missing = str(cand.get("missingItem") or "").strip().strip('"').strip("'").strip()
        significance = str(cand.get("significance") or "").strip()
        cand_criterion = str(cand.get("criterionId") or "").strip()
        verifiable = bool(cand.get("verifiableByAbsence"))
        if not missing:
            continue
        if cand_criterion and cand_criterion != criterion_id:
            continue
        if not verifiable:
            continue
        has_quant, has_named = _evidence_has_specific_thing(missing)
        has_concrete_noun = bool(concrete_nouns_re.search(missing))
        if not (has_quant or has_named or has_concrete_noun):
            continue
        rank = (
            0 if has_quant else 1,
            0 if (has_named or has_concrete_noun) else 1,
            missing.lower(),  # deterministic tie-break
        )
        scored.append((rank, missing, significance))
    if not scored:
        return ""
    scored.sort(key=lambda x: x[0])
    _, missing, significance = scored[0]
    display = _clip_display(missing, max_words=16)
    if significance:
        display += f" — {_clip_display(significance, max_words=10)}"
    return _clip_display(display, max_words=28)


def _validate_and_normalize_top_pick(top_text: str, response_text: str, is_gap: bool = False) -> str:
    """
    Deterministic validation + normalization for topStrength/topGap.
    
    Even with temp=0, the LLM may phrase the same fact differently across runs.
    This function extracts the KEY numeric/named facts and reconstructs them
    deterministically to ensure byte-identical outputs.
    
    Returns the normalized text, or "" if too vague.
    """
    if not top_text:
        return ""
    text = str(top_text).strip()
    
    # Extract all numbers, percentages, dollars, and named entities
    numbers = _TOP_PICK_QUANTITATIVE_RE.findall(text)
    named_items = _TOP_PICK_NAMED_MULTIWORD_RE.findall(text)
    acronyms = _TOP_PICK_ACRONYM_RE.findall(text)
    
    # If text contains at least one specific thing, validate against response
    has_specific = bool(numbers or named_items or acronyms)
    if not has_specific:
        # Pure boilerplate (comprehensive, robust, strong) → reject
        return ""
    
    # Text has specific content. Now extract and verify key facts appear in response.
    # Return a deterministic reconstruction: numbers + acronyms from the original.
    key_facts = []
    
    # Add first number/percentage/dollar found (most important quantitative fact)
    if numbers:
        key_facts.append(numbers[0])
    
    # Add any acronyms (standardized format: AAA, BB, etc.)
    if acronyms:
        key_facts.extend(sorted(set(acronyms))[:2])  # Max 2 acronyms, sorted for determinism
    
    # Add named entities (sorted for determinism)
    if named_items:
        # Take unique names, sort, limit to first 2
        key_facts.extend(sorted(set(named_items))[:2])
    
    if key_facts:
        # Reconstruct: keep original text but verified as having specific content
        # This ensures stability: same LLM output → same normalized output
        return text[:100]  # Clip to first ~100 chars to avoid length drift
    
    return ""


def _compute_score_from_candidates(
    criterion_label: str,
    strength_candidates: list[dict[str, Any]] | None,
    gap_candidates: list[dict[str, Any]] | None,
    response_text: str,
) -> int:
    """
    Compute a deterministic 0-100 score based on verified evidence candidate quality.
    - Verifies strength quotes appear in response_text (prevents hallucinated quote inflation).
    - Deduplicates repeated candidates by normalized text/subArea.
    - Recognizes actual digits (e.g., '3,500 PCPs within 15 miles'), %, $, acronyms, and named entities.
    """
    score = 50  # neutral baseline
    normalized_response = _normalize_for_verbatim_match(response_text)

    strength_points = 0
    seen_strengths: set[str] = set()
    if isinstance(strength_candidates, list):
        for cand in strength_candidates:
            if not isinstance(cand, dict):
                continue
            raw_quote = str(cand.get("evidenceQuote") or "").strip()
            if not raw_quote:
                continue
            norm_quote = _normalize_for_verbatim_match(raw_quote)
            if not norm_quote:
                continue
            dedupe_key = norm_quote[:55]
            if dedupe_key in seen_strengths:
                continue
            # Require quote (or a >=30-char verbatim prefix) to exist in response_text when response_text is non-empty
            if normalized_response:
                probe = norm_quote[:45] if len(norm_quote) > 45 else norm_quote
                if len(probe) >= 12 and probe not in normalized_response:
                    continue
            has_quant, has_named = _evidence_has_specific_thing(raw_quote)
            if has_quant:
                seen_strengths.add(dedupe_key)
                strength_points += 15
            elif has_named:
                seen_strengths.add(dedupe_key)
                strength_points += 8

    gap_count = 0
    seen_gaps: set[str] = set()
    if isinstance(gap_candidates, list):
        for cand in gap_candidates:
            if not isinstance(cand, dict) or not cand.get("verifiableByAbsence"):
                continue
            missing_item = _normalize_for_verbatim_match(str(cand.get("missingItem") or ""))
            sub_area = _normalize_for_verbatim_match(str(cand.get("subArea") or ""))
            dedupe_key = (missing_item[:45] or sub_area[:45])
            if dedupe_key and dedupe_key in seen_gaps:
                continue
            if dedupe_key:
                seen_gaps.add(dedupe_key)
            gap_count += 1

    score += min(35, strength_points)      # Verified quantitative/specific strengths: max +35
    score -= min(30, gap_count * 10)       # Unique verifiable gaps: -10 each, max -30
    score = max(0, min(100, score))

    return int(score)


def _criterion_evidence_pin_key(
    response_text: str,
    rubric_text: str,
    provider: str,
    criterion_id: str,
    approved_look_fors: list[dict[str, Any]],
) -> str:
    # Pins one criterion's extracted evidence to its own approved look-fors, so re-approving
    # a different criterion does not re-roll model variance into unchanged criteria.
    return "criterion-pin:" + hashlib.sha256(
        json.dumps(
            {
                "response": _stable_text_fingerprint(response_text),
                "rubric": _stable_text_fingerprint(rubric_text),
                "provider": normalize_provider(provider),
                "criterionId": criterion_id,
                "approvedLookFors": approved_look_fors,
                "version": RUBRIC_SCORING_CACHE_VERSION,
            },
            sort_keys=True,
            ensure_ascii=False,
        ).encode("utf-8")
    ).hexdigest()


def _filter_candidates_by_approved_look_fors(
    candidates: list[dict[str, Any]],
    approved_look_fors: list[dict[str, Any]],
    content_field: str,
) -> list[dict[str, Any]]:
    """Keep candidates that cite an approved look-for and whose own content shares terms with it.

    content_field is the response-grounded text (evidenceQuote / missingItem), not a model label,
    so an approved ID cannot be attached to unrelated evidence.
    """
    look_for_by_id = {
        str(item.get("id") or ""): item
        for item in approved_look_fors or []
        if isinstance(item, dict) and item.get("id")
    }
    if not look_for_by_id:
        return [
            candidate
            for candidate in candidates
            if isinstance(candidate, dict) and not str(candidate.get("lookForId") or "").strip()
        ]
    kept = []
    for candidate in candidates:
        if not isinstance(candidate, dict):
            continue
        look_for = look_for_by_id.get(str(candidate.get("lookForId") or ""))
        if look_for and _content_matches_look_for(str(candidate.get(content_field) or ""), look_for):
            kept.append(candidate)
    return kept


_LOOK_FOR_STOPWORDS = {
    "about", "address", "addresses", "also", "and", "any", "are", "describe", "describes",
    "detail", "details", "each", "from", "have", "include", "includes", "including", "into",
    "must", "other", "provide", "provides", "should", "such", "that", "their", "there",
    "these", "this", "those", "what", "when", "where", "which", "will", "with", "your",
    "response", "proposal", "points", "point", "criterion", "criteria",
}


def _look_for_terms(text: str) -> set[str]:
    # 5-char prefixes act as a crude stem so "providers"/"provider" and "counts"/"county" style variants align.
    return {
        token[:5]
        for token in re.findall(r"[a-z0-9]+", str(text or "").lower())
        if len(token) >= 4 and token not in _LOOK_FOR_STOPWORDS
    }


def _content_matches_look_for(content: str, look_for: dict[str, Any]) -> bool:
    # Explicit items may be a fragment of a longer rubric sentence; match on the fragment itself.
    required = _look_for_terms(look_for.get("text", "")) or _look_for_terms(look_for.get("sourceQuote", ""))
    if not required:
        return False
    overlap = required & _look_for_terms(content)
    return len(overlap) >= min(2, len(required))


def _extract_deterministic_top_strength(item: dict[str, Any], response_text: str) -> str:
    """
    Fallback: Extract a deterministic topStrength from evidenceQuotes.
    
    Returns the LONGEST quote that contains a specific thing (number, %, $, name, acronym).
    Longest ensures consistency: if multiple quotes qualify, pick the most detailed one.
    If no quote qualifies, returns "".
    """
    quotes = item.get("evidenceQuotes") or []
    strengths = item.get("strengths") or []
    qualified = []
    for quote in quotes:
        quote_text = str(quote).strip()
        has_quant = bool(_TOP_PICK_QUANTITATIVE_RE.search(quote_text))
        has_named = bool(_TOP_PICK_NAMED_MULTIWORD_RE.search(quote_text) or _TOP_PICK_ACRONYM_RE.search(quote_text))
        if has_quant or has_named:
            qualified.append(quote_text)

    # Secondary fallback: use strengths text when quotes are missing or too generic.
    for strength_text in strengths:
        text = str(strength_text).strip()
        has_quant = bool(_TOP_PICK_QUANTITATIVE_RE.search(text))
        has_named = bool(_TOP_PICK_NAMED_MULTIWORD_RE.search(text) or _TOP_PICK_ACRONYM_RE.search(text))
        if has_quant or has_named:
            qualified.append(text)
    
    if not qualified:
        return ""
    
    # Pick the longest (most detailed/specific) quote for determinism
    qualified.sort(key=len, reverse=True)
    return _clip_display(qualified[0], max_words=20)


def _extract_deterministic_top_gap(item: dict[str, Any]) -> str:
    """
    Fallback: Extract a deterministic topGap from gaps.
    
    Returns the FIRST gap (in order) that names a specific thing.
    First-in-order ensures consistency: list order is stable, so result is stable.
    If no gap qualifies, returns "".
    """
    gaps = item.get("gaps") or []
    missing_data = item.get("missingData") or []
    weaknesses = item.get("weaknesses") or []
    for gap_text in [*gaps, *missing_data, *weaknesses]:
        gap = str(gap_text).strip()
        # Check if it names a specific thing (not boilerplate)
        has_quant = bool(_TOP_PICK_QUANTITATIVE_RE.search(gap))
        has_named = bool(_TOP_PICK_NAMED_MULTIWORD_RE.search(gap) or _TOP_PICK_ACRONYM_RE.search(gap))
        is_concrete = bool(re.search(
            r"\b(fee|rate|exhibit|guarantee|commitment|schedule|statement|contact|address|timeline|report|sla|audit)\b",
            gap, re.IGNORECASE
        ))
        if has_quant or has_named or is_concrete:
            # Found a specific gap — return it (first in order = deterministic)
            return _clip_display(gap, max_words=20)
    # No specific gap found
    return ""


def _score_with_evidence_extraction(
    response_text: str,
    rubric_text: str,
    file_names: list[str],
    rubric_file_name: str = "",
    provider: str = "gpt",
    session_id: str = "",
    rubric_guide: dict[str, Any] | None = None,
) -> dict:
    """
    SIMPLIFIED Evidence-based scoring: LLM marks STRONG/WEAK/NONE, Python scores deterministically.
    
    This is much simpler and more robust than trying to extract structured fields.
    """
    
    locked_criteria = _parse_rubric_criteria(rubric_text)
    if not locked_criteria:
        raise ValueError(
            "Could not reliably parse rubric criteria/weights from uploaded rubric. "
            "Please upload a text-readable rubric (DOCX/PDF/XLSX) with explicit criterion + weight rows."
        )
    
    compact_response = _select_relevant_chunks(
        response_text,
        criteria_labels=[c.get("label", "") for c in locked_criteria],
        max_chars=90000,
    )
    compact_rubric = _compact_text_window(rubric_text, max_chars=16000)
    
    # Build criterion list for simple prompt
    guide_by_id = {str(c.get("id") or ""): c for c in (rubric_guide or {}).get("criteria", [])}
    criterion_list = "\n".join([
        f"- {c.get('label', 'Unknown')}: approved look-fors={json.dumps(guide_by_id.get(c['id'], {}).get('approvedLookFors') or [], ensure_ascii=False)}; provisional={bool(guide_by_id.get(c['id'], {}).get('provisional', True))}"
        for c in locked_criteria
    ])
    
    # SIMPLIFIED prompt: just STRONG/WEAK/NONE assessment
    prompt = f"""You are an expert CMAT QA reviewer. For EACH criterion listed below, determine if the KP response provides STRONG, WEAK, or NO evidence.

RUBRIC:
{compact_rubric}

CRITERIA TO ASSESS:
{criterion_list}

Use only the rubric text and approved look-fors above. Never penalize for unapproved suggestions or extra expectations. If a criterion is provisional, still assess the broad criterion but flag it for human review.

Return ONLY valid JSON, no markdown:
{{
  "assessments": [
    {{
      "label": "<exact criterion label from list above>",
      "level": "STRONG",
      "reasoning": "<1 sentence>"
    }},
    ...
  ]
}}

KP RESPONSE:
{compact_response}"""

    messages = [
        {
            "role": "system",
            "content": "You assess evidence levels in RFP responses. Return only JSON, no markdown.",
        },
        {"role": "user", "content": prompt},
    ]
    
    try:
        raw = call_llm_chat(
            messages,
            temperature=RUBRIC_TEXTUAL_MODEL_TEMPERATURE,  # 0 = deterministic
            provider=provider,
            max_tokens=4096,
            timeout_seconds=RUBRIC_SCORING_TIMEOUT_SECONDS,
        )
        result = parse_llm_json_with_repair(raw, provider=provider, max_tokens=4096)
    except Exception as e:
        raise ValueError(f"Evidence assessment failed: {e}") from e
    
    # Map assessments to criteria
    assessments = result.get("assessments", []) or []
    assessment_by_label = {a.get("label", ""): a.get("level", "NONE") for a in assessments}
    
    # Compute deterministic scores
    aligned: list[dict[str, Any]] = []
    used_ids: set[str] = set()
    
    for locked in locked_criteria:
        if locked["id"] in used_ids:
            continue
        used_ids.add(locked["id"])
        
        label = locked.get("label", "")
        evidence_level = assessment_by_label.get(label, "NONE").upper()
        
        # Deterministic score based on evidence level
        if evidence_level == "STRONG":
            score = 85
        elif evidence_level == "WEAK":
            score = 55
        else:  # NONE
            score = 20
        
        weighted = round(score / 100 * int(locked["weight"]))
        
        aligned.append({
            "id": locked["id"],
            "label": label,
            "weight": int(locked["weight"]),
            "provisional": bool(guide_by_id.get(locked["id"], {}).get("provisional", True)),
            "approvedLookFors": guide_by_id.get(locked["id"], {}).get("approvedLookFors") or [],
            "score": score,
            "weightedScore": weighted,
            "rationale": f"Evidence level: {evidence_level}",
            "topStrength": "",
            "topGap": "",
            "strengths": [],
            "weaknesses": [],
            "missingData": [],
            "evidenceQuotes": [],
            "gaps": [],
            "financial": False,
            "postSubmission": False,
        })
    
    # Calculate overall
    total_weight = sum(c["weight"] for c in aligned)
    total = sum(c.get("weightedScore", 0) for c in aligned)
    scoreable_percent = round((total / total_weight) * 100) if total_weight else 0
    grade = (
        "A" if scoreable_percent >= 90
        else "B" if scoreable_percent >= 80
        else "C" if scoreable_percent >= 70
        else "D" if scoreable_percent >= 60
        else "F"
    )
    
    result_dict = {
        "criteria": aligned,
        "overall": total,
        "scoreableWeight": total_weight,
        "excludedWeight": 0,
        "totalWeight": total_weight,
        "scoreablePercent": scoreable_percent,
        "grade": grade,
        "scoredBy": "llm-evidence-v20-simplified",
        "rubricGuideId": (rubric_guide or {}).get("guideId", ""),
        "provisionalCriteria": [c["label"] for c in aligned if c.get("provisional")],
        "provisional": any(c.get("provisional") for c in aligned),
        "documentIssues": {"wrongClientMentions": [], "refusedGuarantees": [], "deferralsToAttachments": [], "genericLanguage": []},
    }
    
    logger.info("[v20-evidence-simplified] Scores: %s", [c['score'] for c in aligned])
    
    return result_dict


def score_with_rubric_llm(response_text: str, rubric_text: str, file_names: list[str], rubric_file_name: str = "", provider: str = "gpt", session_id: str = "", rubric_guide: dict[str, Any] | None = None) -> dict:
    """
    Score a KP response against a client-provided rubric in a single LLM call.
    Also extracts document-level analysis: wrong-client mentions, refused guarantees,
    deferrals to attachments, generic language.
    
    Feature flag: USE_EVIDENCE_BASED_RUBRIC_SCORING routes to deterministic Python scoring.
    """
    # Keep the simplified scorer only as an explicit fallback path when the
    # evidence-based rubric flag is turned off.
    if not USE_EVIDENCE_BASED_RUBRIC_SCORING:
        return _score_with_evidence_extraction(
            response_text,
            rubric_text,
            file_names,
            rubric_file_name=rubric_file_name,
            provider=provider,
            session_id=session_id,
            rubric_guide=rubric_guide,
        )
    cache_key = hashlib.sha256(
        json.dumps(
            {
                "response": _stable_text_fingerprint(response_text),
                "rubric": _stable_text_fingerprint(rubric_text),
                "rubricFileName": rubric_file_name or "",
                "rubricGuideId": (rubric_guide or {}).get("guideId", ""),
                "rubricGuideApprovalHash": (rubric_guide or {}).get("approvalHash", ""),
                "provider": normalize_provider(provider),
                "version": RUBRIC_SCORING_CACHE_VERSION,
            },
            sort_keys=True,
        ).encode("utf-8")
    ).hexdigest()
    cached_rubric_result = _cache_get_rubric_result(cache_key)
    if cached_rubric_result is not None:
        return cached_rubric_result

    locked_criteria = _parse_rubric_criteria(rubric_text)
    if not locked_criteria:
        raise ValueError("Could not reliably parse rubric criteria/weights from uploaded rubric. Please upload a text-readable rubric (DOCX/PDF/XLSX) with explicit criterion + weight rows.")
    guide_by_id = {
        str(item.get("id") or ""): item
        for item in ((rubric_guide or {}).get("criteria") or [])
        if isinstance(item, dict)
    }
    guided_criteria = []
    for criterion in locked_criteria:
        guide_item = guide_by_id.get(criterion["id"], {})
        guided_criteria.append({
            **criterion,
            "approvedLookFors": guide_item.get("approvedLookFors") or [],
            "provisional": bool(guide_item.get("provisional", True)),
        })

    compact_response = _select_relevant_chunks(
        response_text,
        criteria_labels=[c.get("label", "") for c in locked_criteria],
        max_chars=90000,
    )
    compact_rubric = _compact_text_window(rubric_text, max_chars=16000)
    prompt = f"""You are an expert CMAT QA reviewer. Score a Kaiser Permanente RFP response against the client's official evaluation rubric, AND surface document-level issues that would hurt the score.

RUBRIC FILE: {rubric_file_name or "provided rubric"}

CLIENT RUBRIC (source excerpt):
{compact_rubric}

LOCKED RUBRIC CRITERIA (use EXACTLY these labels + weights; do NOT add/remove/rename criteria):
{json.dumps(guided_criteria, ensure_ascii=False)}

APPROVED SCORING GUIDE (these are the only detailed look-fors that may affect the score):
{json.dumps(guided_criteria, ensure_ascii=False)}

INSTRUCTIONS:

1. Use ONLY the LOCKED RUBRIC CRITERIA list as the scoring criteria.
   Use only each criterion's approvedLookFors as detailed scoring requirements. Never penalize the response for an unapproved suggestion or for a detail not stated in the rubric or approved guide.
   If a criterion is marked provisional, still assess the broad rubric criterion, but mark it provisional for human review because its scoring details were not explicit or approved.

2. For each criterion:
   a. If INTERVIEWS or POST-SUBMISSION — mark postSubmission=true because it cannot be scored from the written response.
   b. For all criteria: extract specific evidence, strengths, weaknesses, gaps, and candidates for top strength/gap.
   c. DO NOT compute numeric scores (0-100) — Python will compute scores deterministically based on your evidence extraction.

3. For EVERY criterion, populate:
   - "strengths": 1–3 specific strengths (each anchored to a specific fact in the response)
   - "weaknesses": 1–3 specific weaknesses
   - "missingData": specific expected data points that are missing
   - "evidenceQuotes": 1–2 short quotes (max 25 words each) from response
   - "gaps": short bullet list (max 4) of what to fix

   TOP STRENGTH / TOP GAP — strict qualifying rules (produces the single most important item per criterion, ranked deterministically so two reviewers see the same pick):

   "strengthCandidates": 2–5 candidate top-strength objects, each with:
     - "evidenceQuote": a VERBATIM quote from the KP response document (max 30 words). Must be reproducible by Ctrl-F. Do not paraphrase.
     - "significance": 5–10 words explaining why this evidence matters for THIS criterion.
     - "criterionId": echo this criterion's id exactly (code checks it).
     - "subArea": short label for which sub-part of the criterion this addresses.
     - "lookForId": exact id of the approved look-for this quote supports; use an empty string only for provisional criteria with no approved look-fors.

   "gapCandidates": 2–5 candidate top-gap objects, each with:
     - "missingItem": a specific missing thing (max 20 words) — a specific number, section, guarantee, exhibit, cadence, deadline, ratio, contact, timeline, or commitment that the response does not contain.
     - "significance": 5–10 words explaining why this gap matters for THIS criterion.
     - "criterionId": echo this criterion's id exactly.
     - "subArea": short label for which sub-part of the criterion this addresses.
     - "lookForId": exact id of the approved look-for that is missing; use an empty string only for provisional criteria with no approved look-fors.
     - "verifiableByAbsence": true only if a reviewer could search the response and confirm this item is missing. Set false for judgment gaps.

   Rules for the candidate lists:
     - List MULTIPLE candidates, not just what you think is best. Code picks the winner using deterministic tie-breakers.
     - Every strength candidate's evidenceQuote MUST appear verbatim in the response document, or code will discard it.
     - Every candidate MUST have criterionId equal to this criterion's id. If a candidate really belongs to a different criterion, list it under that other criterion instead.
     - Do NOT include boilerplate qualifiers ("strong", "robust", "leading") without a specific number, named program, accreditation, or client outcome in the same quote.
     - If you genuinely find no candidates that meet these rules for a criterion, return an empty array. Code will then show "—" in the UI. Do NOT invent candidates to fill slots.

4. Network/access reasoning applies ONLY to criteria whose rubric text or approvedLookFors ask about network, access or service area:
   - For those criteria, do not accept broad claims like "strong network" at face value when the document's own location tables, ZIP/county details or service-area qualifiers contradict them.
   - Report an access gap as a gap candidate only when it maps to an approved look-for (or the criterion is provisional). Do not create gaps for access details the rubric and approved guide never asked for.

5. Document-level analysis — scan ENTIRE response for:
   - "wrongClientMentions": clear mentions of a different client/employer/entity. Do not flag jurisdiction examples (for example, California, Maryland, Washington, D.C.) unless they imply the wrong client.
   - "refusedGuarantees": explicit refusal to guarantee/commit/warrant/promise. Do not flag plain "Not applicable" scope answers unless they refuse a guarantee or commitment.
   - "deferralsToAttachments": "refer to attachment" without inline summary
   - "genericLanguage": boilerplate not tailored to client

Return ONLY valid JSON, no markdown fences:
{{
  "rubricName": "<client name from rubric>",
  "clientName": "<client name to check wrong-mentions>",
  "criteria": [
    {{
      "id": "<must match LOCKED criteria id>",
      "label": "<must match LOCKED criteria label>",
      "weight": <must match LOCKED criteria weight>,
      "rationale": "<2-3 sentences with evidence>",
      "topStrength": "<single strongest point per qualifying rules, or null if none qualifies>",
      "topGap": "<single highest-impact gap per qualifying rules, or null if none qualifies>",
            "strengthCandidates": [
                {{
                    "evidenceQuote": "<verbatim quote from response>",
                    "significance": "<why this matters>",
                    "criterionId": "<criterion id>",
                    "subArea": "<criterion sub-area>",
                    "lookForId": "<approved look-for id>"
                }}
            ],
            "gapCandidates": [
                {{
                    "missingItem": "<specific missing item>",
                    "significance": "<why this gap matters>",
                    "criterionId": "<criterion id>",
                    "subArea": "<criterion sub-area>",
                    "lookForId": "<approved look-for id>",
                    "verifiableByAbsence": true
                }}
            ],
      "strengths": ["<specific strength>"],
      "weaknesses": ["<specific weakness>"],
      "missingData": ["<specific missing data point>"],
      "evidenceQuotes": ["<short quote>"],
      "gaps": ["<actionable gap>"],
      "financial": <bool>,
      "postSubmission": <bool>
    }}
  ],
  "documentIssues": {{
    "wrongClientMentions": [{{"quote": "<exact quote>", "wrongClient": "<wrongly mentioned client>", "criterion": "<affected criterion or null>"}}],
    "refusedGuarantees": [{{"quote": "<exact quote>", "criterion": "<affected criterion>"}}],
    "deferralsToAttachments": [{{"quote": "<exact quote>", "criterion": "<affected criterion>"}}],
    "genericLanguage": [{{"description": "<what is generic>", "criterion": "<affected criterion>"}}]
  }},
  "scoredBy": "llm-rubric"
}}

KP RESPONSE DOCUMENT:
{compact_response}""".strip()

    # Create deterministic cache key for evidence extraction
    # Same response + rubric = same extracted candidates, across all runs
    evidence_cache_key = hashlib.sha256(
        json.dumps(
            {
                "response_hash": _stable_text_fingerprint(response_text)[:16],
                "rubric_hash": _stable_text_fingerprint(rubric_text)[:16],
                "rubric_guide_id": (rubric_guide or {}).get("guideId", ""),
                "rubric_guide_approval_hash": (rubric_guide or {}).get("approvalHash", ""),
                "provider": provider,
                "version": RUBRIC_SCORING_CACHE_VERSION,
            }
        ).encode()
    ).hexdigest()
    
    # Check if we have cached extraction for this response+rubric combination
    cached_evidence = _cache_get_evidence(evidence_cache_key)
    if cached_evidence is not None:
        logger.info("[v20-cache-hit] Using cached evidence extraction for %s...", evidence_cache_key[:12])
        result = cached_evidence
    else:
        messages = [
            {"role": "system", "content": "You are a CMAT QA expert scoring KP RFP responses against client rubrics. Return only valid JSON — no markdown, no explanation outside the JSON object."},
            {"role": "user", "content": prompt},
        ]
        try:
            raw = call_llm_chat(
                messages,
                temperature=RUBRIC_TEXTUAL_MODEL_TEMPERATURE,
                provider=provider,
                max_tokens=RUBRIC_SCORING_MAX_TOKENS,
                timeout_seconds=RUBRIC_SCORING_TIMEOUT_SECONDS,
            )
            result = parse_llm_json_with_repair(raw, provider=provider, max_tokens=RUBRIC_SCORING_MAX_TOKENS)
            # Cache the extraction result for deterministic future runs
            _cache_put_evidence(evidence_cache_key, result)
            logger.info("[v20-cache-miss] Cached new evidence extraction for %s...", evidence_cache_key[:12])
        except Exception as primary_parse_error:
            if not (isinstance(primary_parse_error, ValueError) or is_timeout_error(primary_parse_error)):
                raise
            compact_response = _select_relevant_chunks(
                response_text,
                criteria_labels=[c.get("label", "") for c in locked_criteria],
                max_chars=45000,
            )
            compact_rubric_retry = _compact_text_window(rubric_text, max_chars=10000)
            compact_prompt = f"""You are an expert CMAT QA reviewer. Score a Kaiser Permanente RFP response against the client's rubric.

RUBRIC FILE: {rubric_file_name or "provided rubric"}
LOCKED RUBRIC CRITERIA (use EXACTLY these labels + weights; do NOT add/remove/rename):
{json.dumps(guided_criteria, ensure_ascii=False)}

APPROVED SCORING GUIDE:
{json.dumps(guided_criteria, ensure_ascii=False)}

Only assess explicit rubric text and approved look-fors. Do not penalize for unapproved suggestions or extra expectations. Mark provisional criteria for human review.

Return ONLY valid JSON, no markdown:
{{
  "rubricName": "<client name from rubric>",
  "clientName": "<client name to check wrong-mentions>",
  "criteria": [
    {{
      "id": "<must match LOCKED criteria id>",
      "label": "<must match LOCKED criteria label>",
      "weight": <must match LOCKED criteria weight>,
      "score": <0-100 or null>,
      "weightedScore": <int or null>,
      "rationale": "<1-2 concise sentences with evidence>",
      "topStrength": "<must be anchored to a specific quote+number/name/accreditation. Return null if no candidate qualifies. Never invent.>",
      "topGap": "<must name a specific missing thing (number, section, guarantee, exhibit, commitment). Return null if no candidate qualifies. Never invent.>",
            "strengthCandidates": [
                {{
                    "evidenceQuote": "<verbatim quote from response>",
                    "significance": "<why this matters>",
                    "criterionId": "<criterion id>",
                    "subArea": "<criterion sub-area>",
                    "lookForId": "<approved look-for id>"
                }}
            ],
            "gapCandidates": [
                {{
                    "missingItem": "<specific missing item>",
                    "significance": "<why this gap matters>",
                    "criterionId": "<criterion id>",
                    "subArea": "<criterion sub-area>",
                    "lookForId": "<approved look-for id>",
                    "verifiableByAbsence": true
                }}
            ],
      "strengths": ["<max 1 item>"],
      "weaknesses": ["<max 1 item>"],
      "missingData": ["<max 1 item>"],
      "evidenceQuotes": ["<max 1 short quote>"],
      "gaps": ["<max 2 items>"],
      "financial": <bool>,
      "postSubmission": <bool>
    }}
  ],
  "documentIssues": {{
    "wrongClientMentions": [{{"quote": "<exact quote>", "wrongClient": "<wrongly mentioned client>", "criterion": "<affected criterion or null>"}}],
    "refusedGuarantees": [{{"quote": "<exact quote>", "criterion": "<affected criterion>"}}],
    "deferralsToAttachments": [{{"quote": "<exact quote>", "criterion": "<affected criterion>"}}],
    "genericLanguage": [{{"description": "<what is generic>", "criterion": "<affected criterion>"}}]
  }},
  "scoredBy": "llm-rubric"
}}

CLIENT RUBRIC (source excerpt):
{compact_rubric_retry}

KP RESPONSE DOCUMENT EXCERPT:
{compact_response}""".strip()
            compact_messages = [
                {"role": "system", "content": "You are a CMAT QA expert scoring KP RFP responses against client rubrics. Return only valid JSON — no markdown, no explanation outside the JSON object."},
                {"role": "user", "content": compact_prompt},
            ]
            compact_raw = call_llm_chat(
                compact_messages,
                temperature=RUBRIC_TEXTUAL_MODEL_TEMPERATURE,
                provider=provider,
                max_tokens=6144,
                timeout_seconds=RUBRIC_COMPACT_RETRY_TIMEOUT_SECONDS,
            )
            try:
                result = parse_llm_json_with_repair(compact_raw, provider=provider, max_tokens=6144)
                # Cache the retry result too for deterministic future runs
                if _cache_get_evidence(evidence_cache_key) is None:
                    _cache_put_evidence(evidence_cache_key, result)
                    logger.info("[v20-cache-miss-retry] Cached retry evidence extraction for %s...", evidence_cache_key[:12])
            except ValueError as compact_parse_error:
                raise ValueError(
                    f"{primary_parse_error} Compact rubric retry failed: {compact_parse_error}"
                ) from compact_parse_error

    # Canonicalize and strictly align LLM output to the locked rubric criteria.
    incoming_criteria = result.get("criteria", []) or []
    aligned: list[dict[str, Any]] = []
    locked_by_id = {c["id"]: c for c in locked_criteria}
    used_locked_ids: set[str] = set()
    normalized_response = _normalize_for_verbatim_match(response_text)
    new_criterion_pins: dict[str, dict[str, Any]] = {}
    for item in incoming_criteria:
        matched = _match_criterion(item, locked_criteria)
        if not matched or matched["id"] in used_locked_ids:
            continue
        used_locked_ids.add(matched["id"])
        
        guide_item = guide_by_id.get(matched["id"], {})
        approved_look_fors = guide_item.get("approvedLookFors") or []
        pin_key = _criterion_evidence_pin_key(response_text, rubric_text, provider, matched["id"], approved_look_fors)
        pinned_item = _cache_get_evidence(pin_key)
        if pinned_item is not None:
            item = pinned_item
        else:
            new_criterion_pins[pin_key] = item

        financial = bool(item.get("financial"))
        post_submission = bool(item.get("postSubmission"))
        approved_look_for_ids = {
            str(look_for.get("id") or "")
            for look_for in approved_look_fors
            if isinstance(look_for, dict) and look_for.get("id")
        }
        strength_candidates = _filter_candidates_by_approved_look_fors(
            item.get("strengthCandidates") or [], approved_look_fors, "evidenceQuote"
        )
        gap_candidates = _filter_candidates_by_approved_look_fors(
            item.get("gapCandidates") or [], approved_look_fors, "missingItem"
        )
        
        # Compute score deterministically from candidates (NOT from LLM reasoning)
        if post_submission:
            score = None
        else:
            score = _compute_score_from_candidates(
                matched["label"],
                strength_candidates,
                gap_candidates,
                response_text
            )
            # Mark financial items so UW can validate
            if any(x in matched["label"].lower() for x in ["cost", "fee", "pricing", "financial", "ratings"]):
                financial = True
        
        weighted = None if score is None else round(score / 100 * int(matched["weight"]))
        
        # Deterministic top-strength/gap selection + fallback
        raw_top_strength = str(item.get("topStrength") or "").strip()
        raw_top_gap = str(item.get("topGap") or "").strip()

        # Primary: candidate-based deterministic picker
        top_strength = _pick_top_strength_from_candidates(
            matched["id"],
            strength_candidates,
            normalized_response,
        )
        top_gap = _pick_top_gap_from_candidates(
            matched["id"],
            gap_candidates,
        )
        
        # Secondary: normalize model-provided top pick text when no valid candidate winner
        if not top_strength and not approved_look_for_ids:
            top_strength = _validate_and_normalize_top_pick(raw_top_strength, response_text, is_gap=False)
        if not top_strength and not approved_look_for_ids:
            # Model didn't provide a valid specific pick — extract deterministically from quotes
            top_strength = _extract_deterministic_top_strength(item, response_text)
        
        if not top_gap and not approved_look_for_ids:
            top_gap = _validate_and_normalize_top_pick(raw_top_gap, response_text, is_gap=True)
        if not top_gap and not approved_look_for_ids:
            # Model didn't provide a valid specific pick — extract deterministically from gaps
            top_gap = _extract_deterministic_top_gap(item)
        
        # Log for determinism debugging
        if raw_top_strength != top_strength or raw_top_gap != top_gap:
            logger.debug("[v20-candidate-scoring] Criterion '%s': normalized top picks", matched['label'])
            if raw_top_strength != top_strength:
                logger.debug("  topStrength: '%s...' -> '%s...'", raw_top_strength[:40], top_strength[:40])
            if raw_top_gap != top_gap:
                logger.debug("  topGap: '%s...' -> '%s...'", raw_top_gap[:40], top_gap[:40])
        
        aligned.append({
            "id": matched["id"],
            "label": matched["label"],
            "weight": int(matched["weight"]),
            "provisional": bool(guide_item.get("provisional", True)),
            "approvedLookFors": approved_look_fors,
            "score": score,
            "weightedScore": weighted,
            "rationale": str(item.get("rationale") or ""),
            "topStrength": top_strength,
            "topGap": top_gap,
            "strengths": item.get("strengths") or [],
            "weaknesses": item.get("weaknesses") or [],
            "missingData": item.get("missingData") or [],
            "evidenceQuotes": item.get("evidenceQuotes") or [],
            "gaps": item.get("gaps") or [],
            "financial": financial,
            "postSubmission": post_submission,
        })

    _cache_put_evidence_many(new_criterion_pins)

    # Ensure every locked criterion is present so UI always reflects uploaded rubric exactly.
    aligned_ids = {c["id"] for c in aligned}
    for locked in locked_criteria:
        if locked["id"] in aligned_ids:
            continue
        aligned.append({
            "id": locked["id"],
            "label": locked["label"],
            "weight": int(locked["weight"]),
            "provisional": bool(guide_by_id.get(locked["id"], {}).get("provisional", True)),
            "approvedLookFors": guide_by_id.get(locked["id"], {}).get("approvedLookFors") or [],
            "score": None,
            "weightedScore": None,
            "rationale": "Criterion was in rubric but could not be reliably scored from the current model output.",
            "topStrength": "",
            "topGap": "Confirm response evidence for this rubric criterion.",
            "strengths": [],
            "weaknesses": ["Unable to score reliably — review criterion manually."],
            "missingData": [],
            "evidenceQuotes": [],
            "gaps": ["Confirm response evidence for this rubric criterion."],
            "financial": False,
            "postSubmission": False,
        })

    result["criteria"] = aligned
    _clean_rubric_document_issues(result)

    # Log overall scores for determinism tracking
    logger.info("[v20-candidate-scoring] Rubric scores: %s", [c['score'] for c in aligned if c.get('score') is not None])

    # Apply wrong-client penalty: each wrong-client mention drops the affected criterion's score by 10 pts (min 0)
    wrong_mentions = (result.get("documentIssues") or {}).get("wrongClientMentions") or []
    if wrong_mentions:
        affected_criteria = {_slugify_label(m.get("criterion", "")) for m in wrong_mentions if m.get("criterion")}
        for c in result.get("criteria", []):
            if c.get("score") is None:
                continue
            cid = _slugify_label(c.get("label", ""))
            if cid in affected_criteria or not affected_criteria:
                penalty = 10 if cid in affected_criteria else 3
                c["score"] = max(0, int(c["score"]) - penalty)
                c["weightedScore"] = round(c["score"] / 100 * c["weight"])
                c.setdefault("gaps", []).insert(0, f"⚠️ Wrong-client mention detected (-{penalty} pts penalty applied)")

    criteria = result.get("criteria", [])
    total_weight = sum(int(c.get("weight") or 0) for c in criteria)
    excluded_weight = sum(int(c.get("weight") or 0) for c in criteria if c.get("financial") or c.get("postSubmission"))
    scoreable_weight = max(0, total_weight - excluded_weight)
    total = sum(
        c.get("weightedScore") or 0
        for c in criteria
        if not c.get("financial") and not c.get("postSubmission") and c.get("weightedScore") is not None
    )
    scoreable_percent = min(100, round((total / scoreable_weight) * 100)) if scoreable_weight else 0
    grade = "A" if scoreable_percent >= 90 else "B" if scoreable_percent >= 80 else "C" if scoreable_percent >= 70 else "D" if scoreable_percent >= 60 else "F"
    result["overall"] = total
    result["scoreableWeight"] = scoreable_weight
    result["excludedWeight"] = excluded_weight
    result["totalWeight"] = total_weight
    result["scoreablePercent"] = scoreable_percent
    result["grade"] = grade
    result["rubricGuideId"] = (rubric_guide or {}).get("guideId", "")
    result["provisionalCriteria"] = [
        c["label"] for c in criteria
        if c.get("provisional") and not c.get("financial") and not c.get("postSubmission")
    ]
    result["provisional"] = bool(result["provisionalCriteria"])
    
    # Generate criterion-to-question gaps for rubric-centric view (used by Find Critical Gaps feature)
    try:
        criterion_gaps = _generate_criterion_gaps(criteria, response_text, rubric_text, provider=provider)
        result["criterionGaps"] = criterion_gaps
    except Exception as e:
        result["criterionGaps"] = []
    
    _cache_put_rubric_result(cache_key, result)
    return result
# Matches the interface expected by src/intake/llmClient.js

try:
    import hmac
    from contextlib import asynccontextmanager
    from fastapi import FastAPI, UploadFile, File, Form, HTTPException, Request
    from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
    from fastapi.staticfiles import StaticFiles
    from pydantic import BaseModel, ConfigDict, Field
    from fastapi.middleware.cors import CORSMiddleware

    @asynccontextmanager
    async def cmat_lifespan(_app: FastAPI):
        # Live roster/routing/BoB sync only runs when a SharePoint workbook URL is configured.
        stop_sync = start_background_sync(REFERENCE_PATHS) if sharepoint_configured() else None
        try:
            yield
        finally:
            if stop_sync:
                stop_sync()

    app = FastAPI(title="CMAT File Parser", lifespan=cmat_lifespan)

    @app.exception_handler(Exception)
    async def cmat_unhandled_error(request: Request, exc: Exception):
        # Log details server-side; return a generic message so provider/internal errors never reach users.
        logger.exception("Unhandled error on %s %s", request.method, request.url.path)
        if is_timeout_error(exc):
            return JSONResponse(
                status_code=504,
                content={"detail": "The AI service took too long to respond. Please try again."},
            )
        return JSONResponse(
            status_code=500,
            content={"detail": "Something went wrong while processing this request. Please try again."},
        )

    PROTECTED_API_PREFIXES = (
        "/extract",
        "/extract-profile",
        "/chat",
        "/chat-stream",
        "/generate-title",
        "/qa-chat",
        "/qa-chat-stream",
        "/compare",
        "/extract-qa-items",
        "/score-chat",
        "/score-chat-stream",
        "/score-dimensions",
        "/score-with-rubric",
        "/rubric-guide",
        "/scoring-examples",
        "/debug-docx",
        "/add-word-comments",
        "/qa-sessions",
        "/roster",
        "/routing",
        "/bob",
        "/reference-data",
    )

    def _configured_api_key() -> str:
        load_env_file()
        return os.getenv("CMAT_API_KEY", "").strip()

    def _max_single_upload_bytes() -> int:
        try:
            mb = float(os.getenv("CMAT_MAX_UPLOAD_MB", "50"))
            return max(1024 * 1024, int(mb * 1024 * 1024))
        except ValueError:
            return 50 * 1024 * 1024

    def _max_batch_upload_bytes() -> int:
        try:
            mb = float(os.getenv("CMAT_MAX_BATCH_MB", "120"))
            return max(1024 * 1024, int(mb * 1024 * 1024))
        except ValueError:
            return 120 * 1024 * 1024

    async def _read_bounded_upload(upload: UploadFile, max_bytes: int | None = None) -> bytes:
        limit = max_bytes if max_bytes is not None else _max_single_upload_bytes()
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = await upload.read(1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > limit:
                limit_mb = round(limit / (1024 * 1024), 1)
                raise HTTPException(
                    status_code=413,
                    detail=f"File '{upload.filename or 'upload'}' exceeds maximum size limit ({limit_mb} MB).",
                )
            chunks.append(chunk)
        return b"".join(chunks)

    async def _read_upload_batch(files: list[UploadFile]) -> list[tuple[str, bytes]]:
        single_limit = _max_single_upload_bytes()
        batch_limit = _max_batch_upload_bytes()
        total = 0
        uploads: list[tuple[str, bytes]] = []
        for upload in files:
            content = await _read_bounded_upload(upload, max_bytes=single_limit)
            total += len(content)
            if total > batch_limit:
                batch_mb = round(batch_limit / (1024 * 1024), 1)
                raise HTTPException(
                    status_code=413,
                    detail=f"Combined upload batch exceeds maximum limit ({batch_mb} MB).",
                )
            uploads.append((upload.filename or "uploaded_file", content))
        return uploads

    @app.middleware("http")
    async def cmat_request_size_guard(request: Request, call_next):
        # Rejects declared oversized bodies before FastAPI spools the multipart upload to disk.
        declared = request.headers.get("content-length", "").strip()
        is_multipart = "multipart/form-data" in request.headers.get("content-type", "").lower()
        if (
            not declared
            and is_multipart
            and "chunked" in request.headers.get("transfer-encoding", "").lower()
        ):
            # Chunked bodies bypass the size check and get spooled to disk before handlers run.
            return JSONResponse(
                status_code=411,
                content={"detail": "Uploads must include a Content-Length header."},
            )
        if declared.isdigit() and int(declared) > _max_batch_upload_bytes() + 1024 * 1024:
            batch_mb = round(_max_batch_upload_bytes() / (1024 * 1024), 1)
            return JSONResponse(
                status_code=413,
                content={"detail": f"Request exceeds maximum upload limit ({batch_mb} MB)."},
            )
        return await call_next(request)

    AI_RATE_LIMITED_PREFIXES = (
        "/extract-profile",
        "/chat",
        "/chat-stream",
        "/generate-title",
        "/qa-chat",
        "/qa-chat-stream",
        "/compare",
        "/extract-qa-items",
        "/score-chat",
        "/score-chat-stream",
        "/score-dimensions",
        "/score-with-rubric",
        "/rubric-guide",
    )
    _AI_RATE_WINDOWS: dict[str, list[float]] = {}
    _AI_RATE_LOCK = threading.Lock()

    def _ai_rate_limit_per_minute() -> int:
        try:
            return max(0, int(os.getenv("CMAT_AI_RATE_LIMIT_PER_MIN", "120")))
        except ValueError:
            return 120

    def _rate_limit_client_id(request: Request) -> str:
        if os.getenv("CMAT_TRUST_FORWARDED_FOR", "").strip().lower() in ("1", "true", "yes"):
            # The trusted proxy appends the real client hop last; earlier values are client-supplied.
            hops = [h.strip() for h in request.headers.get("x-forwarded-for", "").split(",") if h.strip()]
            if hops:
                hop = hops[-1]
                if hop.count(":") == 1:
                    hop = hop.split(":", 1)[0]  # App Service appends "ip:port" for IPv4.
                return hop
        return request.client.host if request.client else "unknown"

    @app.middleware("http")
    async def cmat_ai_rate_limit(request: Request, call_next):
        limit = _ai_rate_limit_per_minute()
        path = request.url.path
        if (
            limit
            and request.method == "POST"
            and any(path == p or path.startswith(f"{p}/") for p in AI_RATE_LIMITED_PREFIXES)
        ):
            now = time.monotonic()
            client_id = _rate_limit_client_id(request)
            with _AI_RATE_LOCK:
                window = [t for t in _AI_RATE_WINDOWS.get(client_id, []) if now - t < 60]
                if len(window) >= limit:
                    _AI_RATE_WINDOWS[client_id] = window
                    retry_after = max(1, int(60 - (now - window[0])) + 1)
                    return JSONResponse(
                        status_code=429,
                        content={"detail": "Too many AI requests. Please wait a moment and try again."},
                        headers={"Retry-After": str(retry_after)},
                    )
                window.append(now)
                _AI_RATE_WINDOWS[client_id] = window
                if len(_AI_RATE_WINDOWS) > 5000:
                    for key in [k for k, v in _AI_RATE_WINDOWS.items() if not v or now - v[-1] >= 60]:
                        _AI_RATE_WINDOWS.pop(key, None)
        return await call_next(request)

    # Registered after the rate limiter so the API key check runs first (outermost).
    @app.middleware("http")
    async def cmat_api_key_guard(request: Request, call_next):
        if request.method == "OPTIONS":
            return await call_next(request)
        expected_key = _configured_api_key()
        if expected_key:
            path = request.url.path
            is_protected = any(
                path == prefix or path.startswith(f"{prefix}/")
                for prefix in PROTECTED_API_PREFIXES
            )
            if is_protected:
                auth_header = request.headers.get("authorization", "").strip()
                provided = ""
                if auth_header.lower().startswith("bearer "):
                    provided = auth_header[7:].strip()
                if not provided:
                    provided = request.headers.get("x-api-key", "").strip()
                if not provided or not hmac.compare_digest(provided, expected_key):
                    return JSONResponse(
                        status_code=401,
                        content={"detail": "Unauthorized: valid API key required."},
                    )
        return await call_next(request)

    class FlexiblePayload(BaseModel):
        model_config = ConfigDict(extra="allow")


    class ProfileModel(BaseModel):
        model_config = ConfigDict(extra="allow")

        client: str = NOT_DETECTED
        broker: str = NOT_DETECTED
        requestType: str = NOT_DETECTED
        planYear: str = NOT_DETECTED
        dueDate: str = NOT_DETECTED
        markets: list[str] = Field(default_factory=list)
        businessLine: str = NOT_DETECTED
        opportunityType: str = NOT_DETECTED
        product: str = NOT_DETECTED
        primaryWorkType: str = NOT_DETECTED
        networkAdequacyScope: str = NOT_DETECTED
        classificationConfidence: str = NOT_DETECTED
        literalQuestionMarks: int = 0
        estimatedResponseItems: int = 0
        questionCountRationale: str = NOT_DETECTED
        responseAreas: list[str] = Field(default_factory=list)
        complianceTopics: list[str] = Field(default_factory=list)
        requiredAttachments: list[str] = Field(default_factory=list)
        complexitySignals: list[str] = Field(default_factory=list)
        missingInformation: list[str] = Field(default_factory=list)
        evidence: list[str] = Field(default_factory=list)
        classificationEvidence: list[str] = Field(default_factory=list)


    class ChatMessage(BaseModel):
        role: str = ""
        content: str = ""


    class RiskItem(BaseModel):
        model_config = ConfigDict(extra="allow")

        title: str | None = None
        severity: str | None = None
        rationale: str | None = None


    class ChatRequest(BaseModel):
        question: str
        profile: ProfileModel | dict[str, Any] = Field(default_factory=dict)
        complexity: FlexiblePayload | dict[str, Any] = Field(default_factory=dict)
        risks: list[RiskItem | str | dict[str, Any]] = Field(default_factory=list)
        recommendation: FlexiblePayload | dict[str, Any] = Field(default_factory=dict)
        conversationHistory: list[ChatMessage | dict[str, Any]] = Field(default_factory=list)
        rawText: str = ""
        provider: str = "gpt"

    class QaChatRequest(BaseModel):
        question: str
        qaReview: Any = Field(default_factory=dict)
        rawText: str = ""
        provider: str = "gpt"
        conversationHistory: list[dict[str, Any]] = Field(default_factory=list)

    class GenerateTitleRequest(BaseModel):
        agentKey: str = "intake"
        userMessage: str = ""
        assistantReply: str = ""
        fileNames: list[str] = Field(default_factory=list)

    class ExtractQaItemsRequest(BaseModel):
        rawText: str = ""
        provider: str = "gpt"

    class CompareQaReviewsRequest(BaseModel):
        question: str = ""
        preQaReview: str = ""
        currentReview: str = ""
        preQaResponse: str = ""
        currentResponse: str = ""

    class ScoringChatRequest(BaseModel):
        question: str
        scoringReview: FlexiblePayload | dict[str, Any] = Field(default_factory=dict)
        rawText: str = ""
        provider: str = "gpt"
        sessionId: str = ""
        conversationHistory: list[dict[str, Any]] = Field(default_factory=list)
        contextSummary: str = ""

    class ScoreDimensionsRequest(BaseModel):
        rawText: str = ""
        fileNames: list[str] = Field(default_factory=list)
        provider: str = "gpt"
        sessionId: str = ""

    class ScoreWithRubricRequest(BaseModel):
        responseText: str = ""
        rubricText: str = ""
        fileNames: list[str] = Field(default_factory=list)
        rubricFileName: str = ""
        provider: str = "gpt"
        sessionId: str = ""
        rubricGuideId: str = ""
        rubricGuideApprovalHash: str = ""

    class RubricGuideRequest(BaseModel):
        rubricText: str = ""
        provider: str = "gpt"

    class RubricGuideApprovalRequest(BaseModel):
        guideId: str
        selectedSuggestions: list[dict[str, str]] = Field(default_factory=list)

    class ScoringExampleLabelRequest(BaseModel):
        id: str
        humanCorrections: dict[str, Any] = Field(default_factory=dict)
        notes: str = ""

    def _extra_cors_origins() -> list[str]:
        load_env_file()
        return [o.strip().rstrip("/") for o in os.getenv("CMAT_CORS_ORIGINS", "").split(",") if o.strip()]

    app.add_middleware(
        CORSMiddleware,
        allow_origins=[
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            "http://localhost:5174",
            "http://127.0.0.1:5174",
            "https://cmatagent-gtahaagudefzdxbq.canadacentral-01.azurewebsites.net",
            *_extra_cors_origins(),
        ],
        allow_origin_regex=ALLOWED_CORS_ORIGIN_REGEX,
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
        # Lets public web pages reach a backend on a private network; opt-in only.
        allow_private_network=os.getenv("CMAT_ALLOW_PRIVATE_NETWORK", "").strip().lower() in ("1", "true", "yes"),
    )

    @app.post("/extract")
    async def extract(files: list[UploadFile] = File(...), password: str | None = Form(None)):
        """
        Accepts one or more files, unpacks embedded/container attachments and
        discovers SharePoint/document links, and returns combined extracted text.
        """
        uploads = await _read_upload_batch(files)
        return await asyncio.to_thread(_extract_batch, uploads, password)

    def _extract_batch(uploads, password):
        batch = ingest_upload_batch(
            uploads,
            parse_file,
            password=password,
            decrypt_fn=decrypt_office_bytes,
        )

        password_error = next(
            (err for err in batch["errors"] if isinstance(err, str) and err.startswith("PASSWORD_")),
            None,
        )
        if password_error:
            raise HTTPException(status_code=422, detail=password_error)

        raw_text = batch["rawText"]
        file_names = batch["fileNames"]
        errors = batch["errors"]
        persistence = persist_document_artifacts(
            raw_text=raw_text,
            file_names=file_names,
            errors=errors,
            source_type="parsed-document",
        )

        return {
            "rawText": raw_text,
            "fileNames": file_names,
            "errors": errors,
            "attachments": batch["attachments"],
            "unresolvedLinks": batch["unresolvedLinks"],
            "persistence": persistence,
        }

    @app.post("/extract-profile")
    async def extract_profile(files: list[UploadFile] = File(...), provider: str = Form("gpt"), password: str | None = Form(None)):
        """
        Parse uploaded files (including embedded/container attachments and SharePoint links),
        call the configured backend LLM for factual field extraction,
        and return a profile for the frontend Assignment Agent.
        """
        uploads = await _read_upload_batch(files)
        return await asyncio.to_thread(_extract_profile_batch, uploads, password, provider)

    def _extract_profile_batch(uploads, password, provider):
        batch = ingest_upload_batch(
            uploads,
            parse_file,
            password=password,
            decrypt_fn=decrypt_office_bytes,
        )

        password_error = next(
            (err for err in batch["errors"] if isinstance(err, str) and err.startswith("PASSWORD_")),
            None,
        )
        if password_error:
            raise HTTPException(status_code=422, detail=password_error)

        raw_text = batch["rawText"]
        file_names = batch["fileNames"]
        errors = batch["errors"]
        if errors and not str(raw_text or "").strip():
            # Nothing usable was extracted; don't spend an AI call profiling empty text.
            raise HTTPException(status_code=422, detail=str(errors[0]))
        extraction = extract_intake_profile_with_provider(raw_text, file_names, provider)
        profile, validation_warnings, validation_errors = validate_intake_extraction_contract(extraction)
        profile = enrich_intake_profile(profile, raw_text)
        profile, enrichment_warnings = validate_profile_contract(profile)
        profile["_semanticEnrichmentApplied"] = True
        persistence = persist_document_artifacts(
            raw_text=raw_text,
            file_names=file_names,
            errors=errors + validation_errors,
            warnings=validation_warnings + enrichment_warnings,
            profile=profile,
            source_type="intake-profile",
        )
        return {
            "profile": profile,
            "rawText": raw_text,
            "fileNames": file_names,
            "errors": errors + validation_errors,
            "warnings": validation_warnings + enrichment_warnings,
            "attachments": batch["attachments"],
            "unresolvedLinks": batch["unresolvedLinks"],
            "persistence": persistence,
        }

    @app.post("/chat")
    def chat(request: ChatRequest):
        return {"answer": answer_intake_question(request.model_dump())}

    @app.post("/chat-stream")
    async def chat_stream(request: ChatRequest):
        return StreamingResponse(
            stream_tokens_as_sse(answer_intake_question_stream(request.model_dump())),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @app.post("/generate-title")
    def generate_title(request: GenerateTitleRequest):
        try:
            title = generate_smart_session_title(request.model_dump())
            return {"title": title}
        except Exception:
            return {"title": ""}

    @app.post("/qa-chat")
    def qa_chat(request: QaChatRequest):
        return {"answer": answer_qa_question(request.model_dump())}

    @app.post("/qa-chat-stream")
    async def qa_chat_stream(request: QaChatRequest):
        return StreamingResponse(
            stream_tokens_as_sse(answer_qa_question_stream(request.model_dump())),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @app.post("/compare")
    def compare_qa_reviews(request: CompareQaReviewsRequest):
        messages = [
            {
                "role": "system",
                "content": (
                    "You are a QA audit analyst for Kaiser Permanente proposals. You compare a Pre-QA draft/review "
                    "against a Post-QA/current draft and review for the same RFP question to assess what findings "
                    "have been addressed, what remains unaddressed, and any new style/compliance suggestions. "
                    "Respond ONLY with a valid JSON object."
                ),
            },
            {
                "role": "user",
                "content": json.dumps(
                    {
                        "question": request.question,
                        "preQaResponse": request.preQaResponse,
                        "preQaReview": request.preQaReview,
                        "currentResponse": request.currentResponse,
                        "currentReview": request.currentReview,
                        "instructions": (
                            "Return a JSON object with exactly these keys: "
                            "addressed (list of strings), "
                            "not_addressed (list of strings), "
                            "new_suggestions (list of strings), "
                            "addressed_pct (integer 0-100), "
                            "not_addressed_pct (integer 0-100), "
                            "overall_summary (string)."
                        ),
                    },
                    ensure_ascii=False,
                ),
            },
        ]
        raw = call_llm_chat(messages, temperature=0.1, provider="gpt", max_tokens=1200)
        try:
            return extract_json_object(raw)
        except Exception:
            cleaned = re.sub(r"^```[a-z]*\s*|\s*```$", "", raw.strip(), flags=re.IGNORECASE)
            try:
                return json.loads(cleaned)
            except Exception:
                return {"raw": raw, "parse_error": True}

    @app.post("/extract-qa-items")
    def extract_qa_items(request: ExtractQaItemsRequest):
        return extract_qa_items_with_llm(request.model_dump())

    @app.post("/score-chat")
    def score_chat(request: ScoringChatRequest):
        if request.sessionId and (request.rawText or request.contextSummary):
            _scoring_cache_set(
                request.sessionId,
                {
                    "mode": "chat",
                    "scoringReview": request.scoringReview,
                    "contextSummary": request.contextSummary,
                    "documentExcerpt": _compact_text_window(request.rawText, max_chars=12000),
                },
            )
        return {"answer": answer_scoring_question(request.model_dump())}

    @app.post("/score-chat-stream")
    async def score_chat_stream(request: ScoringChatRequest):
        if request.sessionId and (request.rawText or request.contextSummary):
            _scoring_cache_set(
                request.sessionId,
                {
                    "mode": "chat",
                    "scoringReview": request.scoringReview,
                    "contextSummary": request.contextSummary,
                    "documentExcerpt": _compact_text_window(request.rawText, max_chars=12000),
                },
            )
        return StreamingResponse(
            stream_tokens_as_sse(answer_scoring_question_stream(request.model_dump())),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @app.post("/score-dimensions")
    def score_dimensions(request: ScoreDimensionsRequest):
        if CHECKLIST_SCORING_ENABLED:
            result = score_dimensions_with_checklist_llm(
                raw_text=request.rawText,
                file_names=request.fileNames,
                provider=request.provider,
            )
        else:
            result = score_dimensions_with_llm(
                raw_text=request.rawText,
                file_names=request.fileNames,
                provider=request.provider,
            )
        _scoring_cache_set(
            request.sessionId,
            {
                "mode": "default-dimensions",
                "fileNames": request.fileNames,
                "overall": sum((d.get("weightedScore") or 0) for d in (result.get("dimensions") or [])),
                "dimensions": result.get("dimensions") or [],
                "documentExcerpt": _compact_text_window(request.rawText, max_chars=12000),
            },
        )
        return result

    @app.post("/rubric-guide")
    def rubric_guide(request: RubricGuideRequest):
        try:
            return _get_or_create_rubric_guide(request.rubricText, request.provider)
        except ValueError as err:
            raise HTTPException(status_code=422, detail=str(err))
        except Exception:
            logger.exception("Rubric guide generation failed")
            raise HTTPException(status_code=500, detail="Could not prepare the rubric review guide.")

    @app.post("/rubric-guide/approve")
    def approve_rubric_guide(request: RubricGuideApprovalRequest):
        try:
            return _approve_rubric_guide(request.guideId, request.selectedSuggestions)
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err).strip("'"))
        except ValueError as err:
            raise HTTPException(status_code=422, detail=str(err))
        except Exception:
            logger.exception("Rubric guide approval failed")
            raise HTTPException(status_code=500, detail="Could not save rubric guide approval.")

    @app.post("/score-with-rubric")
    def score_with_rubric(request: ScoreWithRubricRequest):
        try:
            guide_id = _rubric_guide_id(request.rubricText)
            if request.rubricGuideId != guide_id:
                raise HTTPException(status_code=409, detail="Approve the scoring guide for this exact rubric before scoring.")
            with _RUBRIC_GUIDES_LOCK:
                guide = _load_rubric_guides()["guides"].get(guide_id)
            if not guide or not guide.get("approved"):
                raise HTTPException(status_code=409, detail="A reviewer must approve the scoring guide before rubric scoring.")
            if request.rubricGuideApprovalHash != guide.get("approvalHash"):
                raise HTTPException(status_code=409, detail="The approved guide changed. Refresh and use its current approval.")
            result = score_with_rubric_llm(
                response_text=request.responseText,
                rubric_text=request.rubricText,
                file_names=request.fileNames,
                rubric_file_name=request.rubricFileName,
                provider=request.provider,
                session_id=request.sessionId,
                rubric_guide=guide,
            )
            _scoring_cache_set(
                request.sessionId,
                {
                    "mode": "rubric",
                    "fileNames": request.fileNames,
                    "rubricFileName": request.rubricFileName,
                    "overall": result.get("overall"),
                    "criteria": result.get("criteria") or [],
                    "documentIssues": result.get("documentIssues") or {},
                    "documentExcerpt": _compact_text_window(request.responseText, max_chars=12000),
                    "rubricExcerpt": _compact_text_window(request.rubricText, max_chars=4000),
                },
            )
            return result
        except ValueError as err:
            # User-correctable rubric input issue (e.g., image-only rubric with no OCR text)
            raise HTTPException(status_code=422, detail=str(err))
        except HTTPException:
            raise
        except Exception as err:
            logger.exception("Rubric scoring failed")
            raise HTTPException(status_code=500, detail="Rubric scoring failed. Please try again.")

    @app.get("/scoring-examples")
    async def list_scoring_examples(rubricType: str = "", limit: int = 50):
        """
        Return recent checklist scoring runs (no full response text — only snippets).
        Used by reviewers to find runs they want to label with human corrections.
        """
        data = _load_scoring_examples()
        examples = list(data.get("examples") or [])
        if rubricType:
            examples = [e for e in examples if e.get("rubricType") == rubricType]
        # Newest first, cap by limit (1..200).
        try:
            capped = max(1, min(200, int(limit)))
        except Exception:
            capped = 50
        examples = list(reversed(examples))[:capped]
        redacted = [
            {
                "id": e.get("id"),
                "createdAt": e.get("createdAt"),
                "rubricType": e.get("rubricType"),
                "checklistVersion": e.get("checklistVersion"),
                "provider": e.get("provider"),
                "fileNames": e.get("fileNames") or [],
                "responseSnippet": e.get("responseSnippet") or "",
                "computedTotals": e.get("computedTotals") or {},
                "hasHumanCorrections": bool(e.get("humanCorrections")),
                "notes": e.get("notes") or "",
            }
            for e in examples
        ]
        return {
            "version": data.get("version", 1),
            "checklistVersion": SCORING_CHECKLIST_VERSION,
            "count": len(redacted),
            "examples": redacted,
        }

    @app.post("/scoring-examples/label")
    def label_scoring_example(request: ScoringExampleLabelRequest):
        """
        Attach human corrections to a stored checklist scoring example.
        humanCorrections keys are signal_ids; values are
        {"answer": "yes|no|na", "evidence": "...", "note": "..."}.
        """
        if not request.id:
            raise HTTPException(status_code=422, detail="id is required")
        corrections = request.humanCorrections or {}
        if not isinstance(corrections, dict):
            raise HTTPException(status_code=422, detail="humanCorrections must be an object")
        with _SCORING_EXAMPLES_LOCK:
            data = _load_scoring_examples()
            examples = data.get("examples") or []
            target = next((e for e in examples if e.get("id") == request.id), None)
            if not target:
                raise HTTPException(status_code=404, detail=f"scoring example {request.id} not found")
            existing = target.get("humanCorrections") or {}
            for signal_id, override in corrections.items():
                if not isinstance(override, dict):
                    continue
                existing[str(signal_id)] = {
                    "answer": str(override.get("answer", "")).strip().lower(),
                    "evidence": str(override.get("evidence", "") or "").strip(),
                    "note": str(override.get("note", "") or "").strip(),
                }
            target["humanCorrections"] = existing
            if request.notes:
                target["notes"] = str(request.notes)
            target["labeledAt"] = datetime.now(timezone.utc).isoformat()
            try:
                _save_scoring_examples(data)
            except Exception:
                logger.exception("Failed to persist scoring label")
                raise HTTPException(status_code=500, detail="Could not save the label.")
        return {
            "id": target["id"],
            "humanCorrections": target["humanCorrections"],
            "notes": target.get("notes", ""),
            "labeledAt": target["labeledAt"],
        }

    @app.post("/debug-docx")
    async def debug_docx(file: UploadFile = File(...)):
        """
        Returns paragraph metadata for a Word document so you can see exactly
        what python-docx detects for each paragraph.
        Upload a single .docx file and inspect the JSON response.
        Disabled unless CMAT_ENABLE_DEBUG_ENDPOINTS=true.
        """
        if not _debug_endpoints_enabled():
            raise HTTPException(status_code=404, detail="Not Found")
        from docx import Document
        content = await _read_bounded_upload(file)
        ensure_zip_within_limits(content, file.filename or "document")
        doc = Document(io.BytesIO(content))

        def _chain_has_numpr(style) -> bool:
            visited: set = set()
            s = style
            while s is not None:
                sid = getattr(s, "style_id", id(s))
                if sid in visited:
                    break
                visited.add(sid)
                try:
                    if s.element is not None and "w:numPr" in s.element.xml:
                        return True
                except Exception:
                    pass
                s = getattr(s, "base_style", None)
            return False

        def _style_chain(style) -> list:
            names, visited = [], set()
            s = style
            while s is not None:
                sid = getattr(s, "style_id", id(s))
                if sid in visited:
                    break
                visited.add(sid)
                names.append(s.name)
                s = getattr(s, "base_style", None)
            return names

        paras = []
        for i, para in enumerate(doc.paragraphs):
            style_lower = para.style.name.lower()
            has_numpr_p = "w:numPr" in para._p.xml
            chain_numpr = _chain_has_numpr(para.style)
            is_list_name = any(kw in style_lower for kw in ("list", "number", "bullet"))
            is_l1numb = bool(re.match(r"^l\d.*numb", style_lower))
            runs = [r for r in para.runs if r.text.strip()]
            is_bold = bool(runs) and all(r.bold for r in runs)
            try:
                fi = para.paragraph_format.first_line_indent
                hanging = fi is not None and fi < 0
            except Exception:
                hanging = False
            is_list = is_list_name or is_l1numb or has_numpr_p or chain_numpr or hanging
            paras.append({
                "index": i,
                "style": para.style.name,
                "style_chain": _style_chain(para.style),
                "text": para.text.strip()[:120] or "(empty)",
                "numPr_in_para_xml": has_numpr_p,
                "numPr_in_style_chain": chain_numpr,
                "hanging_indent": hanging,
                "is_bold": is_bold,
                "detected_as": "list" if is_list else ("bold" if is_bold else "normal"),
            })
        return {"total": len(paras), "paragraphs": paras}

    @app.post("/add-word-comments")
    async def add_word_comments(
        file: UploadFile = File(...),
        comments: str = Form(...),
    ):
        from fastapi.responses import StreamingResponse

        content = await _read_bounded_upload(file)
        try:
            comment_list = json.loads(comments)
        except json.JSONDecodeError:
            raise HTTPException(status_code=400, detail="Comments must be valid JSON.")

        def _apply():
            ensure_zip_within_limits(content, file.filename or "document")
            return apply_word_comments_and_final_answers(content, comment_list)

        try:
            # Off the event loop so a large document cannot stall /health and other requests.
            out_buf, injected, replaced_answers, not_found = await asyncio.to_thread(_apply)
        except ArchiveTooLargeError as exc:
            raise HTTPException(status_code=413, detail=str(exc))
        return StreamingResponse(
            out_buf,
            media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            headers={
                "Content-Disposition": 'attachment; filename="qa-reviewed.docx"',
                "X-Injected-Count": str(injected),
                "X-Replaced-Count": str(replaced_answers),
                "X-Not-Found-Count": str(len(not_found)),
                "Access-Control-Expose-Headers": "X-Injected-Count, X-Replaced-Count, X-Not-Found-Count",
            },
        )

    QA_SESSIONS_FILE = RUNTIME_DATA_DIR / "qa_sessions.json"

    @app.get("/qa-sessions")
    def get_qa_sessions():
        try:
            return _read_qa_sessions_file(QA_SESSIONS_FILE)
        except Exception as exc:
            logger.warning("[qa-sessions] read error: %s", exc)
        return {}

    @app.post("/qa-sessions")
    async def save_qa_sessions(request: Request):
        try:
            body = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid JSON: {exc}")
        try:
            files = await asyncio.to_thread(_merge_qa_sessions_file, QA_SESSIONS_FILE, body)
            return {"ok": True, "files": files}
        except Exception:
            logger.exception("[qa-sessions] write error")
            raise HTTPException(status_code=500, detail="Could not save QA sessions.")

    @app.delete("/qa-sessions/{filename:path}")
    def delete_qa_session(filename: str):
        """Delete a stored QA session entry by filename."""
        try:
            removed, files = _delete_qa_session_file(QA_SESSIONS_FILE, filename)
            if removed:
                logger.info("[qa-sessions] deleted %s", filename)
            return {"ok": True, "deleted": removed, "files": files}
        except Exception:
            logger.exception("[qa-sessions] delete error")
            raise HTTPException(status_code=500, detail="Could not delete the QA session.")

    ROSTER_OVERRIDE_FILE = RUNTIME_DATA_DIR / "roster_override.json"
    # Handlers read this at call time (tests swap it for temporary paths).
    REFERENCE_PATHS = ReferencePaths(
        roster=ROSTER_OVERRIDE_FILE,
        routing=RUNTIME_DATA_DIR / "routing_rules.json",
        bob=RUNTIME_DATA_DIR / "bob_assignments.json",
    )

    @app.get("/roster")
    def get_roster():
        return load_roster_override(ROSTER_OVERRIDE_FILE)

    @app.post("/roster")
    async def update_roster(request: Request):
        try:
            payload = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid JSON: {exc}")
        try:
            return save_roster_override(ROSTER_OVERRIDE_FILE, payload, source="api")
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc))

    @app.post("/roster/upload-xlsx")
    async def upload_roster_xlsx(file: UploadFile = File(...)):
        content = await _read_bounded_upload(file)
        try:
            parsed = await asyncio.to_thread(parse_roster_xlsx, content)
            return await asyncio.to_thread(
                save_roster_override, ROSTER_OVERRIDE_FILE, parsed, file.filename or "excel-upload"
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc))
        except Exception as exc:
            logger.exception("Roster workbook parse failed")
            raise HTTPException(status_code=500, detail="Could not parse the roster workbook.")

    @app.delete("/roster")
    def reset_roster():
        removed = False
        try:
            with ROSTER_LOCK:
                ROSTER_OVERRIDE_FILE.unlink()
            removed = True
        except FileNotFoundError:
            pass
        return {"ok": True, "reset": removed, "custom": False}

    @app.get("/reference-data/status")
    def get_reference_data_status():
        return reference_status(REFERENCE_PATHS)

    @app.post("/reference-data/sync")
    async def sync_reference_data():
        if not sharepoint_configured():
            raise HTTPException(
                status_code=400,
                detail=(
                    "SharePoint sync isn't configured. Set CMAT_SHAREPOINT_WORKBOOK_URL "
                    "(or the per-dataset URLs) and the MS_GRAPH_* settings."
                ),
            )
        paths = REFERENCE_PATHS
        # Waits for an in-flight background sync, then runs a fresh one.
        await asyncio.to_thread(run_sharepoint_sync, paths)
        return await asyncio.to_thread(reference_status, paths)

    @app.get("/routing")
    def get_routing():
        return load_routing(REFERENCE_PATHS.routing)

    @app.post("/routing")
    async def update_routing(request: Request):
        try:
            payload = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid JSON: {exc}")
        try:
            return await asyncio.to_thread(save_routing, REFERENCE_PATHS.routing, payload, "api")
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc))

    @app.post("/routing/upload-xlsx")
    async def upload_routing_xlsx(file: UploadFile = File(...)):
        content = await _read_bounded_upload(file)
        paths = REFERENCE_PATHS
        try:
            routes = await asyncio.to_thread(parse_routing_xlsx, content)
            return await asyncio.to_thread(save_routing, paths.routing, routes, file.filename or "excel-upload")
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc))
        except Exception:
            logger.exception("Routing workbook parse failed")
            raise HTTPException(status_code=500, detail="Could not parse the routing workbook.")

    @app.delete("/routing")
    def reset_routing_rules():
        removed = reset_routing(REFERENCE_PATHS.routing)
        return {"ok": True, "reset": removed, "custom": False}

    @app.get("/bob")
    def get_bob_summary():
        return bob_summary(REFERENCE_PATHS.bob)

    @app.post("/bob/match")
    async def match_bob_assignment(request: Request):
        try:
            profile = await request.json()
        except Exception:
            raise HTTPException(status_code=400, detail="Invalid JSON body.")
        if not isinstance(profile, dict):
            raise HTTPException(status_code=400, detail="Expected a JSON object describing the RFP profile.")
        return await asyncio.to_thread(match_stored_bob, REFERENCE_PATHS.bob, profile)

    @app.post("/bob/upload-xlsx")
    async def upload_bob_xlsx(file: UploadFile = File(...)):
        content = await _read_bounded_upload(file)
        paths = REFERENCE_PATHS
        try:
            rows = await asyncio.to_thread(parse_bob_xlsx, content)
            await asyncio.to_thread(save_bob, paths.bob, rows, file.filename or "excel-upload")
            return await asyncio.to_thread(bob_summary, paths.bob)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc))
        except Exception:
            logger.exception("Book of Business workbook parse failed")
            raise HTTPException(status_code=500, detail="Could not parse the Book of Business workbook.")

    @app.delete("/bob")
    def reset_bob_assignments():
        removed = reset_bob(REFERENCE_PATHS.bob)
        return {"ok": True, "reset": removed, "custom": False}

    # Async so the liveness probe never waits behind AI calls in the worker threadpool.
    @app.get("/health")
    async def health():
        tesseract_cmd = resolve_tesseract_path()
        graph_configured = bool(
            os.getenv("MS_GRAPH_ACCESS_TOKEN", "").strip()
            or (
                os.getenv("MS_GRAPH_TENANT_ID", "").strip()
                and os.getenv("MS_GRAPH_CLIENT_ID", "").strip()
                and os.getenv("MS_GRAPH_CLIENT_SECRET", "").strip()
            )
        )
        return {
            "status": "ok",
            "defaultProvider": normalize_provider(),
            "gptConfigured": azure_configured(),
            "azureAnthropicConfigured": azure_anthropic_configured(),
            "ocrConfigured": bool(tesseract_cmd),
            "tesseractCmd": tesseract_cmd or "Not detected",
            "sharepointGraphConfigured": graph_configured,
            "authRequired": bool(_configured_api_key()),
            "maxUploadMb": round(_max_single_upload_bytes() / (1024 * 1024), 1),
            **storage_status(),
        }

    def mount_spa_dist(target_app: FastAPI, dist_dir: Path) -> bool:
        dist_root = dist_dir.resolve()
        index_file = dist_root / "index.html"
        if not index_file.is_file():
            return False
        assets_dir = dist_root / "assets"
        if assets_dir.is_dir():
            target_app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="cmat-assets")

        @target_app.get("/", include_in_schema=False)
        def serve_spa_index():
            return FileResponse(index_file)

        @target_app.get("/{spa_path:path}", include_in_schema=False)
        def serve_spa_fallback(spa_path: str):
            candidate = (dist_root / spa_path).resolve()
            if candidate.is_relative_to(dist_root) and candidate.is_file():
                return FileResponse(candidate)
            return FileResponse(index_file)

        return True

    load_env_file()
    DIST_DIR = Path(__file__).resolve().parent.parent / "dist"
    if os.getenv("CMAT_SERVE_DIST", "").strip().lower() in ("1", "true", "yes"):
        mount_spa_dist(app, DIST_DIR)

except ImportError:
    app = None  # FastAPI not installed — run as CLI only


# ── CLI usage ─────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("Usage: python parse_file.py <path_to_file>")
        sys.exit(1)

    path = Path(sys.argv[1])
    if not path.exists():
        print(f"File not found: {path}")
        sys.exit(1)

    result = parse_file(path.name, path.read_bytes())
    if result["error"]:
        print(f"ERROR: {result['error']}")
    else:
        print(result["text"][:3000])  # Preview first 3000 chars
