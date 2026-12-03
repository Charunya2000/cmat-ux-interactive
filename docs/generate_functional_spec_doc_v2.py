"""
CMAT Enterprise Functional Specification generator (v2)

Builds a client-ready Word document with rendered flow diagrams (PNG) and
deep-dive sections on decision engines and enterprise data pipelines.
"""

from __future__ import annotations

from datetime import date
from pathlib import Path

import matplotlib.pyplot as plt
from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt, RGBColor
from matplotlib.patches import FancyArrowPatch, FancyBboxPatch

from spec_diagram_builder import build_all as build_all_diagrams


DOCS_DIR = Path(__file__).resolve().parent
DIAGRAMS_DIR = DOCS_DIR / "spec_diagrams"
DIAGRAMS_DIR.mkdir(exist_ok=True)
OUTPUT_PATH = DOCS_DIR / "CMAT_Enterprise_Functional_Specification_v2.1.docx"


BRAND_PRIMARY = "#003B71"
BRAND_ACCENT = "#006BA6"
BRAND_SOFT = "#E6F1FB"
BRAND_MUTED = "#556A80"


# ─────────────────────────────────────────────────────────────────────────────
# Diagram helpers
# ─────────────────────────────────────────────────────────────────────────────

NODE_STYLES = {
    "start": {"facecolor": "#003B71", "edgecolor": "#00284D", "textcolor": "white"},
    "process": {"facecolor": "#E6F1FB", "edgecolor": "#1E63A8", "textcolor": "#0B2340"},
    "engine": {"facecolor": "#F0E6FB", "edgecolor": "#7C3AED", "textcolor": "#2C1361"},
    "backend": {"facecolor": "#E4F7EE", "edgecolor": "#059669", "textcolor": "#0F3D2E"},
    "llm": {"facecolor": "#FFF4E5", "edgecolor": "#D97706", "textcolor": "#5A2E00"},
    "decision": {"facecolor": "#FEF3C7", "edgecolor": "#B45309", "textcolor": "#4E2A05"},
    "output": {"facecolor": "#DFEAF7", "edgecolor": "#003B71", "textcolor": "#0B2340"},
}


def _draw_node(ax, x, y, w, h, text, style="process"):
    style_config = NODE_STYLES.get(style, NODE_STYLES["process"])
    box = FancyBboxPatch(
        (x - w / 2, y - h / 2),
        w,
        h,
        boxstyle="round,pad=0.02,rounding_size=0.08",
        linewidth=1.4,
        facecolor=style_config["facecolor"],
        edgecolor=style_config["edgecolor"],
    )
    ax.add_patch(box)
    ax.text(
        x,
        y,
        text,
        ha="center",
        va="center",
        fontsize=8.5,
        color=style_config["textcolor"],
        wrap=True,
    )


def _draw_arrow(ax, x1, y1, x2, y2, label=None):
    arrow = FancyArrowPatch(
        (x1, y1),
        (x2, y2),
        arrowstyle="-|>",
        mutation_scale=12,
        linewidth=1.3,
        color="#334155",
    )
    ax.add_patch(arrow)
    if label:
        mx, my = (x1 + x2) / 2, (y1 + y2) / 2
        ax.text(
            mx + 0.05,
            my + 0.05,
            label,
            fontsize=7.5,
            color="#334155",
            ha="left",
            va="bottom",
        )


def _init_canvas(title, width=10.0, height=6.0):
    fig, ax = plt.subplots(figsize=(width, height))
    ax.set_xlim(0, width)
    ax.set_ylim(0, height)
    ax.axis("off")
    ax.set_title(title, fontsize=12, color=BRAND_PRIMARY, weight="bold", pad=10)
    return fig, ax


def _save(fig, filename):
    path = DIAGRAMS_DIR / filename
    fig.savefig(path, dpi=180, bbox_inches="tight", facecolor="white")
    plt.close(fig)
    return path


def diagram_system_overview():
    fig, ax = _init_canvas("Figure 1 — System Overview", 11.0, 6.5)
    W, H = 2.4, 0.9
    _draw_node(ax, 1.8, 5.5, W, H, "User\n(RFP Team)", style="start")
    _draw_node(ax, 5.5, 5.5, W, H, "React + Vite Frontend\n(AgentDesk.jsx)", style="process")
    _draw_node(ax, 9.5, 5.5, W, H, "Agent Orchestrators\nruntime tasks", style="engine")

    _draw_node(ax, 1.8, 3.5, W, H, "Uploaded Documents\nPDF · DOCX · XLSX · CSV", style="output")
    _draw_node(ax, 5.5, 3.5, W, H, "FastAPI Backend\n(parse_file.py)", style="backend")
    _draw_node(ax, 9.5, 3.5, W, H, "Azure OpenAI GPT\n(backend-only credentials)", style="llm")

    _draw_node(ax, 1.8, 1.5, W, H, "Intake Rules Engine\n(rulesEngine.js)", style="engine")
    _draw_node(ax, 5.5, 1.5, W, H, "QA Review Engine\n(qaEngine.js)", style="engine")
    _draw_node(ax, 9.5, 1.5, W, H, "Scoring Engine\n(scoringEngine.js)", style="engine")

    _draw_arrow(ax, 1.8, 5.05, 5.5, 5.05)
    _draw_arrow(ax, 5.5, 5.05, 9.5, 5.05)
    _draw_arrow(ax, 1.8, 3.95, 1.8, 3.95)
    _draw_arrow(ax, 5.5, 5.05, 5.5, 3.95)
    _draw_arrow(ax, 5.5, 3.05, 9.5, 3.05, label="LLM extraction / grounded Q&A")
    _draw_arrow(ax, 9.5, 5.05, 9.5, 3.95)
    _draw_arrow(ax, 1.8, 3.05, 1.8, 1.95)
    _draw_arrow(ax, 5.5, 3.05, 5.5, 1.95)
    _draw_arrow(ax, 9.5, 3.05, 9.5, 1.95)
    _draw_arrow(ax, 1.8, 3.05, 5.5, 3.95, label="upload")

    return _save(fig, "01_system_overview.png")


