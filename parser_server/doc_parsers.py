"""
Document parsing & decryption layer for the CMAT Parser Backend.
Supports PDF, DOCX, XLSX/XLSM, PPTX, CSV, TXT/MD, images (via Tesseract OCR),
and container formats (.msg, .eml, .zip) via attachment_resolver.
"""

from __future__ import annotations

import hashlib
import io
import os
import re
import shutil
from pathlib import Path

from attachment_resolver import ArchiveTooLargeError, ensure_zip_within_limits, ingest_upload_batch


class PasswordRequiredError(Exception):
    pass


class PasswordInvalidError(Exception):
    pass


def _normalize_ws(value: str) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def _normalize_header(value) -> str:
    """Lowercase, strip stars/whitespace — used for column matching."""
    return re.sub(r"[*\s]+", " ", str(value or "")).strip().lower()


def _find_col(headers: list[str], *patterns) -> int:
    """Return the first column index whose normalised header matches any pattern."""
    for i, h in enumerate(headers):
        for pat in patterns:
            if re.search(pat, h, re.IGNORECASE):
                return i
    return -1


def _cell_str(value) -> str:
    """Return a stripped string for a cell value, empty string if None."""
    return str(value).strip() if value is not None else ""


def _is_repeated_qa_header_row(question: str, responses: list, comments: str) -> bool:
    """Detect repeated table headers that appear inside a Q&A data region."""
    if _normalize_header(question) != "question":
        return False
    response_values = [_normalize_header(value) for _, value in responses]
    return any("response" in value for value in response_values) or _normalize_header(comments) == "comments"


def _is_section_only_qa_row(question: str, responses: list, comments: str) -> bool:
    """Skip short table section labels that occupy the Question column."""
    if any(_cell_str(value) for _, value in responses) or _cell_str(comments):
        return False
    q = _cell_str(question)
    if not q or "?" in q:
        return False
    if re.match(r"^please respond to the following confirmation table\b", q, re.IGNORECASE):
        return True
    words = re.findall(r"[A-Za-z0-9]+", q)
    return 0 < len(words) <= 4


def _find_qa_header_row(all_rows: list) -> dict | None:
    """
    Scan rows until a cell whose value is exactly 'Question' (case-insensitive,
    leading/trailing * and whitespace stripped) is found.
    """
    for row_idx, row in enumerate(all_rows):
        q_idx = -1
        r_cols = []  # [(col_index, label), ...]
        c_idx = -1

        for col_idx, cell in enumerate(row):
            raw = _cell_str(cell)
            stripped = re.sub(r"^[*\s]+|[*\s]+$", "", raw)
            lower = stripped.lower()

            if lower == "question":
                q_idx = col_idx
            elif "response" in lower:
                label = stripped if stripped else "Response"
                r_cols.append((col_idx, label))
            elif lower == "comments":
                c_idx = col_idx

        if q_idx >= 0:
            return {"row_idx": row_idx, "q_idx": q_idx, "r_cols": r_cols, "c_idx": c_idx}

    return None


def resolve_tesseract_path() -> str:
    configured = os.environ.get("TESSERACT_CMD", "").strip()
    if configured and Path(configured).exists():
        return configured
    detected = shutil.which("tesseract")
    if detected:
        return detected
    common_windows_path = Path(r"C:\Program Files\Tesseract-OCR\tesseract.exe")
    if common_windows_path.exists():
        return str(common_windows_path)
    return ""


def ocr_image_bytes(file_bytes: bytes) -> str:
    """
    OCR helper for image bytes.
    Gracefully returns empty text when OCR dependencies/runtime are unavailable.
    """
    try:
        from PIL import Image
        import pytesseract
    except Exception:
        return ""
    try:
        tesseract_cmd = resolve_tesseract_path()
        if not tesseract_cmd:
            return ""
        pytesseract.pytesseract.tesseract_cmd = tesseract_cmd
        image = Image.open(io.BytesIO(file_bytes))
        text = pytesseract.image_to_string(image) or ""
        return _normalize_ws(text)
    except Exception:
        return ""


def parse_image(file_bytes: bytes) -> str:
    return ocr_image_bytes(file_bytes) or ""


