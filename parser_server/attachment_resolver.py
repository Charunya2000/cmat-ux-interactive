"""
Attachment & SharePoint Link Resolver for CMAT Parser Server.

Handles:
1. Container unpacking: .zip, .msg (Outlook CFBF), .eml (MIME), Office embeddings
   (word/embeddings/*, xl/embeddings/*, ppt/embeddings/*, including OLE1 Package streams).
2. Hidden & inline hyperlink extraction from DOCX, XLSX/XLSM, PDF, and text/emails.
3. SharePoint / OneDrive link detection, companion-file matching across uploaded files,
   and optional Microsoft Graph API resolution (/shares/u!.../driveItem/content) with
   strict SSRF domain allowlisting.
4. Smart tabular summarization so huge attached spreadsheets do not blow out LLM context.
"""

from __future__ import annotations

import base64
import email
from email import policy
import hashlib
import copy
import hashlib
import io
import json
import os
import re
import struct
import threading
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path
from typing import Any, Callable

MAX_ATTACHMENT_DEPTH = 3
MAX_ATTACHMENTS_PER_BATCH = 25
MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024  # 25 MB per child file
MAX_INLINE_ATTACHMENT_CHARS = 18000
MAX_ZIP_DECOMPRESSED_BYTES = 200 * 1024 * 1024
MAX_ZIP_COMPRESSION_RATIO = 100
ZIP_RATIO_CHECK_MIN_BYTES = 50 * 1024 * 1024
MAX_BATCH_EXPANDED_BYTES = 300 * 1024 * 1024


class ArchiveTooLargeError(ValueError):
    pass


def ensure_zip_within_limits(file_bytes: bytes, label: str = "file") -> None:
    """Reject ZIP-based files (docx/xlsx/pptx/zip) that would expand to an unsafe size."""
    digest = hashlib.sha256(file_bytes).digest()
    with _ZIP_VERIFIED_LOCK:
        if digest in _ZIP_VERIFIED:
            return  # Same archive already inflated and passed (parser, link and embed stages reuse it).
    _check_zip_within_limits(file_bytes, label)
    with _ZIP_VERIFIED_LOCK:
        _ZIP_VERIFIED[digest] = None
        while len(_ZIP_VERIFIED) > 256:
            _ZIP_VERIFIED.pop(next(iter(_ZIP_VERIFIED)))


_ZIP_VERIFIED: dict[bytes, None] = {}
_ZIP_VERIFIED_LOCK = threading.Lock()


def _check_zip_within_limits(file_bytes: bytes, label: str) -> None:
    try:
        zf = zipfile.ZipFile(io.BytesIO(file_bytes))
    except (zipfile.BadZipFile, OSError, ValueError):
        return  # Not a ZIP; the format-specific parser reports its own error.
    too_large = ArchiveTooLargeError(
        f"'{label}' expands to more than the allowed size and was not processed."
    )
    with zf:
        infos = zf.infolist()
        compressed = sum(max(0, info.compress_size) for info in infos) or 1
        total = 0
        for info in infos:
            if info.flag_bits & 0x1 or info.is_dir():
                continue  # Encrypted members cannot be inflated here; parsers reject them later.
            if info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                raise ArchiveTooLargeError(
                    f"'{label}' uses an unsupported compression method and was not processed."
                )
            actual = _inflated_member_size(zf, info, MAX_ZIP_DECOMPRESSED_BYTES - total)
            # Header sizes are attacker-controlled; zipfile would inflate past them in memory.
            if actual > info.file_size:
                raise too_large
            total += actual
            if total > MAX_ZIP_DECOMPRESSED_BYTES:
                raise too_large
    if total > ZIP_RATIO_CHECK_MIN_BYTES and total / compressed > MAX_ZIP_COMPRESSION_RATIO:
        raise too_large


_ZIP_SCAN_CHUNK = 1024 * 1024


def _inflated_member_size(zf: zipfile.ZipFile, info: zipfile.ZipInfo, cap: int) -> int:
    """Stream-inflate one member in bounded chunks and return its real size (stops just past cap)."""
    probe = copy.copy(info)
    probe.file_size = max(0, cap) + 1
    try:
        del probe.CRC  # Skip CRC checks so the final chunk is still counted.
    except AttributeError:
        pass
    size = 0
    try:
        with zf.open(probe) as handle:
            while True:
                chunk = handle.read(_ZIP_SCAN_CHUNK)
                if not chunk:
                    break
                size += len(chunk)
                if size > cap or size > info.file_size:
                    break
    except (zipfile.BadZipFile, OSError, RuntimeError, ValueError, EOFError):
        # CRC/format errors surface from the real parser; only the size matters here.
        pass
    return size


