"""
DOCX XML exporter for QA Reviewer:
1. Replaces original response paragraphs or table cells with bold + yellow-highlighted `finalAnswer`.
2. Injects Word revision comments (`word/comments.xml`) anchored on question paragraphs.
"""

from __future__ import annotations

import datetime
import io
import re
import zipfile
from typing import Any


def apply_word_comments_and_final_answers(
    content: bytes,
    comment_list: list[dict[str, Any]],
) -> tuple[io.BytesIO, int, int, list[str]]:
    from lxml import etree

    WNS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
    W = f"{{{WNS}}}"
    XNSS = "http://www.w3.org/XML/1998/namespace"
    CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types"
    RELS_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
    COMMENTS_REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments"
    COMMENTS_CT_VAL = "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"

    in_zip = zipfile.ZipFile(io.BytesIO(content))
    names = set(in_zip.namelist())
    doc_tree = etree.fromstring(in_zip.read("word/document.xml"))
    nsmap = {"w": WNS}

    def _para_text(p_el):
        return "".join((t.text or "") for t in p_el.findall(".//w:t", nsmap))

    qnum_re = re.compile(r"^(?:question\s*\d+\s*[:\.\)]\s*|q\s*\d+\s*[:\.\)]\s*|\d+\s*[:\.\)]\s*)", re.IGNORECASE)

    def _normalize(text: str) -> str:
        value = re.sub(r"\s+", " ", (text or "").strip())
        value = qnum_re.sub("", value).strip()
        return value[:120].lower()

    para_map_norm: dict[str, list] = {}
    para_map_raw: dict[str, list] = {}
    for paragraph in doc_tree.findall(".//w:p", nsmap):
        raw_text = _para_text(paragraph)
        norm_key = _normalize(raw_text)
        raw_key = re.sub(r"\s+", " ", raw_text.strip())[:120].lower()
        if norm_key:
            para_map_norm.setdefault(norm_key, []).append(paragraph)
        if raw_key:
            para_map_raw.setdefault(raw_key, []).append(paragraph)

    def _find_para(question_text: str):
        norm_key = _normalize(question_text)
        raw_key = re.sub(r"\s+", " ", question_text.strip())[:120].lower()
        if norm_key in para_map_norm:
            return para_map_norm[norm_key][0]
        if raw_key in para_map_raw:
            return para_map_raw[raw_key][0]
        for para_key, paragraphs in para_map_norm.items():
            if norm_key and para_key and (norm_key.startswith(para_key) or para_key.startswith(norm_key[:80])):
                return paragraphs[0]
        return None

    comments_existed = "word/comments.xml" in names
    if comments_existed:
        comments_tree = etree.fromstring(in_zip.read("word/comments.xml"))
    else:
        comments_tree = etree.fromstring(f'<w:comments xmlns:w="{WNS}"/>'.encode())

    existing_ids = [int(el.get(f"{W}id", 0)) for el in comments_tree.findall(f"{W}comment")]
    next_id = max(existing_ids, default=-1) + 1
    date_str = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    injected = 0
    replaced_answers = 0
    not_found: list[str] = []

    all_doc_paras = list(doc_tree.findall(".//w:p", nsmap))
    para_index_by_id = {id(p): idx for idx, p in enumerate(all_doc_paras)}
    resp_prefix_re = re.compile(r"^(\*?\s*[A-Za-z0-9 _/-]{0,24}?response\s*:\s*)", re.IGNORECASE)

    def _replace_para_with_highlighted_answer(target_p, answer_text: str, extra_to_remove: list | None = None):
        existing_raw = _para_text(target_p)
        prefix_match = resp_prefix_re.match(existing_raw.strip())
        prefix_text = prefix_match.group(1) if prefix_match else ""

        ppr = target_p.find(f"{W}pPr")
        for child in list(target_p):
            if ppr is not None and child is ppr:
                continue
            if child.tag in (f"{W}commentRangeStart", f"{W}commentRangeEnd"):
                continue
            target_p.remove(child)

        if prefix_text:
            pref_run = etree.SubElement(target_p, f"{W}r")
            pref_rpr = etree.SubElement(pref_run, f"{W}rPr")
            etree.SubElement(pref_rpr, f"{W}b")
            pref_t = etree.SubElement(pref_run, f"{W}t")
            pref_t.set(f"{{{XNSS}}}space", "preserve")
            pref_t.text = prefix_text

        ans_run = etree.SubElement(target_p, f"{W}r")
        ans_rpr = etree.SubElement(ans_run, f"{W}rPr")
        etree.SubElement(ans_rpr, f"{W}b")
        hl = etree.SubElement(ans_rpr, f"{W}highlight")
        hl.set(f"{W}val", "yellow")

        lines = str(answer_text or "").splitlines() or [""]
        for line_idx, line_val in enumerate(lines):
            if line_idx > 0:
                etree.SubElement(ans_run, f"{W}br")
            t_el = etree.SubElement(ans_run, f"{W}t")
            t_el.set(f"{{{XNSS}}}space", "preserve")
            t_el.text = line_val

        for extra_p in (extra_to_remove or []):
            parent = extra_p.getparent()
            if parent is not None and len(parent.findall(f"{W}p")) > 1:
                parent.remove(extra_p)
            else:
                ep_ppr = extra_p.find(f"{W}pPr")
                for ch in list(extra_p):
                    if ep_ppr is not None and ch is ep_ppr:
                        continue
                    extra_p.remove(ch)

    def _find_and_replace_response(q_para, final_answer: str, original_responses: list[str]) -> bool:
        clean_answer = str(final_answer or "").strip()
        if not clean_answer:
            return False

        orig_lines = []
        if original_responses:
            first_orig = str(original_responses[0] or "").strip()
            orig_lines = [re.sub(r"\s+", " ", ln.strip()).lower() for ln in first_orig.splitlines() if ln.strip()]

        # Case 1: Question inside table row (<w:tr>)
        ancestors = list(q_para.iterancestors())
        q_tc = next((el for el in ancestors if el.tag == f"{W}tc"), None)
        q_tr = next((el for el in ancestors if el.tag == f"{W}tr"), None)
        if q_tc is not None and q_tr is not None:
            row_cells = q_tr.findall(f"{W}tc")
            try:
                tc_idx = row_cells.index(q_tc)
            except ValueError:
                tc_idx = -1
            candidate_cells = row_cells[tc_idx + 1:] if tc_idx >= 0 else []
            if candidate_cells:
                target_cell = None
                if orig_lines:
                    first_probe = orig_lines[0][:80]
                    for cell in candidate_cells:
                        cell_text = re.sub(
                            r"\s+",
                            " ",
                            " ".join(_para_text(p) for p in cell.findall(f".//{W}p")),
                        ).strip().lower()
                        if first_probe and first_probe in cell_text:
                            target_cell = cell
                            break
                if target_cell is None:
                    target_cell = candidate_cells[0]
                cell_paras = target_cell.findall(f"{W}p")
                if cell_paras:
                    _replace_para_with_highlighted_answer(cell_paras[0], clean_answer, cell_paras[1:])
                    return True

        # Case 2: Paragraph layout
        start_idx = para_index_by_id.get(id(q_para), -1)
        if start_idx >= 0:
            window = all_doc_paras[start_idx + 1: start_idx + 18]
            if orig_lines:
                first_probe = orig_lines[0][:80]
                for w_idx, cand_p in enumerate(window):
                    cand_norm = re.sub(r"\s+", " ", resp_prefix_re.sub("", _para_text(cand_p)).strip()).lower()
                    if first_probe and cand_norm and (first_probe in cand_norm or cand_norm.startswith(first_probe[:45])):
                        extras = []
                        for next_line in orig_lines[1:]:
                            next_pos = w_idx + 1 + len(extras)
                            if next_pos >= len(window):
                                break
                            next_norm = re.sub(r"\s+", " ", _para_text(window[next_pos]).strip()).lower()
                            if next_norm and (next_line[:60] in next_norm or next_norm.startswith(next_line[:40])):
                                extras.append(window[next_pos])
                            else:
                                break
                        _replace_para_with_highlighted_answer(cand_p, clean_answer, extras)
                        return True

            for cand_p in window[:4]:
                raw_t = _para_text(cand_p).strip()
                if not raw_t:
                    continue
                if qnum_re.match(raw_t):
                    break
                _replace_para_with_highlighted_answer(cand_p, clean_answer)
                return True
        return False

    for entry in comment_list:
        question_text = entry.get("questionText", "")
        user_comment = str(entry.get("userComment") or "").strip()
        final_answer = str(entry.get("finalAnswer") or "").strip()
        original_responses = entry.get("originalResponses") or []
        if not question_text or (not user_comment and not final_answer):
            continue
        paragraph = _find_para(question_text)
        if paragraph is None:
            not_found.append(question_text[:60])
            continue

        if final_answer:
            if _find_and_replace_response(paragraph, final_answer, original_responses):
                replaced_answers += 1

        if not user_comment:
            continue

        comment_id = next_id + injected
        comment_el = etree.Element(f"{W}comment")
        comment_el.set(f"{W}id", str(comment_id))
        comment_el.set(f"{W}author", "QA Reviewer")
        comment_el.set(f"{W}date", date_str)
        comment_el.set(f"{W}initials", "QR")

        comment_p = etree.Element(f"{W}p")
        comment_ppr = etree.Element(f"{W}pPr")
        comment_style = etree.Element(f"{W}pStyle")
        comment_style.set(f"{W}val", "CommentText")
        comment_ppr.append(comment_style)
        comment_p.append(comment_ppr)

        annotation_run = etree.Element(f"{W}r")
        annotation_rpr = etree.Element(f"{W}rPr")
        annotation_style = etree.Element(f"{W}rStyle")
        annotation_style.set(f"{W}val", "CommentReference")
        annotation_rpr.append(annotation_style)
        annotation_run.append(annotation_rpr)
        annotation_run.append(etree.Element(f"{W}annotationRef"))
        comment_p.append(annotation_run)

        text_run = etree.Element(f"{W}r")
        text_el = etree.Element(f"{W}t")
        text_el.set(f"{{{XNSS}}}space", "preserve")
        text_el.text = user_comment
        text_run.append(text_el)
        comment_p.append(text_run)
        comment_el.append(comment_p)
        comments_tree.append(comment_el)

        comment_start = etree.Element(f"{W}commentRangeStart")
        comment_start.set(f"{W}id", str(comment_id))
        insert_pos = 1 if (len(paragraph) > 0 and paragraph[0].tag == f"{W}pPr") else 0
        paragraph.insert(insert_pos, comment_start)
        comment_end = etree.Element(f"{W}commentRangeEnd")
        comment_end.set(f"{W}id", str(comment_id))
        paragraph.append(comment_end)
        reference_run = etree.Element(f"{W}r")
        reference_rpr = etree.SubElement(reference_run, f"{W}rPr")
        reference_style = etree.SubElement(reference_rpr, f"{W}rStyle")
        reference_style.set(f"{W}val", "CommentReference")
        reference = etree.SubElement(reference_run, f"{W}commentReference")
        reference.set(f"{W}id", str(comment_id))
        paragraph.append(reference_run)
        injected += 1

    def _xml_bytes(tree):
        return etree.tostring(tree, xml_declaration=True, encoding="UTF-8", standalone=True)

    out_buf = io.BytesIO()
    with zipfile.ZipFile(out_buf, "w", zipfile.ZIP_DEFLATED) as out_zip:
        for name in in_zip.namelist():
            if name == "word/document.xml":
                out_zip.writestr(name, _xml_bytes(doc_tree))
            elif name == "word/comments.xml":
                out_zip.writestr(name, _xml_bytes(comments_tree))
            elif name == "[Content_Types].xml" and not comments_existed and injected:
                ct_tree = etree.fromstring(in_zip.read(name))
                override = etree.SubElement(ct_tree, f"{{{CT_NS}}}Override")
                override.set("PartName", "/word/comments.xml")
                override.set("ContentType", COMMENTS_CT_VAL)
                out_zip.writestr(name, _xml_bytes(ct_tree))
            elif name == "word/_rels/document.xml.rels" and not comments_existed and injected:
                rels_tree = etree.fromstring(in_zip.read(name))
                used_ids = {el.get("Id", "") for el in rels_tree}
                rel_id = next(f"rId{i}" for i in range(100, 999) if f"rId{i}" not in used_ids)
                rel = etree.SubElement(rels_tree, f"{{{RELS_NS}}}Relationship")
                rel.set("Id", rel_id)
                rel.set("Type", COMMENTS_REL_TYPE)
                rel.set("Target", "comments.xml")
                out_zip.writestr(name, _xml_bytes(rels_tree))
            else:
                out_zip.writestr(name, in_zip.read(name))
        if not comments_existed and injected:
            out_zip.writestr("word/comments.xml", _xml_bytes(comments_tree))

    in_zip.close()
    out_buf.seek(0)
    return out_buf, injected, replaced_answers, not_found