def diagram_intake_flow():
    fig, ax = _init_canvas("Figure 2 — Intake and Assignment Agent End-to-End Flow", 11.0, 8.5)
    W, H = 2.4, 0.75

    steps = [
        (1.8, 7.6, "1. Upload RFP / RFI / RFR", "start"),
        (5.5, 7.6, "2. Frontend parse\n(fileParser.js)", "process"),
        (9.2, 7.6, "3. Backend parse\n(parse_file.py)", "backend"),
        (9.2, 6.1, "4. Azure OpenAI GPT\nprofile extraction", "llm"),
        (5.5, 6.1, "5. Contract validation\n(validate_intake_extraction_contract)", "backend"),
        (1.8, 6.1, "6. Semantic enrichment\n(enrich_intake_profile)", "backend"),
        (1.8, 4.6, "7. Frontend normalization\n(normalizeProfile)", "engine"),
        (5.5, 4.6, "8. Missing critical fields?", "decision"),
        (9.2, 4.6, "9. Prompt user for updates\n(ClassificationPromptCard)", "output"),
        (1.8, 3.1, "10. Score complexity\n(scoreComplexity)", "engine"),
        (5.5, 3.1, "11. Detect risks & routing\n(detectRisks + specialHandling)", "engine"),
        (9.2, 3.1, "12. Source route\n(sourceAssignmentRoute)", "engine"),
        (1.8, 1.6, "13. Recommend PC\n(recommendPC + scoreCandidate)", "engine"),
        (5.5, 1.6, "14. Support / alternates\n(support pool + alternates)", "engine"),
        (9.2, 1.6, "15. Recommendation card\n(formatRecommendation)", "output"),
    ]
    for x, y, label, style in steps:
        _draw_node(ax, x, y, W, H, label, style=style)

    def link(a, b, lbl=None):
        _draw_arrow(ax, steps[a][0], steps[a][1] - H / 2, steps[b][0], steps[b][1] + H / 2, lbl)

    def link_side(a, b, lbl=None):
        _draw_arrow(ax, steps[a][0] + W / 2, steps[a][1], steps[b][0] - W / 2, steps[b][1], lbl)

    link_side(0, 1)
    link_side(1, 2)
    _draw_arrow(ax, steps[2][0], steps[2][1] - H / 2, steps[3][0], steps[3][1] + H / 2)
    _draw_arrow(ax, steps[3][0] - W / 2, steps[3][1], steps[4][0] + W / 2, steps[4][1])
    _draw_arrow(ax, steps[4][0] - W / 2, steps[4][1], steps[5][0] + W / 2, steps[5][1])
    _draw_arrow(ax, steps[5][0], steps[5][1] - H / 2, steps[6][0], steps[6][1] + H / 2)
    link_side(6, 7)
    _draw_arrow(ax, steps[7][0] + W / 2, steps[7][1], steps[8][0] - W / 2, steps[8][1], "yes")
    _draw_arrow(ax, steps[7][0], steps[7][1] - H / 2, steps[10][0], steps[10][1] + H / 2, "no")
    _draw_arrow(ax, steps[8][0], steps[8][1] - H / 2, steps[11][0], steps[11][1] + H / 2, "resume")
    _draw_arrow(ax, steps[6][0], steps[6][1] - H / 2, steps[9][0], steps[9][1] + H / 2)
    link_side(9, 10)
    link_side(10, 11)
    _draw_arrow(ax, steps[11][0], steps[11][1] - H / 2, steps[12][0], steps[12][1] + H / 2)
    link_side(12, 13)
    link_side(13, 14)

    return _save(fig, "02_intake_flow.png")


def diagram_scoring_pipeline():
    fig, ax = _init_canvas("Figure 3 — Scoring Engine Pipeline", 11.0, 7.5)
    W, H = 2.5, 0.8

    layout = [
        (1.7, 6.6, "Draft Proposal Upload", "start"),
        (5.5, 6.6, "Extract Q/A structure\n(extractQaItems)", "engine"),
        (9.3, 6.6, "Detect financial sections\n(FINANCIAL_TOPIC_PATTERNS)", "engine"),
        (1.7, 5.0, "Rubric provided?", "decision"),
        (5.5, 5.0, "Rubric evaluation\n(client rubric)", "engine"),
        (9.3, 5.0, "Default 5-dimension score\n(SCORING_DIMENSIONS)", "engine"),
        (1.7, 3.4, "Completeness (20)", "process"),
        (4.0, 3.4, "Specificity (20)", "process"),
        (6.3, 3.4, "Relevance (20)", "process"),
        (8.6, 3.4, "Persuasiveness (20)", "process"),
        (10.9, 3.4, "Compliance (20)", "process"),
        (3.0, 1.8, "Weak-question detection\n(WeakQuestion signals)", "engine"),
        (7.0, 1.8, "Deep-dive rationale +\nevidence surfacing", "engine"),
        (10.5, 1.8, "Scoring card + gaps\n(runScoringTask output)", "output"),
    ]
    for x, y, label, style in layout:
        _draw_node(ax, x, y, W, H, label, style=style)

    def down(a, b):
        _draw_arrow(ax, layout[a][0], layout[a][1] - H / 2, layout[b][0], layout[b][1] + H / 2)

    def right(a, b, lbl=None):
        _draw_arrow(ax, layout[a][0] + W / 2, layout[a][1], layout[b][0] - W / 2, layout[b][1], lbl)

    right(0, 1)
    right(1, 2)
    down(1, 3)
    right(3, 4, "yes")
    _draw_arrow(ax, layout[3][0], layout[3][1] - H / 2, layout[5][0] - W / 2, layout[5][1], "no")
    down(5, 6)
    _draw_arrow(ax, layout[5][0], layout[5][1] - H / 2, layout[7][0], layout[7][1] + H / 2)
    _draw_arrow(ax, layout[5][0], layout[5][1] - H / 2, layout[8][0], layout[8][1] + H / 2)
    _draw_arrow(ax, layout[5][0], layout[5][1] - H / 2, layout[9][0], layout[9][1] + H / 2)
    _draw_arrow(ax, layout[5][0], layout[5][1] - H / 2, layout[10][0], layout[10][1] + H / 2)
    down(6, 11)
    down(9, 12)
    down(10, 13)
    return _save(fig, "03_scoring_pipeline.png")


def diagram_qa_flow():
    fig, ax = _init_canvas("Figure 4 — QA Review Agent Logic", 11.0, 7.0)
    W, H = 2.6, 0.8
    layout = [
        (1.8, 6.2, "Draft Uploaded", "start"),
        (5.5, 6.2, "Parse (local or backend)", "process"),
        (9.2, 6.2, "Extract Q/A items\n(extractStructuredQaItems)", "engine"),
        (1.8, 4.6, "Readiness checks\n(TBD / placeholders)", "engine"),
        (5.5, 4.6, "Confidentiality checks\n(internal-only markers)", "engine"),
        (9.2, 4.6, "Parsing gaps\n(unsupported file list)", "engine"),
        (1.8, 3.0, "Style-guide terms\n(KP terminology)", "engine"),
        (5.5, 3.0, "Formatting & encoding\n(double space, artifacts)", "engine"),
        (9.2, 3.0, "Voice & tone\n(passive voice signals)", "engine"),
        (1.8, 1.4, "Severity classification\nHigh / Medium / Low", "process"),
        (5.5, 1.4, "Readiness score (0-100)\n(readinessScore)", "engine"),
        (9.2, 1.4, "QA Review Output\n(formatQaReview)", "output"),
    ]
    for x, y, label, style in layout:
        _draw_node(ax, x, y, W, H, label, style=style)

    def right(a, b):
        _draw_arrow(ax, layout[a][0] + W / 2, layout[a][1], layout[b][0] - W / 2, layout[b][1])

    def down(a, b):
        _draw_arrow(ax, layout[a][0], layout[a][1] - H / 2, layout[b][0], layout[b][1] + H / 2)

    right(0, 1); right(1, 2)
    down(2, 5); right(3, 4); right(4, 5)
    down(3, 6); down(4, 7); down(5, 8)
    right(6, 7); right(7, 8)
    down(6, 9); down(7, 10); down(8, 11)
    right(9, 10); right(10, 11)
    return _save(fig, "04_qa_flow.png")