def graph_link_fetch_enabled() -> bool:
    # Off by default: app-only Graph tokens can read files the uploader may not have access to.
    return os.getenv("CMAT_ENABLE_GRAPH_LINK_FETCH", "").strip().lower() in ("1", "true", "yes")

SUPPORTED_PARSE_EXTS = {
    ".pdf", ".docx", ".doc", ".pptx", ".xlsx", ".xls", ".xlsm",
    ".csv", ".txt", ".md", ".msg", ".eml", ".zip",
    ".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".webp", ".gif",
}

DOC_LINK_EXT_RE = re.compile(
    r"\.(?:pdf|docx?|pptx?|xlsx?|xlsm|csv|zip|msg)(?:$|[?#&])",
    re.IGNORECASE,
)

RAW_URL_RE = re.compile(r"https?://[^\s<>\"')\]]+", re.IGNORECASE)


def _norm_match_stem(name: str) -> str:
    base = Path(urllib.parse.unquote(str(name or ""))).name
    stem = re.sub(r"\.[A-Za-z0-9]{1,6}$", "", base)
    return re.sub(r"[^a-z0-9]+", " ", stem.lower()).strip()


def is_sharepoint_or_onedrive_url(url: str) -> bool:
    try:
        host = (urllib.parse.urlparse(url).hostname or "").lower()
    except Exception:
        return False
    if not host:
        return False
    allowed_extra = [
        h.strip().lower()
        for h in os.getenv("SHAREPOINT_ALLOWED_HOSTS", "").split(",")
        if h.strip()
    ]
    if any(host == extra or host.endswith(f".{extra}") for extra in allowed_extra):
        return True
    return (
        host.endswith(".sharepoint.com")
        or host == "sharepoint.com"
        or host.endswith(".1drv.ms")
        or host == "1drv.ms"
        or host.endswith(".onedrive.live.com")
    )


def is_document_link(url: str) -> bool:
    if not url or not url.lower().startswith(("http://", "https://")):
        return False
    if is_sharepoint_or_onedrive_url(url):
        return True
    return bool(DOC_LINK_EXT_RE.search(url))


def guess_display_name_from_link(url: str, anchor_text: str = "") -> str:
    try:
        parsed = urllib.parse.urlparse(url)
        query = urllib.parse.parse_qs(parsed.query)
        for key in ("file", "filename", "id", "sourcedoc"):
            vals = query.get(key)
            if vals and vals[0]:
                candidate = Path(urllib.parse.unquote(vals[0])).name
                if candidate and not candidate.startswith("{"):
                    return candidate
        segments = [urllib.parse.unquote(seg) for seg in parsed.path.split("/") if seg]
        for seg in reversed(segments):
            if re.search(r"\.[A-Za-z0-9]{2,5}$", seg) and not seg.lower().endswith(".aspx"):
                return seg
    except Exception:
        pass
    clean_anchor = re.sub(r"\s+", " ", str(anchor_text or "")).strip()
    if clean_anchor and not clean_anchor.lower().startswith("http") and len(clean_anchor) <= 80:
        return clean_anchor
    try:
        parsed = urllib.parse.urlparse(url)
        tail = urllib.parse.unquote(parsed.path.rstrip("/").split("/")[-1] or "")
        if tail and tail.lower() not in ("", "guestaccess.aspx", "doc.aspx", "redir.aspx"):
            return tail[:72]
        return parsed.hostname or "Linked Document"
    except Exception:
        return "Linked Document"


# ── Hyperlink Extractors ─────────────────────────────────────────────────────