def parse_pdf(file_bytes: bytes, password: str | None = None) -> str:
    """Extract text from a PDF using pdfplumber (handles tables + text well)."""
    import pdfplumber

    text_parts = []
    open_kwargs = {"password": password} if password else {}
    with pdfplumber.open(io.BytesIO(file_bytes), **open_kwargs) as pdf:
        for i, page in enumerate(pdf.pages):
            page_text = page.extract_text() or ""
            tables = page.extract_tables()
            table_text = ""
            for table in tables:
                for row in table:
                    cleaned = [str(cell or "").strip() for cell in row]
                    table_text += " | ".join(cleaned) + "\n"
            text_parts.append(f"## Page {i+1}\n{page_text}\n{table_text}".strip())
    return "\n\n".join(text_parts)


def parse_docx(file_bytes: bytes) -> str:
    """
    Extract structured Q&A or plain text from a Word document (.docx),
    including embedded image OCR when available.
    """
    from docx import Document

    doc = Document(io.BytesIO(file_bytes))
    sections = []

    def _is_heading(para) -> bool:
        return para.style.name.lower().startswith("heading")

    def _style_has_numpr(style) -> bool:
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

    def _is_answer_para(para) -> bool:
        style_lower = para.style.name.lower()
        return any(kw in style_lower for kw in ("answer", "response style", "r.io answer"))

    def _is_list_para(para) -> bool:
        style_lower = para.style.name.lower()
        if _is_answer_para(para):
            return False
        if any(kw in style_lower for kw in ("question", "r.io question")):
            return True
        if any(kw in style_lower for kw in ("list", "number", "bullet", "numbered")):
            return True
        if "w:numPr" in para._p.xml:
            return True
        if _style_has_numpr(para.style):
            return True
        try:
            fi = para.paragraph_format.first_line_indent
            if fi is not None and fi < 0:
                return True
        except Exception:
            pass
        return False

    def _looks_like_typed_number(text: str) -> bool:
        return bool(re.match(r"^\s*(?:\d+[.):](?=\s|$)|Q\d*\s*[.):)](?=\s|$)|\bquestion\s*:)", text, re.IGNORECASE))

    def _looks_like_question_text(text: str) -> bool:
        normalized = re.sub(r"^\s*(?:[-*•]+|\(?[a-z0-9]+\)|[a-z0-9]+[.)])\s+", "", text, flags=re.IGNORECASE)
        if "?" in normalized or normalized.rstrip().endswith(":"):
            return True
        return bool(re.match(
            r"^\s*(?:please\s+)?(?:provide|describe|explain|summari[sz]e|list|detail|indicate|state|confirm|attest|submit|upload|do\s+you|are\s+you|what|how|why|which|who|when|where)\b",
            normalized,
            re.IGNORECASE,
        ))

    def _response_line_text(para, text: str) -> str:
        if not _is_list_para(para):
            return text
        if re.match(r"^\s*(?:[-*•]|(?:\(?[a-z0-9]+\)|[a-z0-9]+[.)]))\s+", text, re.IGNORECASE):
            return text
        return f"- {text}"

    def _strip_typed_prefix(text: str) -> str:
        text = re.sub(r"^\s*(?:\d+[.):](?=\s|$)|Q\d*\s*[.):)](?=\s|$))\s*", "", text, flags=re.IGNORECASE)
        text = re.sub(r"^\s*question\s*:\s*", "", text, flags=re.IGNORECASE)
        return text.strip()

    def _strip_list_prefix(text: str) -> str:
        return re.sub(r"^\s*(?:[-*•]+|\(?[a-z0-9]+\)|[a-z0-9]+[.)])\s+", "", text, flags=re.IGNORECASE).strip()

    def _looks_like_embedded_question_line(text: str) -> bool:
        stripped = _strip_list_prefix(text)
        if not stripped:
            return False
        if "?" in stripped or stripped.endswith(":"):
            return True
        return bool(re.match(
            r"^\s*(?:please\s+)?(?:provide|describe|explain|summari[sz]e|list|detail|indicate|state|confirm|attest|submit|upload|do\s+you|are\s+you|what|how|why|which|who|when|where)\b",
            stripped,
            re.IGNORECASE,
        ))

    def _is_bold(para) -> bool:
        runs = [r for r in para.runs if r.text.strip()]
        return bool(runs) and all(r.bold for r in runs)

    non_empty = [p for p in doc.paragraphs if p.text.strip()]
    has_typed = any(_looks_like_typed_number(p.text.strip()) for p in non_empty)
    has_list = not has_typed and any(_is_list_para(p) for p in non_empty)

    # Strategy 1: Tables
    for table in doc.tables:
        all_rows = [tuple(cell.text for cell in row.cells) for row in table.rows]
        result = _find_qa_header_row(all_rows)
        if result is None:
            continue

        q_idx = result["q_idx"]
        r_cols = result["r_cols"]
        c_idx = result["c_idx"]
        data_rows = all_rows[result["row_idx"] + 1:]

        all_indices = [q_idx] + [ci for ci, _ in r_cols] + ([c_idx] if c_idx >= 0 else [])
        max_col = max(all_indices) + 1

        lines = []
        item_num = 0
        for row in data_rows:
            cells = [_cell_str(c) for c in row]
            while len(cells) < max_col:
                cells.append("")

            question = cells[q_idx]
            responses = [(label, cells[ci]) for ci, label in r_cols]
            comments = cells[c_idx] if c_idx >= 0 else ""
            if _is_repeated_qa_header_row(question, responses, comments):
                continue
            if _is_section_only_qa_row(question, responses, comments):
                continue

            all_vals = [question] + [v for _, v in responses] + [comments]
            if not any(all_vals):
                continue

            item_num += 1
            block = [f"Q{item_num}: {question}" if question else f"Q{item_num}: (no question text)"]
            for label, value in responses:
                block.append(f"{label}: {value}" if value else f"{label}: (no response)")
            if c_idx >= 0:
                block.append(f"Comments: {comments}" if comments else "Comments: (none)")
            lines.append("---\n" + "\n".join(block))

        if lines:
            sections.append("\n".join(lines))

    # Strategy 2: Paragraphs
    qa_items: list[dict] = []
    current_section: str = ""
    current_q: str | None = None
    response_lines: list[str] = []

    def _flush_item() -> None:
        nonlocal current_q
        if current_q is not None:
            response_text = "\n".join(response_lines).strip()
            qa_items.append({
                "section": current_section,
                "question": current_q,
                "responses": [{"label": "Response", "value": response_text}] if response_text else [],
            })
            current_q = None
            response_lines.clear()

    for para in doc.paragraphs:
        raw_text = para.text.strip()
        if not raw_text:
            continue
        lines = [line.strip() for line in re.split(r"\r?\n+", raw_text) if line.strip()]
        if not lines:
            continue

        for line_idx, text in enumerate(lines):
            if line_idx == 0 and _is_heading(para):
                _flush_item()
                current_section = text
                continue

            typed_question = _looks_like_typed_number(text)
            list_candidate = _is_list_para(para) if has_list and line_idx == 0 else False
            list_question = list_candidate and (current_q is None or _looks_like_question_text(text))
            bold_question = _is_bold(para) if line_idx == 0 and not has_typed and not has_list else False

            embedded_question = (
                current_q is not None
                and not typed_question
                and not list_question
                and not bold_question
                and _looks_like_embedded_question_line(text)
            )

            is_q = typed_question or list_question or bold_question or embedded_question

            if is_q:
                _flush_item()
                q_text = _strip_typed_prefix(text) if typed_question else _strip_list_prefix(text)
                current_q = q_text if q_text else text
            elif current_q is not None:
                response_lines.append(_response_line_text(para, text))

    _flush_item()

    if qa_items:
        lines = []
        last_section = None
        for i, item in enumerate(qa_items, 1):
            if item["section"] and item["section"] != last_section:
                lines.append(f"## {item['section']}")
                last_section = item["section"]
            block = [f"Q{i}: {item['question']}" if item["question"] else f"Q{i}: (no question text)"]
            if item["responses"]:
                for r in item["responses"]:
                    block.append(f"{r['label']}: {r['value']}" if r["value"] else f"{r['label']}: (no response)")
            else:
                block.append("Response: (no response)")
            lines.append("---\n" + "\n".join(block))
        sections.append("\n".join(lines))

    image_ocr_lines = []
    seen_hashes: set[str] = set()
    try:
        for rel in doc.part.rels.values():
            if "image" not in str(getattr(rel, "reltype", "")):
                continue
            blob = getattr(getattr(rel, "target_part", None), "blob", None)
            if not blob:
                continue
            digest = hashlib.sha1(blob).hexdigest()
            if digest in seen_hashes:
                continue
            seen_hashes.add(digest)
            ocr_text = ocr_image_bytes(blob)
            if len(ocr_text) >= 20:
                image_ocr_lines.append(f"[OCR image text] {ocr_text}")
    except Exception:
        pass

    if image_ocr_lines:
        sections.append("## OCR Images\n" + "\n".join(image_ocr_lines))

    if sections:
        return "\n\n".join(sections)

    parts = []
    for para in doc.paragraphs:
        if para.text.strip():
            parts.append(para.text.strip())
    for table in doc.tables:
        for row in table.rows:
            row_text = " | ".join(cell.text.strip() for cell in row.cells)
            if row_text.strip():
                parts.append(row_text)
    if image_ocr_lines:
        parts.append("## OCR Images\n" + "\n".join(image_ocr_lines))
    return "\n".join(parts)