def diagram_complexity_scoring():
    fig, ax = _init_canvas("Figure 5 — Complexity Scoring Formula (Intake Agent)", 10.5, 5.5)
    W, H = 2.4, 0.9
    layout = [
        (1.4, 4.6, "Content signals\n(SME, rates-only,\ncompliance count)", "engine"),
        (4.0, 4.6, "Volume score\n(≤25 → 1, ≤50 → 2,\n≤100 → 3, ≤200 → 4, else 5)", "engine"),
        (6.6, 4.6, "Opportunity score\n(New/At-Risk → 5, RFR → 1,\nExpansion/Multi-State → 3)", "engine"),
        (9.2, 4.6, "Additional score\n(>6 markets, urgency,\nbinder/hardcopy → 5)", "engine"),
        (5.3, 2.7, "Weighted:\n0.4·Content + 0.3·Volume +\n0.2·Opportunity + 0.1·Additional", "process"),
        (5.3, 1.0, "Complexity Level 1–5\nround(weighted)", "output"),
    ]
    for x, y, label, style in layout:
        _draw_node(ax, x, y, W, H, label, style=style)

    for i in range(4):
        _draw_arrow(ax, layout[i][0], layout[i][1] - H / 2, layout[4][0], layout[4][1] + H / 2)
    _draw_arrow(ax, layout[4][0], layout[4][1] - H / 2, layout[5][0], layout[5][1] + H / 2)
    return _save(fig, "05_complexity_scoring.png")


def diagram_pc_recommendation():
    fig, ax = _init_canvas("Figure 6 — Proposal Consultant Recommendation Scoring", 11.0, 6.5)
    W, H = 2.5, 0.85
    layout = [
        (1.6, 5.6, "Normalized profile +\ncomplexity level", "process"),
        (5.4, 5.6, "requiredPcLevels()\nlevel-eligible pool", "engine"),
        (9.2, 5.6, "profileSkillTags()\nrequested skill/market tags", "engine"),
        (1.6, 3.9, "sourceAssignmentRoute()\ncapsule / preferred names", "engine"),
        (5.4, 3.9, "PTO overlap check\n(overlapsWindow)", "engine"),
        (9.2, 3.9, "scoreCandidate() sums:\nlevel(25) + skill(25) +\ncapacity(20) + PTO(15) +\nworkload(5) + history(10)", "engine"),
        (1.6, 2.0, "Lead PC selected", "output"),
        (5.4, 2.0, "Support PC if\ncomplexity ≥ 3 /\nmulti-market /\nvolume > 50", "output"),
        (9.2, 2.0, "3 alternates + rationale +\nblocking warnings", "output"),
    ]
    for x, y, label, style in layout:
        _draw_node(ax, x, y, W, H, label, style=style)

    _draw_arrow(ax, layout[0][0] + W / 2, layout[0][1], layout[1][0] - W / 2, layout[1][1])
    _draw_arrow(ax, layout[1][0] + W / 2, layout[1][1], layout[2][0] - W / 2, layout[2][1])
    for i in range(3):
        _draw_arrow(ax, layout[i][0], layout[i][1] - H / 2, layout[i + 3][0], layout[i + 3][1] + H / 2)
    _draw_arrow(ax, layout[3][0] + W / 2, layout[3][1], layout[4][0] - W / 2, layout[4][1])
    _draw_arrow(ax, layout[4][0] + W / 2, layout[4][1], layout[5][0] - W / 2, layout[5][1])
    _draw_arrow(ax, layout[5][0], layout[5][1] - H / 2, layout[8][0], layout[8][1] + H / 2)
    _draw_arrow(ax, layout[4][0], layout[4][1] - H / 2, layout[7][0], layout[7][1] + H / 2)
    _draw_arrow(ax, layout[3][0], layout[3][1] - H / 2, layout[6][0], layout[6][1] + H / 2)
    return _save(fig, "06_pc_recommendation.png")


def diagram_security():
    fig, ax = _init_canvas("Figure 7 — Security and Secret Isolation", 10.0, 4.5)
    W, H = 2.4, 0.9
    _draw_node(ax, 1.6, 2.5, W, H, "Browser (React)\nno LLM secrets", style="process")
    _draw_node(ax, 5.0, 2.5, W, H, "FastAPI backend\nholds credentials", style="backend")
    _draw_node(ax, 8.4, 2.5, W, H, "Azure OpenAI GPT\n(vaulted keys)", style="llm")
    _draw_node(ax, 5.0, 0.9, W, H, ".env files backend-only\nsource_files not committed", style="output")
    _draw_arrow(ax, 1.6 + W / 2, 2.5, 5.0 - W / 2, 2.5, "HTTPS (files, chat, streams)")
    _draw_arrow(ax, 5.0 + W / 2, 2.5, 8.4 - W / 2, 2.5, "server-to-server")
    _draw_arrow(ax, 5.0, 2.05, 5.0, 1.35, "gitignore + config")
    return _save(fig, "07_security.png")


# ─────────────────────────────────────────────────────────────────────────────
# Document helpers
# ─────────────────────────────────────────────────────────────────────────────

def set_cell_shading(cell, fill_hex: str) -> None:
    tc_pr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill_hex)
    tc_pr.append(shd)


def add_heading(document: Document, text: str, level: int = 1) -> None:
    heading = document.add_heading(text, level=level)
    if heading.runs:
        heading.runs[0].font.color.rgb = RGBColor(0x00, 0x3B, 0x71)


def add_paragraph(document: Document, text: str) -> None:
    p = document.add_paragraph(text)
    p.paragraph_format.space_after = Pt(6)


def add_bullets(document: Document, items: list[str]) -> None:
    for item in items:
        p = document.add_paragraph(item, style="List Bullet")
        p.paragraph_format.space_after = Pt(3)