def extract_docx_links(file_bytes: bytes, parent_name: str) -> list[dict[str, Any]]:
    links: list[dict[str, Any]] = []
    try:
        from lxml import etree

        WNS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
        RNS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
        REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"

        with zipfile.ZipFile(io.BytesIO(file_bytes)) as zf:
            names = set(zf.namelist())
            if "word/document.xml" not in names:
                return []
            ensure_zip_within_limits(file_bytes, parent_name)
            rels_map: dict[str, str] = {}
            if "word/_rels/document.xml.rels" in names:
                rels_tree = etree.fromstring(zf.read("word/_rels/document.xml.rels"))
                for rel in rels_tree.findall(f"{{{REL_NS}}}Relationship"):
                    rid = rel.get("Id") or ""
                    target = rel.get("Target") or ""
                    mode = (rel.get("TargetMode") or "").lower()
                    if rid and target and (mode == "external" or target.lower().startswith(("http://", "https://"))):
                        rels_map[rid] = target

            doc_tree = etree.fromstring(zf.read("word/document.xml"))
            ns = {"w": WNS}
            for para in doc_tree.findall(".//w:p", ns):
                para_text = re.sub(r"\s+", " ", "".join((t.text or "") for t in para.findall(".//w:t", ns))).strip()
                for hl in para.findall(".//w:hyperlink", ns):
                    rid = hl.get(f"{{{RNS}}}id") or ""
                    url = rels_map.get(rid, "")
                    if not url or not is_document_link(url):
                        continue
                    anchor = re.sub(r"\s+", " ", "".join((t.text or "") for t in hl.findall(".//w:t", ns))).strip()
                    links.append({
                        "url": url,
                        "anchorText": anchor or guess_display_name_from_link(url),
                        "displayName": guess_display_name_from_link(url, anchor),
                        "parentFile": parent_name,
                        "context": para_text[:180],
                        "isSharePoint": is_sharepoint_or_onedrive_url(url),
                    })
    except Exception:
        pass
    return links


def extract_xlsx_links(file_bytes: bytes, parent_name: str) -> list[dict[str, Any]]:
    links: list[dict[str, Any]] = []
    hyperlink_formula_re = re.compile(r'=HYPERLINK\(\s*"([^"]+)"(?:\s*,\s*"([^"]*)")?\s*\)', re.IGNORECASE)
    try:
        import openpyxl

        ensure_zip_within_limits(file_bytes, parent_name)
        wb = openpyxl.load_workbook(io.BytesIO(file_bytes), data_only=False)
        for sheet in wb.worksheets:
            for row in sheet.iter_rows(max_row=2000, max_col=40):
                row_preview = ""
                for cell in row:
                    url = ""
                    anchor = ""
                    if cell.hyperlink and cell.hyperlink.target:
                        url = str(cell.hyperlink.target).strip()
                        anchor = str(cell.value or "").strip()
                    elif isinstance(cell.value, str) and cell.value.upper().startswith("=HYPERLINK"):
                        m = hyperlink_formula_re.match(cell.value.strip())
                        if m:
                            url = m.group(1).strip()
                            anchor = (m.group(2) or "").strip()
                    if url and is_document_link(url):
                        if not row_preview:
                            vals = [str(c.value).strip() for c in row[:6] if c.value is not None and not str(c.value).startswith("=")]
                            row_preview = f"[{sheet.title}] " + " | ".join(vals)[:150]
                        links.append({
                            "url": url,
                            "anchorText": anchor or guess_display_name_from_link(url),
                            "displayName": guess_display_name_from_link(url, anchor),
                            "parentFile": parent_name,
                            "context": row_preview,
                            "isSharePoint": is_sharepoint_or_onedrive_url(url),
                        })
        wb.close()
    except Exception:
        pass
    return links


def extract_pdf_links(file_bytes: bytes, parent_name: str) -> list[dict[str, Any]]:
    links: list[dict[str, Any]] = []
    try:
        import pdfplumber

        with pdfplumber.open(io.BytesIO(file_bytes)) as pdf:
            for page_idx, page in enumerate(pdf.pages):
                for hl in (page.hyperlinks or []):
                    url = str(hl.get("uri") or "").strip()
                    if url and is_document_link(url):
                        links.append({
                            "url": url,
                            "anchorText": guess_display_name_from_link(url),
                            "displayName": guess_display_name_from_link(url),
                            "parentFile": parent_name,
                            "context": f"Page {page_idx + 1}",
                            "isSharePoint": is_sharepoint_or_onedrive_url(url),
                        })
    except Exception:
        pass
    return links


def extract_text_links(text: str, parent_name: str) -> list[dict[str, Any]]:
    links: list[dict[str, Any]] = []
    for match in RAW_URL_RE.finditer(text or ""):
        url = match.group(0).rstrip(".,;)")
        if not is_document_link(url):
            continue
        start = max(0, match.start() - 60)
        end = min(len(text), match.end() + 60)
        snippet = re.sub(r"\s+", " ", text[start:end]).strip()
        links.append({
            "url": url,
            "anchorText": guess_display_name_from_link(url),
            "displayName": guess_display_name_from_link(url),
            "parentFile": parent_name,
            "context": snippet[:180],
            "isSharePoint": is_sharepoint_or_onedrive_url(url),
        })
    return links


# ── Embedded File & Container Extractors ─────────────────────────────────────