def parse_xlsx(file_bytes: bytes) -> str:
    """Extract structured Q&A or pipe-delimited text from an Excel workbook."""
    import openpyxl

    wb = openpyxl.load_workbook(io.BytesIO(file_bytes), data_only=True)
    sections = []

    for sheet_name in wb.sheetnames:
        ws = wb[sheet_name]
        all_rows = list(ws.iter_rows(values_only=True))
        if not all_rows:
            continue

        result = _find_qa_header_row(all_rows)
        if result is not None:
            q_idx = result["q_idx"]
            r_cols = result["r_cols"]
            c_idx = result["c_idx"]
            data_rows = all_rows[result["row_idx"] + 1:]

            all_indices = [q_idx] + [ci for ci, _ in r_cols] + ([c_idx] if c_idx >= 0 else [])
            max_col = max(all_indices) + 1

            lines = []
            item_num = 0
            for row in data_rows:
                cells = [_cell_str(c) for c in row]
                while len(cells) < max_col:
                    cells.append("")

                question = cells[q_idx]
                responses = [(label, cells[ci]) for ci, label in r_cols]
                comments = cells[c_idx] if c_idx >= 0 else ""
                if _is_repeated_qa_header_row(question, responses, comments):
                    continue
                if _is_section_only_qa_row(question, responses, comments):
                    continue

                all_values = [question] + [v for _, v in responses] + [comments]
                if not any(all_values):
                    continue

                item_num += 1
                block = [f"Q{item_num}: {question}" if question else f"Q{item_num}: (no question text)"]
                for label, value in responses:
                    block.append(f"{label}: {value}" if value else f"{label}: (no response)")
                if c_idx >= 0:
                    block.append(f"Comments: {comments}" if comments else "Comments: (none)")
                lines.append("---\n" + "\n".join(block))

            if lines:
                sections.append(f"## {sheet_name}\n" + "\n".join(lines))
            else:
                sections.append(f"## {sheet_name}\n(no data rows found after header)")
        else:
            rows = []
            for row in all_rows:
                cells = [_cell_str(c) for c in row]
                if any(cells):
                    rows.append(" | ".join(cells))
            if rows:
                sections.append(f"## {sheet_name}\n" + "\n".join(rows))

    return "\n\n".join(sections)