def add_table(document: Document, headers: list[str], rows: list[list[str]]) -> None:
    table = document.add_table(rows=1, cols=len(headers))
    table.alignment = WD_TABLE_ALIGNMENT.LEFT
    table.style = "Table Grid"
    hdr_cells = table.rows[0].cells
    for idx, header in enumerate(headers):
        hdr_cells[idx].text = header
        set_cell_shading(hdr_cells[idx], "DCE6F1")
        for run in hdr_cells[idx].paragraphs[0].runs:
            run.bold = True
    for row in rows:
        row_cells = table.add_row().cells
        for idx, value in enumerate(row):
            row_cells[idx].text = value


def add_figure(document: Document, image_path: Path, caption: str) -> None:
    document.add_picture(str(image_path), width=Inches(6.6))
    caption_p = document.add_paragraph()
    caption_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run = caption_p.add_run(caption)
    run.italic = True
    run.font.size = Pt(9)
    caption_p.paragraph_format.space_after = Pt(8)


def add_screenshot_placeholder_layout(
    document: Document,
    section_title: str,
    intro_text: str,
    placeholders: list[tuple[str, str, str]],
) -> None:
    """Add a structured screenshot plan section with user-replaceable placeholders."""

    add_heading(document, section_title, level=3)
    add_paragraph(document, intro_text)
    add_table(
        document,
        ["Screenshot Slot", "Layout and Content", "Caption Guidance"],
        [[slot, layout, caption] for slot, layout, caption in placeholders],
    )
    add_bullets(
        document,
        [
            "Insert each screenshot directly below this table using a consistent width (recommended: 6.2-6.6 inches).",
            "Place the provided caption text under each screenshot and update wording only if UI labels changed.",
            "Redact client names or sensitive values before client distribution when required.",
        ],
    )


# ─────────────────────────────────────────────────────────────────────────────
# Document build
# ─────────────────────────────────────────────────────────────────────────────