def _unwrap_ole1_package_stream(package_bytes: bytes) -> tuple[str | None, bytes | None]:
    """
    Unwrap an OLE1 'Package' stream (used when Word/Excel embeds a PDF, CSV, TXT, etc.).
    Format header:
      uint16 header_size (usually 2)
      null-terminated ANSI label
      null-terminated ANSI source path
      uint32 unknown / type (usually 0x00030000)
      uint32 temp_path_len + temp_path bytes
      uint32 data_size + raw file bytes
    """
    try:
        if len(package_bytes) < 16:
            return None, None
        pos = 2  # skip 2-byte header
        end_label = package_bytes.find(b"\x00", pos)
        if end_label < 0:
            return None, None
        label = package_bytes[pos:end_label].decode("latin-1", errors="ignore").strip()
        pos = end_label + 1

        end_src = package_bytes.find(b"\x00", pos)
        if end_src < 0:
            return None, None
        pos = end_src + 1

        if pos + 8 > len(package_bytes):
            return None, None
        _flags, temp_path_len = struct.unpack_from("<II", package_bytes, pos)
        pos += 8
        if temp_path_len > 2048 or pos + temp_path_len + 4 > len(package_bytes):
            return None, None
        temp_path = package_bytes[pos : pos + temp_path_len].rstrip(b"\x00").decode("latin-1", errors="ignore")
        pos += temp_path_len

        (data_len,) = struct.unpack_from("<I", package_bytes, pos)
        pos += 4
        if 0 < data_len <= MAX_ATTACHMENT_BYTES and pos + data_len <= len(package_bytes):
            name = label or Path(temp_path).name or "embedded_package.bin"
            return name, package_bytes[pos : pos + data_len]
    except Exception:
        pass

    # Fallback: check for inline %PDF- signature inside the stream
    pdf_idx = package_bytes.find(b"%PDF-")
    if pdf_idx >= 0:
        eof_idx = package_bytes.rfind(b"%%EOF")
        end_idx = (eof_idx + 5) if eof_idx > pdf_idx else len(package_bytes)
        return "embedded_document.pdf", package_bytes[pdf_idx:end_idx]
    return None, None


def extract_office_embedded_files(file_bytes: bytes, parent_name: str) -> list[tuple[str, bytes, str]]:
    """
    Returns list of (child_filename, child_bytes, source_kind) embedded inside
    a DOCX, XLSX, XLSM, or PPTX zip container.
    """
    extracted: list[tuple[str, bytes, str]] = []
    expanded = 0
    try:
        ensure_zip_within_limits(file_bytes, parent_name)
        with zipfile.ZipFile(io.BytesIO(file_bytes)) as zf:
            for info in zf.infolist():
                low_name = info.filename.lower()
                if "/embeddings/" not in f"/{low_name}":
                    continue
                if info.file_size <= 0 or info.file_size > MAX_ATTACHMENT_BYTES:
                    continue
                expanded += info.file_size
                if expanded > MAX_ZIP_DECOMPRESSED_BYTES:
                    break
                raw = zf.read(info.filename)
                base_name = Path(info.filename).name
                ext = Path(base_name).suffix.lower()
                if ext in SUPPORTED_PARSE_EXTS:
                    extracted.append((base_name, raw, f"embedded in {parent_name}"))
                    continue
                # Check if oleObject*.bin wraps a Package stream or PDF
                if ext == ".bin":
                    try:
                        import olefile

                        if olefile.isOleFile(io.BytesIO(raw)):
                            with olefile.OleFileIO(io.BytesIO(raw)) as ole:
                                if ole.exists("Package"):
                                    pkg_bytes = ole.openstream("Package").read()
                                    pkg_name, pkg_payload = _unwrap_ole1_package_stream(pkg_bytes)
                                    if pkg_name and pkg_payload:
                                        extracted.append((pkg_name, pkg_payload, f"embedded in {parent_name}"))
                                        continue
                                if ole.exists("CONTENTS"):
                                    contents = ole.openstream("CONTENTS").read()
                                    if contents.startswith(b"%PDF-"):
                                        extracted.append((f"{Path(base_name).stem}.pdf", contents, f"embedded in {parent_name}"))
                                        continue
                    except Exception:
                        pass
    except Exception:
        pass
    return extracted