def parse_csv(file_bytes: bytes) -> str:
    """Extract text from CSV."""
    import csv

    text = file_bytes.decode("utf-8", errors="replace")
    reader = csv.reader(text.splitlines())
    rows = [" | ".join(row) for row in reader if any(cell.strip() for cell in row)]
    return "\n".join(rows)


def parse_txt(file_bytes: bytes) -> str:
    return file_bytes.decode("utf-8", errors="replace")


def parse_pptx(file_bytes: bytes) -> str:
    """Extract text from PowerPoint (.pptx), including slide text and tables."""
    from pptx import Presentation

    presentation = Presentation(io.BytesIO(file_bytes))
    slides_text = []
    for index, slide in enumerate(presentation.slides, start=1):
        fragments = []
        for shape in slide.shapes:
            try:
                if getattr(shape, "has_text_frame", False) and shape.has_text_frame and shape.text_frame:
                    text = _normalize_ws(shape.text_frame.text or "")
                    if text:
                        fragments.append(text)
                if getattr(shape, "has_table", False) and shape.has_table:
                    for row in shape.table.rows:
                        cells = [_normalize_ws(cell.text or "") for cell in row.cells]
                        if any(cells):
                            fragments.append(" | ".join(cells))
                if hasattr(shape, "image") and getattr(shape.image, "blob", None):
                    ocr_text = ocr_image_bytes(shape.image.blob)
                    if len(ocr_text) >= 20:
                        fragments.append(f"[OCR image text] {ocr_text}")
            except Exception:
                continue
        if fragments:
            slides_text.append(f"## Slide {index}\n" + "\n".join(fragments))
    return "\n\n".join(slides_text)