def build_document() -> Path:
    # Render diagrams using the redesigned clean builder
    fig_paths = build_all_diagrams(DIAGRAMS_DIR)

    doc = Document()
    section = doc.sections[0]
    section.left_margin = Inches(0.8)
    section.right_margin = Inches(0.8)
    section.top_margin = Inches(0.8)
    section.bottom_margin = Inches(0.8)

    base = doc.styles["Normal"]
    base.font.name = "Calibri"
    base.font.size = Pt(11)

    # ── Cover page ──────────────────────────────────────────────────────────
    title_p = doc.add_paragraph()
    title_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run = title_p.add_run("Functional Specification")
    run.bold = True
    run.font.size = Pt(30)
    run.font.color.rgb = RGBColor(0x00, 0x3B, 0x71)

    subtitle_p = doc.add_paragraph()
    subtitle_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run = subtitle_p.add_run("CMAT AI Assistant\nEnterprise Client Submission")
    run.font.size = Pt(16)
    run.font.color.rgb = RGBColor(0x1E, 0x63, 0xA8)

    doc.add_paragraph()
    scope_p = doc.add_paragraph()
    scope_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    scope_run = scope_p.add_run(
        "Three-Agent Platform: Intake and Assignment · QA Review · RFP Scoring\n"
        "Deep-Dive Edition with Decision Engines and Flow Diagrams"
    )
    scope_run.font.size = Pt(12)
    scope_run.font.color.rgb = RGBColor(0x33, 0x4E, 0x68)

    doc.add_paragraph()
    meta_p = doc.add_paragraph()
    meta_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    meta_run = meta_p.add_run(
        f"Version: 2.0 (Executive/Council Review)\n"
        f"Date: {date.today().isoformat()}\n"
        "Prepared by: CMAT Product and Engineering"
    )
    meta_run.font.size = Pt(11)

    doc.add_page_break()

    # ── Document control ────────────────────────────────────────────────────
    add_heading(doc, "Document Control", level=1)
    add_table(
        doc,
        ["Field", "Value"],
        [
            ["Document Title", "CMAT AI Assistant Functional Specification"],
            ["Audience", "Executive sponsors, council members, client review board"],
            ["Version", "2.0"],
            ["Status", "For Approval"],
            ["Date", date.today().isoformat()],
            ["Prepared By", "CMAT Product and Engineering"],
            ["Confidentiality", "Internal and Client-Confidential"],
        ],
    )
    doc.add_paragraph()
    add_heading(doc, "Revision History", level=2)
    add_table(
        doc,
        ["Version", "Date", "Author", "Change Summary"],
        [
            ["1.0", date.today().isoformat(), "CMAT Product and Engineering", "Initial enterprise submission draft."],
            ["2.0", date.today().isoformat(), "CMAT Product and Engineering", "Added flow diagrams, deep-dive engine logic, and executive-oriented approvals content."],
        ],
    )

    # ── 1. Executive summary ────────────────────────────────────────────────
    add_heading(doc, "1. Executive Summary", level=1)
    add_paragraph(
        doc,
        "The CMAT AI Assistant is a three-agent workflow platform that accelerates proposal intake, quality assurance, and scoring for RFP, RFI, and RFR responses. "
        "The platform combines deterministic, source-grounded business rules with secure Azure OpenAI GPT extraction and grounded question-answering. "
        "Decisions such as Proposal Consultant recommendation, complexity scoring, and rubric evaluation are owned by transparent rule engines — the LLM is used to read, structure, and explain documents, not to make final decisions."
    )
    add_paragraph(
        doc,
        "This document is intended for executive and council review. It explains the workflow, decision logic, and safety controls in enough depth for reviewers to understand not just what the system does, but exactly how and why it produces each output."
    )

    add_heading(doc, "2. Business Objectives and Outcomes", level=1)
    add_table(
        doc,
        ["Objective", "Outcome", "How the System Delivers"],
        [
            ["Reduce intake and routing effort", "Faster time from received RFP to assigned Proposal Consultant", "Deterministic complexity scoring + Proposal Consultant recommendation with PTO and capacity awareness"],
            ["Improve consistency of QA reviews", "Fewer escalations and rework cycles pre-submission", "Rule-based QA checks aligned to KP style/proofreading guidance plus severity classification"],
            ["Reduce submission risk", "Stronger, more competitive proposals with fewer blockers", "Rubric scoring, weak-question detection, deep-dive rationale, and gap surfacing"],
            ["Preserve enterprise trust and security", "Client-approved AI usage posture", "Service-side LLM credentials, managed secret storage, deterministic decision layers, auditable logic paths"],
        ],
    )

    add_heading(doc, "3. In Scope and Out of Scope", level=1)
    add_heading(doc, "3.1 In Scope", level=2)
    add_bullets(
        doc,
        [
            "Intake and Assignment Agent: RFP triage, profile extraction, complexity scoring, risk detection, and Proposal Consultant recommendation.",
            "QA Review Agent: readiness, confidentiality, style/terminology, formatting, and consistency review of draft proposals.",
            "RFP Scoring Agent: rubric evaluation, default 5-dimension scoring, weak-question detection, and deep-dive analysis.",
            "Session management: search, rename, pinning, ordering, and session persistence controls.",
            "Streaming user experience: progress snippets and live status for long-running tasks.",
            "Document ingestion for PDF, Word, Excel, CSV, TXT with contract validation.",
        ],
    )
    add_heading(doc, "3.2 Out of Scope", level=2)
    add_bullets(
        doc,
        [
            "Automatic submission to external procurement or client portals.",
            "Final legal or compliance sign-off; the agents assist reviewers, not replace them.",
            "Full enterprise identity federation beyond current runtime setup; SSO integration is roadmap work.",
        ],
    )

    # ── 4. System architecture ─────────────────────────────────────────────
    add_heading(doc, "4. System Architecture", level=1)
    add_paragraph(
        doc,
        "The platform is composed of a browser-based React/Vite frontend, a set of application services that expose ingestion, orchestration, and streaming endpoints, and Azure OpenAI GPT accessed only from the service layer. "
        "At production deployment, uploaded artifacts and extracted profiles are persisted through managed data pipelines into MongoDB for structured storage and Azure AI Search for retrieval-augmented lookups. "
        "Domain logic is split across three engine modules so each agent's decisions are transparent and testable."
    )
    add_figure(doc, fig_paths[0], "Figure 1. System overview showing user, frontend, application services, LLM provider, and the three engine layers.")

    add_paragraph(
        doc,
        "Figure 1a expands the same picture into a layered enterprise architecture. Each tier represents a well-known deployment boundary — users, presentation, access, application services, decision engines, AI provider, data and retrieval, and governance — with cross-tier flows shown explicitly."
    )
    add_figure(doc, fig_paths[1], "Figure 1a. Layered enterprise architecture showing each deployment tier, primary request flow, and the data and retrieval layer backed by MongoDB and Azure AI Search.")

    add_table(
        doc,
        ["Layer", "Technology / Pattern", "Primary Responsibility"],
        [
            ["Presentation", "React + Vite single-page application", "Agent UI, chat sessions, file upload, quick actions, live status snippets"],
            ["Orchestration", "Agent task orchestrators (intake, QA, scoring)", "Agent-specific workflow orchestration, streaming, and response formatting"],
            ["Decision Engines", "Deterministic rule modules (intake, QA, scoring)", "Deterministic scoring, routing, QA checks, and recommendation logic"],
            ["Application Services", "Ingestion, orchestration, and streaming endpoints", "Document parsing, profile extraction, secure LLM routing, guardrails, chat streaming"],
            ["Data & Retrieval", "Azure AI Search (indexing and RAG) and MongoDB (structured storage) via managed pipelines", "Persist uploads, extracted profiles, and reference data; power retrieval-augmented lookups"],
            ["LLM Provider", "Azure OpenAI GPT (service-side credentials)", "Structured extraction and grounded natural-language answer generation"],
        ],
    )

    # ── 5. End-to-end flow ─────────────────────────────────────────────────
    add_heading(doc, "5. End-to-End Intake Workflow", level=1)
    add_paragraph(
        doc,
        "Figure 2 shows the complete intake flow from document upload to a formatted Proposal Consultant recommendation card. "
        "Every deterministic step is owned by a named function in a versioned rules engine so the decision path is fully auditable."
    )
    add_figure(doc, fig_paths[2], "Figure 2. Intake and Assignment Agent workflow from upload through recommendation.")

    add_table(
        doc,
        ["Step", "Owner", "Purpose"],
        [
            ["Upload", "Frontend upload handler", "Session creation, file registration, and upload UI"],
            ["Parse", "Document ingestion pipeline", "Local-first parsing with service-side extraction for complex documents"],
            ["LLM Extraction", "Intake extraction service", "Structured intake profile generation"],
            ["Contract Validation", "Extraction contract validator", "Reject or repair malformed LLM output"],
            ["Enrichment", "Profile enrichment service", "Semantic corrections (e.g. network adequacy handling)"],
            ["Normalize", "Profile normalization", "Canonicalize markets, request/opportunity types, business line, product"],
            ["Missing Field Prompt", "Classification prompt logic", "Prompt for required classification data before recommending"],
            ["Complexity", "Intake decision engine", "Deterministic 1-5 complexity score with weighted components"],
            ["Risks / Routing", "Intake decision engine", "Flag routing, huddle, or director consultation needs"],
            ["Recommend", "PC recommendation engine", "Score, filter, and rank the PC roster"],
            ["Present", "Recommendation formatter", "Explainable output card with rationale, alternates, and factors"],
        ],
    )

    # ── 6. Agent specifications ────────────────────────────────────────────
    add_heading(doc, "6. Agent Functional Specifications", level=1)

    add_heading(doc, "6.1 Intake and Assignment Agent", level=2)
    add_paragraph(
        doc,
        "Purpose: Triage incoming RFP/RFI/RFR documents, structure them into an intake profile, and recommend a Proposal Consultant using explainable rules."
    )
    add_table(
        doc,
        ["Capability", "Behavior", "Primary Output"],
        [
            ["Document Intake", "Accepts multi-format uploads; parses locally where possible, otherwise uses the service-side ingestion pipeline.", "Structured raw text and metadata"],
            ["Profile Extraction", "LLM extracts client/broker/request context under contract-validated schema.", "Normalized intake profile"],
            ["Complexity Scoring", "Weighted formula on content, volume, opportunity, and additional factors.", "Level 1-5 with reasoning"],
            ["Risk Detection", "Rule-based checks for deadlines, multi-market, compliance-heavy content, and rates/UW work.", "Ranked list of risks with severity"],
            ["Assignment Routing", "Applies capsule and preferred name rules from PC Assignment Guidelines.", "Routing recommendations, cross-capsule warnings"],
            ["PC Recommendation", "Scores level, skills, capacity, PTO, workload, and history to produce a lead, support, and alternates.", "Recommendation card with rationale"],
        ],
    )

    add_heading(doc, "6.2 QA Review Agent", level=2)
    add_paragraph(
        doc,
        "Purpose: Perform quality, style, formatting, and readiness review of draft proposal responses so human reviewers can focus on substance."
    )
    add_table(
        doc,
        ["Capability", "Behavior", "Primary Output"],
        [
            ["Readiness Checks", "Detects TBD, placeholder, insert-here, and unresolved markers.", "High-severity readiness issues"],
            ["Confidentiality Checks", "Flags internal notes, reviewer instructions, and do-not-send markers.", "High-severity confidentiality issues"],
            ["Parsing Guardrails", "Reports unsupported files or content that could not be parsed locally.", "Parsing coverage alerts"],
            ["Style-Guide Terminology", "Enforces KP style guide rules such as avoiding internal acronyms and preferred member-services terminology.", "Medium-severity style issues"],
            ["Formatting & Encoding", "Detects double spacing, mixed apostrophes, broken encoding artifacts.", "Low-severity formatting issues"],
            ["Voice & Tone", "Flags likely passive voice against KP proofreading guidance.", "Low-severity tone issues"],
            ["Readiness Score", "Aggregates severity counts into a 0-100 readiness score using bounded deductions.", "Readiness score and breakdown"],
        ],
    )

    add_screenshot_placeholder_layout(
        doc,
        "6.2.1 QA Review Agent Screen Layout and Image Placeholders",
        "Use the slots below to insert QA agent screenshots in a consistent narrative order: input, findings, and remediation.",
        [
            (
                "QA-IMG-01: QA Start Screen",
                "Show QA mode selected with uploaded draft file(s), prompt area, and run action visible.",
                "Figure QA-1. QA Review Agent start screen with draft document selection and run controls.",
            ),
            (
                "QA-IMG-02: Findings Summary View",
                "Show readiness score, severity distribution, and top issues summary card.",
                "Figure QA-2. QA summary output showing readiness score and prioritized issue counts.",
            ),
            (
                "QA-IMG-03: Detailed Issue List",
                "Show categorized issues (high/medium/low) with evidence snippets and affected sections.",
                "Figure QA-3. Detailed QA findings grouped by severity with evidence context.",
            ),
            (
                "QA-IMG-04: Recommended Fixes / Next Actions",
                "Show suggested edits or reviewer next-step guidance panel.",
                "Figure QA-4. QA remediation guidance with actionable next steps.",
            ),
        ],
    )

    add_heading(doc, "6.3 RFP Scoring Agent", level=2)
    add_paragraph(
        doc,
        "Purpose: Evaluate final draft responses against rubric dimensions and surface weak areas that could affect scoring or win probability."
    )
    add_table(
        doc,
        ["Capability", "Behavior", "Primary Output"],
        [
            ["Q/A Structure Extraction", "Parses Q1/Response and numbered-paragraph formats to isolate response text per question.", "Structured Q/A items"],
            ["Financial Segmentation", "Detects fee, rate, pricing, and stability content; excludes it from quality scoring.", "Financial section flags for Sales/UW input"],
            ["Rubric Evaluation", "If a client rubric is present, evaluates responses per criterion and weight.", "Criterion-level scores and rationale"],
            ["Default Scoring (5 dimensions)", "Applies Completeness, Specificity, Relevance, Persuasiveness, and Compliance dimensions (100 pts total).", "Overall score with per-dimension deltas"],
            ["Weak Question Detection", "Identifies unusually low-scoring or incomplete responses with evidence.", "Prioritized weak-question list"],
            ["Deep-Dive Analysis", "Emits rationale, evidence quotes, gaps, and adjustment notes per criterion.", "Detailed review drilldown"],
            ["Progress Streaming", "Emits stage-based snippets so users see meaningful progress.", "Live status updates and final summary"],
        ],
    )

    add_screenshot_placeholder_layout(
        doc,
        "6.3.1 RFP Scoring Agent Screen Layout and Image Placeholders",
        "Use the slots below to insert scoring agent screenshots that show the full decision story from intake to weak-question drilldown.",
        [
            (
                "SCORING-IMG-01: Scoring Start Screen",
                "Show scoring mode selected with proposal files loaded and scoring run controls.",
                "Figure SC-1. Scoring Agent start screen with uploaded proposal content and run action.",
            ),
            (
                "SCORING-IMG-02: Overall Scorecard",
                "Show total score plus per-dimension bars/cards (Completeness, Specificity, Relevance, Persuasiveness, Compliance).",
                "Figure SC-2. Overall proposal scorecard with five-dimension breakdown.",
            ),
            (
                "SCORING-IMG-03: Weak Questions Panel",
                "Show weak-question list with ranked penalties and evidence excerpts.",
                "Figure SC-3. Weak-question detection view with ranked impact and evidence.",
            ),
            (
                "SCORING-IMG-04: Deep-Dive Review",
                "Show criterion-level rationale, gaps, and adjustment notes for a selected question.",
                "Figure SC-4. Deep-dive scoring rationale with criterion-level review details.",
            ),
        ],
    )

    # ── 7. Deep-dive engine logic ──────────────────────────────────────────
    add_heading(doc, "7. Decision Engine Deep Dives", level=1)

    add_heading(doc, "7.1 Intake Decision Engine", level=2)
    add_paragraph(
        doc,
        "The intake decision engine is deterministic and self-contained. It converts free-form document text into a normalized profile and generates all downstream decisions."
    )
    add_heading(doc, "7.1.1 Canonicalization", level=3)
    add_bullets(
        doc,
        [
            "normalizeMarkets(): maps regional aliases (KPCA, KPNW, MAS, KPOJ, FEHB, etc.) to canonical markets using explicit regular expressions.",
            "canonicalRequestType(): resolves RFP, RFI, RFR/Renewal, Network Adequacy, or Questionnaire from the extracted or raw text.",
            "canonicalOpportunityType(): classifies as New Business, Renewal, Renewal with Expansion, Public Sector, At-Risk Account, or Other.",
            "canonicalBusinessLine(): resolves National Accounts, Multi-market, Large Group/Strategic, Small Group, FEHB, or KPOJ.",
            "canonicalProduct(): resolves fully insured, self-funded/ASO/TPA, Medicare, Medicaid, or generic medical.",
        ],
    )
    add_heading(doc, "7.1.2 Complexity Scoring Formula", level=3)
    add_paragraph(
        doc,
        "Complexity level is computed with a weighted formula and clamped between 1 and 5."
    )
    add_figure(doc, fig_paths[5], "Figure 5. Complexity scoring components and weighted formula.")
    add_bullets(
        doc,
        [
            "Content score (weight 0.4): reflects SME-heavy or custom analysis signals, compliance keyword count, and rates-only signals.",
            "Volume score (weight 0.3): based on estimated response items (≤25 → 1, ≤50 → 2, ≤100 → 3, ≤200 → 4, otherwise 5).",
            "Opportunity score (weight 0.2): new business/at-risk/public sector score highest; renewals score lowest.",
            "Additional factors (weight 0.1): urgency, binder/hardcopy requirements, six-or-more markets.",
            "Result: level = round(0.4·content + 0.3·volume + 0.2·opportunity + 0.1·additional).",
        ],
    )
    add_heading(doc, "7.1.3 Special Handling and Routing", level=3)
    add_bullets(
        doc,
        [
            "Network Adequacy primary work type routes to the dedicated network adequacy workflow.",
            "National Accounts renewals trigger BOB/preassignment confirmation instead of free scoring.",
            "FEHB and Military Health also trigger BOB/preassignment guidance.",
            "Multi-State assignments recommend huddle review before final assignment.",
            "Complexity ≥ 4 in Colorado, Georgia, or Mid-Atlantic markets requires Director/huddle consult.",
        ],
    )
    add_heading(doc, "7.1.4 Proposal Consultant Recommendation", level=3)
    add_figure(doc, fig_paths[6], "Figure 6. Proposal Consultant scoring components and outputs.")
    add_bullets(
        doc,
        [
            "requiredPcLevels(): maps complexity level to eligible PC levels (e.g., complexity 3 or 4 → levels 3 and 4).",
            "sourceAssignmentRoute(): applies capsule and preferred-name guidance from the PC Assignment Guidelines.",
            "profileSkillTags() + requestedMarketTags(): compute required skill/market tags for filtering the roster.",
            "scoreCandidate(): sums level fit (25), skill fit (up to 25), capacity fit (up to 20), PTO fit (15 when window used), workload fit (up to 5), and history fit (up to 10).",
            "Support PC selection triggers when complexity ≥ 3, multi-market, or volume > 50.",
            "Alternates: top 3 scored candidates excluding lead/support are returned with explanations.",
        ],
    )

    add_heading(doc, "7.2 QA Review Engine", level=2)
    add_paragraph(
        doc,
        "The QA engine converts a draft's text into a categorized issue list and readiness score. It is fully rule-driven, and its severity classification is explicit and bounded."
    )
    add_figure(doc, fig_paths[4], "Figure 4. QA Review Agent flow across readiness, style, format, and tone checks.")
    add_bullets(
        doc,
        [
            "Readiness (High): flags TBD, PLACEHOLDER, INSERT, TODO, and bracket placeholders indicating unfinished content.",
            "Confidentiality (High): flags internal-use-only markers, reviewer notes, and do-not-send instructions.",
            "Parsing (High): reports unsupported files that could not be parsed locally.",
            "Formatting (Medium/Low): detects encoding artifacts, mixed apostrophes, and multiple spaces after punctuation.",
            "Style-Guide (Medium): enforces KP terminology such as avoiding internal acronyms and preferring member services terminology.",
            "Voice and Tone (Low): flags likely passive voice constructions against KP proofreading guidance.",
            "Readiness score = 100 - min(36, 15·high) - min(36, 6·medium) - min(12, 2·max(0, low−1)).",
        ],
    )

    add_heading(doc, "7.3 Scoring Engine", level=2)
    add_paragraph(
        doc,
        "The scoring engine follows a well-defined pipeline: extract Q/A structure, identify financial sections, evaluate against a rubric if provided, otherwise evaluate against five default dimensions worth 20 points each."
    )
    add_figure(doc, fig_paths[3], "Figure 3. Scoring engine pipeline from Q/A extraction to scoring output.")
    add_table(
        doc,
        ["Dimension", "Weight", "Signals Considered"],
        [
            ["Completeness", "20", "Explicit yes/confirmed responses, first-person KP responses, and depth signals such as specifically/for example"],
            ["Specificity", "20", "Named entities, percentages, numeric KPIs, quantitative volume metrics, and concrete dates"],
            ["Relevance", "20", "Client-tailored language, buyer/location references, and requirement anchoring"],
            ["Persuasiveness", "20", "Benefit-oriented language, improvement claims, and proven/track-record signals"],
            ["Compliance", "20", "Presence of final/approved/attached markers; deductions for TBD, placeholders, or internal-only markers"],
        ],
    )
    add_bullets(
        doc,
        [
            "Financial questions are excluded from Completeness scoring but tracked for Sales/UW review.",
            "Vague-language patterns (as applicable, TBD, N/A, boilerplate hedges) reduce Specificity and Compliance scores.",
            "Q/A extraction supports two formats: Q1/Response exports and numbered-paragraph responses; section headers reset context.",
            "A weak-question detector highlights questions with the largest scoring penalties for reviewer attention.",
            "Deep-dive output includes rationale, quoted evidence, gaps, and adjustment notes per criterion.",
        ],
    )

    add_heading(doc, "7.4 Extraction Guardrails and Data Enrichment", level=2)
    add_paragraph(
        doc,
        "The service layer enforces contract validation and semantic enrichment on every LLM extraction so the frontend never has to defend against malformed model output."
    )
    add_bullets(
        doc,
        [
            "Extraction contract validation rejects or repairs malformed root objects returned by the LLM.",
            "Profile contract validation normalizes string, list, and integer fields.",
            "Market coercion removes product/funding tokens accidentally placed in market fields.",
            "Profile enrichment resolves network adequacy vs renewal ambiguity and other semantic edge cases.",
            "Streaming endpoints for intake, QA, and scoring conversations, each with a graceful fallback to non-stream responses.",
        ],
    )

    add_heading(doc, "7.5 Data Pipelines and Retrieval", level=2)
    add_paragraph(
        doc,
        "At enterprise deployment, uploaded documents, extracted profiles, session history, and reference data flow through managed pipelines into MongoDB for structured persistence and Azure AI Search for retrieval-augmented lookups. This separation gives us durable storage plus fast semantic and keyword search over historical proposals, rosters, and rubrics."
    )
    add_table(
        doc,
        ["Store", "Purpose", "Representative Content"],
        [
            ["MongoDB", "Durable structured storage for sessions, intake profiles, QA and scoring results, and reference data.", "Session documents, intake profiles, recommendation cards, QA issues, scoring rubrics and results, PC roster"],
            ["Azure AI Search", "Indexing and retrieval-augmented lookup over ingested documents and prior submissions.", "Chunked document content, vector embeddings, semantic and keyword indexes for grounded LLM prompts"],
            ["Ingestion Pipelines", "Normalize, chunk, embed, and route ingested content to the appropriate store.", "Parsed text, extracted metadata, contract-validated profiles, embedding batches"],
        ],
    )

    # ── 8. Data model ──────────────────────────────────────────────────────
    add_heading(doc, "8. Data Model Summary", level=1)
    add_heading(doc, "8.1 Extracted Intake Profile (representative)", level=2)
    add_table(
        doc,
        ["Field", "Type", "Example"],
        [
            ["client", "string", "AARP"],
            ["broker", "string", "WTW"],
            ["requestType", "string", "RFR / Renewal Request"],
            ["planYear", "string", "2027"],
            ["dueDate", "string (ISO or free)", "2026-07-08"],
            ["markets", "list of canonical strings", "['Mid-Atlantic', 'California']"],
            ["businessLine", "string", "Multi-market"],
            ["opportunityType", "string", "Renewal"],
            ["product", "string", "Fully insured medical"],
            ["primaryWorkType", "string", "Renewal"],
            ["networkAdequacyScope", "enum", "mentioned-only / primary-assignment / not-present"],
            ["estimatedResponseItems", "integer", "95"],
        ],
    )

    add_heading(doc, "8.2 PC Roster Entry (representative)", level=2)
    add_table(
        doc,
        ["Field", "Meaning"],
        [
            ["n", "PC name"],
            ["l", "PC level (1-5)"],
            ["c", "Capsule (I / II)"],
            ["d", "Capsule/director label (not shown to user)"],
            ["cap", "Capacity score; lower = less loaded"],
            ["a", "Active project count"],
            ["avg", "Average complexity of prior assignments"],
            ["s", "Skill / market / product tags"],
            ["h", "Historical lead and support counts"],
            ["p", "PTO date ranges"],
        ],
    )

    # ── 9. Functional & non-functional requirements ────────────────────────
    add_heading(doc, "9. Functional Requirements", level=1)
    add_table(
        doc,
        ["ID", "Requirement", "Priority", "Acceptance"],
        [
            ["FR-01", "System shall support three agent modes: Intake and Assignment, QA Review, and RFP Scoring.", "High", "Each mode loads distinct capabilities and workflow."],
            ["FR-02", "System shall parse PDF, DOC/DOCX, XLS/XLSX, CSV, and TXT where applicable.", "High", "Supported files parse without runtime errors."],
            ["FR-03", "System shall produce explainable outputs for every agent decision.", "High", "Outputs include rationale, factors, and rule references."],
            ["FR-04", "System shall enforce contract validation on LLM extractions.", "High", "Malformed extractions are rejected or repaired before use."],
            ["FR-05", "System shall support conversation search, rename, pinning, and reordering.", "Medium", "Users can locate and organize sessions efficiently."],
            ["FR-06", "System shall stream progress updates for long-running scoring tasks.", "Medium", "Users see incremental status before final response."],
            ["FR-07", "System shall keep LLM credentials on the service side only.", "High", "No client-side secret exposure in code or network traffic."],
        ],
    )

    add_heading(doc, "10. Non-Functional Requirements", level=1)
    add_table(
        doc,
        ["Category", "Requirement"],
        [
            ["Security", "All Azure OpenAI credentials are held server-side in managed secret storage; no secrets ship to the browser."],
            ["Reliability", "Service-side guardrails and frontend normalization handle malformed content; non-stream fallback paths remain functional."],
            ["Maintainability", "Modular orchestration and decision-engine layers; deterministic logic covered by tests."],
            ["Usability", "Professional UI with quick actions and organized session controls."],
            ["Auditability", "All decisions can be traced to named functions and rule signals."],
            ["Performance", "Streaming responses and stage-based progress reporting minimize perceived latency."],
        ],
    )

    # ── 11. Security ───────────────────────────────────────────────────────
    add_heading(doc, "11. Security and Compliance Posture", level=1)
    add_figure(doc, fig_paths[7], "Figure 7. Secret isolation and network path across frontend, application services, and Azure OpenAI.")
    add_bullets(
        doc,
        [
            "Azure OpenAI API keys are held in managed secret storage on the service side; the browser never receives them.",
            "The frontend communicates only with the enterprise application service tier over HTTPS.",
            "Uploaded documents and extracted profiles are persisted through governed pipelines into MongoDB, with retrieval-augmented lookups served by Azure AI Search.",
            "Deterministic rule engines produce final decisions to keep the platform explainable and auditable.",
        ],
    )

    # ── 12. Risks ──────────────────────────────────────────────────────────
    add_heading(doc, "12. Risks and Mitigations", level=1)
    add_table(
        doc,
        ["Risk", "Impact", "Mitigation"],
        [
            ["Malformed source documents", "Reduced extraction confidence", "Local + service-side ingestion pipeline; contract validation; user prompts for missing fields."],
            ["Model output variability", "Inconsistent phrasing", "Deterministic scoring/recommendation; grounded prompts; validated contracts."],
            ["Large or complex uploads", "Longer processing times", "Streaming progress; stage-based status; efficient parsers."],
            ["Workflow interruptions", "Lost user context", "Session persistence controls; pinning and rename support."],
            ["Ambiguous classification", "Suboptimal recommendation", "Missing classification prompt with explicit user override."],
        ],
    )

    # ── 13. Acceptance & rollout ───────────────────────────────────────────
    add_heading(doc, "13. Acceptance Criteria", level=1)
    add_bullets(
        doc,
        [
            "All three agents execute their core workflows using representative enterprise documents.",
            "Outputs are explainable, actionable, and traceable to named rules.",
            "Security controls demonstrate service-side secret handling.",
            "Regression tests and production build succeed prior to release.",
            "Reviewers can inspect recommendation/scoring rationale end-to-end.",
        ],
    )

    add_heading(doc, "14. Deployment and Operational Readiness", level=1)
    add_bullets(
        doc,
        [
            "Frontend distribution is produced by the standard production build pipeline and served through the enterprise hosting stack.",
            "Application services are deployed as containerized workloads behind the enterprise API gateway with health probes and structured logging.",
            "Data pipelines land parsed content and extracted profiles into MongoDB and Azure AI Search under governed connection strings and managed identities.",
            "Release checklist: security scan, regression run, stakeholder walkthrough, and sign-off.",
        ],
    )

    add_heading(doc, "15. Appendix A: Agent-to-Module Mapping", level=1)
    add_table(
        doc,
        ["Agent", "Presentation & Orchestration", "Decision Engine & Data"],
        [
            ["Intake and Assignment Agent", "AgentDesk UI · intake task orchestrator · reference data catalog", "Intake decision engine · document ingestion pipeline · MongoDB profiles · Azure AI Search lookups"],
            ["QA Review Agent", "AgentDesk UI · QA task orchestrator", "QA review engine · document ingestion pipeline · MongoDB QA results"],
            ["RFP Scoring Agent", "AgentDesk UI · scoring task orchestrator · gap and weak-question modals", "Scoring engine · document ingestion pipeline · MongoDB score cards · Azure AI Search evidence retrieval"],
        ],
    )

    add_heading(doc, "16. Appendix B: Approval Sign-Off", level=1)
    add_table(
        doc,
        ["Role", "Name", "Signature", "Date"],
        [
            ["Executive Sponsor", "", "", ""],
            ["Council Reviewer", "", "", ""],
            ["Security / Compliance", "", "", ""],
            ["Client Representative", "", "", ""],
            ["CMAT Product Lead", "", "", ""],
        ],
    )

    doc.add_paragraph()
    closing = doc.add_paragraph("End of Document")
    closing.alignment = WD_ALIGN_PARAGRAPH.CENTER
    if closing.runs:
        closing.runs[0].italic = True

    doc.save(OUTPUT_PATH)
    return OUTPUT_PATH


if __name__ == "__main__":
    path = build_document()
    print(f"Created: {path}")