def extract_zip_children(file_bytes: bytes, parent_name: str) -> list[tuple[str, bytes, str]]:
    children: list[tuple[str, bytes, str]] = []
    expanded = 0
    ensure_zip_within_limits(file_bytes, parent_name)
    with zipfile.ZipFile(io.BytesIO(file_bytes)) as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            name = Path(info.filename).name
            if not name or name.startswith((".", "~$")) or "__MACOSX" in info.filename:
                continue
            if info.file_size <= 0 or info.file_size > MAX_ATTACHMENT_BYTES:
                continue
            if Path(name).suffix.lower() not in SUPPORTED_PARSE_EXTS:
                continue
            expanded += info.file_size
            if expanded > MAX_ZIP_DECOMPRESSED_BYTES:
                break
            children.append((name, zf.read(info.filename), f"archive {parent_name}"))
            if len(children) >= MAX_ATTACHMENTS_PER_BATCH:
                break
    return children


def parse_msg_container(file_bytes: bytes, filename: str) -> tuple[str, list[tuple[str, bytes, str]]]:
    """
    Parse an Outlook .msg file using olefile (Compound File Binary Format),
    returning (formatted_email_text, [(attachment_name, attachment_bytes, source_desc), ...]).
    """
    import olefile

    if not olefile.isOleFile(io.BytesIO(file_bytes)):
        raise ValueError("Invalid Outlook .msg container")

    def _read_prop_str(ole, prefix_path: list[str], prop_code: str) -> str:
        # 001F = UTF-16LE Unicode string, 001E = ANSI/CP1252 string
        u_stream = prefix_path + [f"__substg1.0_{prop_code}001F"]
        if ole.exists(u_stream):
            return ole.openstream(u_stream).read().decode("utf-16-le", errors="replace").rstrip("\x00")
        a_stream = prefix_path + [f"__substg1.0_{prop_code}001E"]
        if ole.exists(a_stream):
            return ole.openstream(a_stream).read().decode("cp1252", errors="replace").rstrip("\x00")
        return ""

    attachments: list[tuple[str, bytes, str]] = []
    with olefile.OleFileIO(io.BytesIO(file_bytes)) as ole:
        subject = _read_prop_str(ole, [], "0037")
        sender = _read_prop_str(ole, [], "0C1A") or _read_prop_str(ole, [], "0C1F")
        to_line = _read_prop_str(ole, [], "0E04")
        cc_line = _read_prop_str(ole, [], "0E03")
        body = _read_prop_str(ole, [], "1000")

        # Discover attachment storages (__attach_version1.0_#00000000, etc.)
        attach_dirs = sorted({
            entry[0]
            for entry in ole.listdir(streams=True, storages=False)
            if len(entry) >= 2 and entry[0].startswith("__attach_version1.0_")
        })
        attach_names: list[str] = []
        for att_dir in attach_dirs:
            att_name = (
                _read_prop_str(ole, [att_dir], "3707")  # PR_ATTACH_LONG_FILENAME
                or _read_prop_str(ole, [att_dir], "3704")  # PR_ATTACH_FILENAME
                or _read_prop_str(ole, [att_dir], "3001")  # PR_DISPLAY_NAME
            ).strip()
            bin_stream = [att_dir, "__substg1.0_37010102"]
            if ole.exists(bin_stream):
                payload = ole.openstream(bin_stream).read()
                if 0 < len(payload) <= MAX_ATTACHMENT_BYTES and att_name:
                    attach_names.append(att_name)
                    if Path(att_name).suffix.lower() in SUPPORTED_PARSE_EXTS:
                        attachments.append((att_name, payload, f"email {filename}"))

    header_lines = [f"## Email: {subject or filename}"]
    if sender:
        header_lines.append(f"From: {sender}")
    if to_line:
        header_lines.append(f"To: {to_line}")
    if cc_line:
        header_lines.append(f"Cc: {cc_line}")
    if attach_names:
        header_lines.append(f"Attachments: {', '.join(attach_names)}")
    header_lines.append("")
    header_lines.append(body.strip() or "(No plain-text email body)")
    return "\n".join(header_lines), attachments