def decrypt_office_bytes(file_bytes: bytes, password: str | None = None) -> bytes:
    """Decrypt encrypted Office files (docx/xlsx/xlsm/pptx) when needed."""
    try:
        import msoffcrypto
    except Exception:
        return file_bytes

    source = io.BytesIO(file_bytes)
    office = msoffcrypto.OfficeFile(source)

    if not office.is_encrypted():
        return file_bytes

    if not password:
        raise PasswordRequiredError("Password required for encrypted Office file")

    try:
        office.load_key(password=password)
        output = io.BytesIO()
        office.decrypt(output)
        return output.getvalue()
    except Exception as exc:
        raise PasswordInvalidError("Invalid password for encrypted Office file") from exc


def _looks_like_password_error(ext: str, err: Exception) -> bool:
    message = str(err or "").lower()
    if "decryption dependency missing" in message or "msoffcrypto" in message:
        return False
    shared_signals = ["password", "encrypted", "decrypt", "security"]
    if any(signal in message for signal in shared_signals):
        return True
    if ext in (".xlsx", ".xlsm", ".docx", ".pptx") and "file is not a zip file" in message:
        return True
    return False


OLE2_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"


def _decrypt_office_or_reject_legacy(ext: str, file_bytes: bytes, password: str | None) -> bytes:
    # Unencrypted legacy .xls/.doc are OLE2 binaries (not ZIP); without this they surface as a false "password required".
    legacy = ext in (".xls", ".doc") and file_bytes[:8] == OLE2_MAGIC
    try:
        data = decrypt_office_bytes(file_bytes, password=password)
    except (PasswordRequiredError, PasswordInvalidError):
        raise
    except Exception:
        if not legacy:
            raise
        data = file_bytes
    if legacy and data[:8] == OLE2_MAGIC:
        modern = ".xlsx" if ext == ".xls" else ".docx"
        raise LegacyFormatError(f"Legacy {ext} format is not supported. Please save the file as {modern} and upload again.")
    return data


class LegacyFormatError(Exception):
    pass


def _guard_zip(filename: str, data: bytes) -> bytes:
    ensure_zip_within_limits(data, Path(filename).name)
    return data


def parse_file(filename: str, file_bytes: bytes, password: str | None = None) -> dict:
    """Dispatch to the right parser based on file extension."""
    ext = Path(filename).suffix.lower()
    try:
        if ext == ".pdf":
            text = parse_pdf(file_bytes, password=password)
        elif ext in (".docx", ".doc"):
            text = parse_docx(_guard_zip(filename, _decrypt_office_or_reject_legacy(ext, file_bytes, password)))
        elif ext == ".pptx":
            text = parse_pptx(_guard_zip(filename, decrypt_office_bytes(file_bytes, password=password)))
        elif ext in (".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".webp", ".gif"):
            text = parse_image(file_bytes)
        elif ext in (".xlsx", ".xls", ".xlsm"):
            text = parse_xlsx(_guard_zip(filename, _decrypt_office_or_reject_legacy(ext, file_bytes, password)))
        elif ext == ".csv":
            text = parse_csv(file_bytes)
        elif ext in (".txt", ".md"):
            text = parse_txt(file_bytes)
        elif ext in (".msg", ".eml", ".zip"):
            batch = ingest_upload_batch(
                [(filename, file_bytes)],
                parse_file,
                password=password,
                decrypt_fn=decrypt_office_bytes,
            )
            first_err = next((e for e in batch["errors"] if e), None)
            if first_err and not batch["rawText"].strip():
                return {"filename": filename, "text": "", "error": first_err}
            return {
                "filename": filename,
                "text": batch["rawText"],
                "error": None,
                "attachments": batch["attachments"],
                "unresolvedLinks": batch["unresolvedLinks"],
            }
        else:
            return {"filename": filename, "text": "", "error": f"Unsupported file type: {ext}"}
        return {"filename": filename, "text": text, "error": None}
    except PasswordRequiredError:
        return {
            "filename": filename,
            "text": "",
            "error": "PASSWORD_REQUIRED: File appears to be password protected.",
        }
    except PasswordInvalidError:
        return {
            "filename": filename,
            "text": "",
            "error": "PASSWORD_INVALID: Unable to open file with the provided password.",
        }
    except LegacyFormatError as e:
        return {"filename": filename, "text": "", "error": str(e)}
    except ArchiveTooLargeError as e:
        return {"filename": filename, "text": "", "error": str(e)}
    except Exception as e:
        if _looks_like_password_error(ext, e):
            if password:
                return {
                    "filename": filename,
                    "text": "",
                    "error": "PASSWORD_INVALID: Unable to open file with the provided password.",
                }
            return {
                "filename": filename,
                "text": "",
                "error": "PASSWORD_REQUIRED: File appears to be password protected.",
            }
        return {"filename": filename, "text": "", "error": str(e)}