def parse_eml_container(file_bytes: bytes, filename: str) -> tuple[str, list[tuple[str, bytes, str]]]:
    msg = email.message_from_bytes(file_bytes, policy=policy.default)
    subject = str(msg.get("subject") or filename)
    sender = str(msg.get("from") or "")
    to_line = str(msg.get("to") or "")

    body_parts: list[str] = []
    attachments: list[tuple[str, bytes, str]] = []
    attach_names: list[str] = []

    for part in msg.walk():
        if part.is_multipart():
            continue
        att_filename = part.get_filename()
        ctype = (part.get_content_type() or "").lower()
        if att_filename:
            payload = part.get_payload(decode=True) or b""
            if 0 < len(payload) <= MAX_ATTACHMENT_BYTES:
                attach_names.append(att_filename)
                if Path(att_filename).suffix.lower() in SUPPORTED_PARSE_EXTS:
                    attachments.append((att_filename, payload, f"email {filename}"))
            continue
        if ctype == "text/plain":
            try:
                body_parts.append(part.get_content())
            except Exception:
                raw_b = part.get_payload(decode=True) or b""
                body_parts.append(raw_b.decode("utf-8", errors="replace"))
        elif ctype == "text/html" and not body_parts:
            raw_b = part.get_payload(decode=True) or b""
            html_str = raw_b.decode("utf-8", errors="replace")
            stripped = re.sub(r"<[^>]+>", " ", html_str)
            body_parts.append(re.sub(r"\s+", " ", stripped).strip())

    header_lines = [f"## Email: {subject}"]
    if sender:
        header_lines.append(f"From: {sender}")
    if to_line:
        header_lines.append(f"To: {to_line}")
    if attach_names:
        header_lines.append(f"Attachments: {', '.join(attach_names)}")
    header_lines.append("")
    header_lines.append("\n\n".join(body_parts).strip() or "(No email body)")
    return "\n".join(header_lines), attachments


# ── Optional Microsoft Graph SharePoint Resolver ─────────────────────────────

def _acquire_graph_token() -> str:
    direct = os.getenv("MS_GRAPH_ACCESS_TOKEN", "").strip()
    if direct:
        return direct
    tenant = os.getenv("MS_GRAPH_TENANT_ID", "").strip()
    client_id = os.getenv("MS_GRAPH_CLIENT_ID", "").strip()
    client_secret = os.getenv("MS_GRAPH_CLIENT_SECRET", "").strip()
    if not (tenant and client_id and client_secret):
        return ""
    token_url = f"https://login.microsoftonline.com/{urllib.parse.quote(tenant)}/oauth2/v2.0/token"
    form_data = urllib.parse.urlencode({
        "client_id": client_id,
        "client_secret": client_secret,
        "scope": "https://graph.microsoft.com/.default",
        "grant_type": "client_credentials",
    }).encode("utf-8")
    req = urllib.request.Request(token_url, data=form_data, method="POST")
    with urllib.request.urlopen(req, timeout=10) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
        return str(payload.get("access_token") or "")


def try_fetch_sharepoint_via_graph(url: str) -> tuple[str | None, bytes | None, str | None]:
    """
    Attempt to resolve a SharePoint / OneDrive sharing URL via Microsoft Graph:
      GET https://graph.microsoft.com/v1.0/shares/u!{base64url}/driveItem
    Strictly allowlists SharePoint/OneDrive domains to prevent SSRF.
    Returns (filename, content_bytes, error_reason).
    """
    if not is_sharepoint_or_onedrive_url(url):
        return None, None, "External domain (manual upload required)"
    if not graph_link_fetch_enabled():
        return None, None, "SharePoint link — upload the linked file to include it"
    try:
        token = _acquire_graph_token()
    except Exception as exc:
        return None, None, f"Microsoft Graph auth failed: {exc}"
    if not token:
        return None, None, "SharePoint authentication not configured — upload linked file to include it"

    encoded = "u!" + base64.urlsafe_b64encode(url.encode("utf-8")).decode("ascii").rstrip("=")
    meta_url = f"https://graph.microsoft.com/v1.0/shares/{encoded}/driveItem"
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
    try:
        meta_req = urllib.request.Request(meta_url, headers=headers, method="GET")
        with urllib.request.urlopen(meta_req, timeout=15) as meta_resp:
            meta = json.loads(meta_resp.read().decode("utf-8"))
        name = str(meta.get("name") or guess_display_name_from_link(url))
        size = int(meta.get("size") or 0)
        if size > MAX_ATTACHMENT_BYTES:
            return None, None, f"Linked SharePoint file exceeds {MAX_ATTACHMENT_BYTES // (1024 * 1024)} MB limit"
        if "folder" in meta:
            return None, None, "Link points to a SharePoint folder — upload relevant files directly"

        content_url = f"{meta_url}/content"
        content_req = urllib.request.Request(content_url, headers={"Authorization": f"Bearer {token}"}, method="GET")
        with urllib.request.urlopen(content_req, timeout=25) as content_resp:
            content_bytes = content_resp.read(MAX_ATTACHMENT_BYTES + 1)
        if len(content_bytes) > MAX_ATTACHMENT_BYTES:
            return None, None, "Linked SharePoint file exceeds size limit"
        return name, content_bytes, None
    except urllib.error.HTTPError as http_err:
        return None, None, f"SharePoint Graph HTTP {http_err.code} (check permissions or upload file manually)"
    except Exception as exc:
        return None, None, f"Could not download SharePoint link: {exc}"


# ── Batch Ingestion Orchestrator ─────────────────────────────────────────────

def _compact_attachment_text(filename: str, text: str) -> str:
    clean = (text or "").strip()
    if len(clean) <= MAX_INLINE_ATTACHMENT_CHARS:
        return clean
    head = clean[: int(MAX_INLINE_ATTACHMENT_CHARS * 0.7)]
    tail = clean[-int(MAX_INLINE_ATTACHMENT_CHARS * 0.25) :]
    omitted = len(clean) - len(head) - len(tail)
    return (
        f"{head}\n\n"
        f"... [Attachment {filename} truncated {omitted:,} chars to preserve context window] ...\n\n"
        f"{tail}"
    )


def ingest_upload_batch(
    uploads: list[tuple[str, bytes]],
    parse_single_fn: Callable[[str, bytes, str | None], dict[str, Any]],
    password: str | None = None,
    decrypt_fn: Callable[[bytes, str | None], bytes] | None = None,
) -> dict[str, Any]:
    """
    Process a list of (filename, file_bytes) with recursive container/embedded
    unpacking, hyperlink discovery, companion-file matching, and optional SharePoint Graph download.
    """
    seen_hashes: set[str] = set()
    all_parsed_names: list[str] = []
    combined_sections: list[str] = []
    errors: list[str] = []
    attachments_meta: list[dict[str, Any]] = []
    discovered_links: list[dict[str, Any]] = []
    expanded_bytes = [0]

    def _process_item(
        filename: str,
        file_bytes: bytes,
        depth: int = 0,
        parent_source: str | None = None,
    ) -> None:
        if depth > MAX_ATTACHMENT_DEPTH:
            return
        if len(attachments_meta) >= MAX_ATTACHMENTS_PER_BATCH and depth > 0:
            return
        if depth > 0:
            expanded_bytes[0] += len(file_bytes)
            if expanded_bytes[0] > MAX_BATCH_EXPANDED_BYTES:
                errors.append(f"{filename}: skipped — attachments in this upload exceed the total size limit")
                return

        digest = hashlib.sha256(file_bytes).hexdigest()
        if digest in seen_hashes and depth > 0:
            return
        seen_hashes.add(digest)

        ext = Path(filename).suffix.lower()

        # 1. Handle .zip archive
        if ext == ".zip":
            try:
                children = extract_zip_children(file_bytes, filename)
                all_parsed_names.append(filename)
                if parent_source:
                    attachments_meta.append({
                        "name": filename,
                        "source": parent_source,
                        "kind": "archive",
                        "status": "unpacked",
                        "childCount": len(children),
                    })
                for child_name, child_bytes, src_desc in children:
                    _process_item(child_name, child_bytes, depth + 1, src_desc)
                return
            except Exception as exc:
                errors.append(f"{filename}: {exc}")
                return

        # 2. Handle .msg / .eml email containers
        if ext in (".msg", ".eml"):
            try:
                if ext == ".msg":
                    email_text, email_atts = parse_msg_container(file_bytes, filename)
                else:
                    email_text, email_atts = parse_eml_container(file_bytes, filename)
                all_parsed_names.append(filename)
                combined_sections.append(f"{filename}\n{email_text}")
                discovered_links.extend(extract_text_links(email_text, filename))
                if parent_source:
                    attachments_meta.append({
                        "name": filename,
                        "source": parent_source,
                        "kind": "email",
                        "status": "parsed",
                        "charCount": len(email_text),
                    })
                for att_name, att_bytes, src_desc in email_atts:
                    _process_item(att_name, att_bytes, depth + 1, src_desc)
                return
            except Exception as exc:
                errors.append(f"{filename}: {exc}")
                return

        # 3. Standard document parse via parse_file()
        result = parse_single_fn(filename, file_bytes, password)
        all_parsed_names.append(result["filename"])
        if result.get("error"):
            errors.append(result["error"])
            if parent_source:
                attachments_meta.append({
                    "name": filename,
                    "source": parent_source,
                    "kind": "embedded",
                    "status": "error",
                    "error": result["error"],
                })
            return

        doc_text = result.get("text") or ""
        if depth > 0:
            compact_text = _compact_attachment_text(filename, doc_text)
            combined_sections.append(f"## Attached Document: {filename} ({parent_source})\n{compact_text}")
            attachments_meta.append({
                "name": filename,
                "source": parent_source or "attachment",
                "kind": "embedded",
                "status": "parsed",
                "charCount": len(doc_text),
            })
        else:
            combined_sections.append(f"{filename}\n{doc_text}")

        # 4. Extract hyperlinks + Office embedded children from decrypted bytes if needed
        working_bytes = file_bytes
        if ext in (".docx", ".xlsx", ".xlsm", ".pptx"):
            if decrypt_fn is not None:
                try:
                    working_bytes = decrypt_fn(file_bytes, password)
                except Exception:
                    working_bytes = file_bytes
            if ext == ".docx":
                discovered_links.extend(extract_docx_links(working_bytes, filename))
            elif ext in (".xlsx", ".xlsm"):
                discovered_links.extend(extract_xlsx_links(working_bytes, filename))
            embedded_children = extract_office_embedded_files(working_bytes, filename)
            for emb_name, emb_bytes, emb_src in embedded_children:
                _process_item(emb_name, emb_bytes, depth + 1, emb_src)
        elif ext == ".pdf":
            discovered_links.extend(extract_pdf_links(working_bytes, filename))

        discovered_links.extend(extract_text_links(doc_text, filename))

    # First pass: process all uploaded root files (and their offline embedded children)
    for fname, fbytes in uploads:
        _process_item(fname, fbytes, depth=0, parent_source=None)

    # Deduplicate discovered links by canonical URL
    unique_links: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    for link in discovered_links:
        u = str(link.get("url") or "").strip()
        if not u or u in seen_urls:
            continue
        seen_urls.add(u)
        unique_links.append(link)

    # Build normalized stem map of all files already parsed in this batch
    parsed_stem_map: dict[str, str] = {}
    for pname in all_parsed_names:
        stem = _norm_match_stem(pname)
        if stem:
            parsed_stem_map[stem] = pname

    unresolved_links: list[dict[str, Any]] = []
    for link in unique_links:
        url = link["url"]
        display_name = link.get("displayName") or guess_display_name_from_link(url)
        anchor_text = link.get("anchorText") or ""
        link_stem = _norm_match_stem(display_name)
        anchor_stem = _norm_match_stem(anchor_text)

        # Check if user already uploaded a matching companion file (or it was inside the .zip/.msg)
        matched_file = None
        for candidate_stem in (link_stem, anchor_stem):
            if not candidate_stem or len(candidate_stem) < 3:
                continue
            if candidate_stem in parsed_stem_map:
                matched_file = parsed_stem_map[candidate_stem]
                break
            for existing_stem, existing_name in parsed_stem_map.items():
                if len(existing_stem) >= 4 and (candidate_stem in existing_stem or existing_stem in candidate_stem):
                    matched_file = existing_name
                    break
            if matched_file:
                break

        if matched_file:
            attachments_meta.append({
                "name": matched_file,
                "source": f"matched link in {link.get('parentFile', 'document')}",
                "kind": "sharepoint-companion" if link.get("isSharePoint") else "linked-companion",
                "status": "parsed",
                "url": url,
            })
            continue

        # Attempt Microsoft Graph download if SharePoint credentials are configured
        if link.get("isSharePoint") and len(attachments_meta) < MAX_ATTACHMENTS_PER_BATCH:
            sp_name, sp_bytes, sp_err = try_fetch_sharepoint_via_graph(url)
            if sp_name and sp_bytes:
                _process_item(sp_name, sp_bytes, depth=1, parent_source=f"SharePoint link in {link.get('parentFile', 'document')}")
                parsed_stem_map[_norm_match_stem(sp_name)] = sp_name
                continue
            reason = sp_err or "SharePoint authentication required"
        else:
            reason = (
                "SharePoint link requires file upload (or Graph API token)"
                if link.get("isSharePoint")
                else "External linked document — upload file to include in analysis"
            )

        unresolved_links.append({
            "url": url,
            "displayName": display_name,
            "anchorText": anchor_text,
            "parentFile": link.get("parentFile") or "",
            "context": link.get("context") or "",
            "isSharePoint": bool(link.get("isSharePoint")),
            "reason": reason,
        })

    if unresolved_links:
        note_lines = ["## Unresolved Linked Attachments Detected"]
        for item in unresolved_links[:15]:
            kind_label = "SharePoint link" if item["isSharePoint"] else "External document link"
            ctx = f" — Context: {item['context']}" if item.get("context") else ""
            note_lines.append(
                f"- [{kind_label}] {item['displayName']} (referenced in {item['parentFile']}): {item['url']}{ctx}"
            )
        combined_sections.append("\n".join(note_lines))

    return {
        "rawText": "\n\n".join(combined_sections),
        "fileNames": all_parsed_names,
        "errors": errors,
        "attachments": attachments_meta,
        "unresolvedLinks": unresolved_links,
    }
