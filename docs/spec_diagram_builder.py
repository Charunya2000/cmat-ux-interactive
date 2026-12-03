"""
Clean, executive-grade flow diagram renderer for the CMAT functional spec.

Design principles:
- Strict grid placement (columns / rows)
- Orthogonal connectors only (no diagonals)
- Generous whitespace between nodes
- Muted, cohesive palette
- Multi-line labels inside oversized rounded rectangles
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

import matplotlib.pyplot as plt
from matplotlib.patches import FancyArrowPatch, FancyBboxPatch


# ── Palette ─────────────────────────────────────────────────────────────────
NAVY = "#003B71"
NAVY_DARK = "#00223F"
BLUE = "#1E63A8"
BLUE_SOFT = "#E6F1FB"
BLUE_MID = "#C4DBF2"
TEAL = "#0F766E"
TEAL_SOFT = "#D6F0EC"
GREEN = "#0E7A50"
GREEN_SOFT = "#DEF3E7"
AMBER = "#B45309"
AMBER_SOFT = "#FEF3C7"
PURPLE = "#5B2CBF"
PURPLE_SOFT = "#EEE6FA"
ORANGE = "#C2410C"
ORANGE_SOFT = "#FFE7D6"
GRAY = "#334155"
GRAY_SOFT = "#F1F5F9"
INK = "#0B2340"

STYLES = {
    "start": dict(fc=NAVY, ec=NAVY_DARK, tc="white", bold=True),
    "user": dict(fc=NAVY, ec=NAVY_DARK, tc="white", bold=True),
    "frontend": dict(fc=BLUE_SOFT, ec=BLUE, tc=INK, bold=False),
    "backend": dict(fc=TEAL_SOFT, ec=TEAL, tc=INK, bold=False),
    "engine": dict(fc=PURPLE_SOFT, ec=PURPLE, tc=INK, bold=False),
    "llm": dict(fc=AMBER_SOFT, ec=AMBER, tc=INK, bold=False),
    "decision": dict(fc="#FFF5D6", ec=AMBER, tc=INK, bold=True),
    "output": dict(fc=GREEN_SOFT, ec=GREEN, tc=INK, bold=False),
    "note": dict(fc=GRAY_SOFT, ec=GRAY, tc=INK, bold=False),
}


@dataclass
class Node:
    key: str
    title: str
    subtitle: str = ""
    style: str = "frontend"
    col: int = 0
    row: int = 0
    width_units: int = 1  # in column units
    x: float = 0.0
    y: float = 0.0
    w: float = 0.0
    h: float = 0.0


@dataclass
class Diagram:
    title: str
    columns: int
    rows: int
    canvas_w: float = 11.0
    canvas_h: float = 7.5
    left_margin: float = 0.6
    right_margin: float = 0.6
    top_margin: float = 0.9  # room for title
    bottom_margin: float = 0.5
    col_gap: float = 0.35
    row_gap: float = 0.55
    nodes: list[Node] = field(default_factory=list)
    edges: list[tuple[str, str, str, str]] = field(default_factory=list)
    lanes: list[tuple[int, int, str, str]] = field(default_factory=list)
    # edges are (from_key, to_key, side_from, side_to) where side is one of
    # top/bottom/left/right; empty string means auto based on relative geometry.

    def add(self, node: Node) -> Node:
        self.nodes.append(node)
        return node

    def connect(
        self,
        src: str,
        dst: str,
        label: str = "",
        style: str = "solid",
        side_from: str = "",
        side_to: str = "",
    ) -> None:
        self.edges.append((src, dst, label, style, side_from, side_to))

    def add_lane(self, col_start: int, col_end: int, label: str, color: str = BLUE_SOFT):
        self.lanes.append((col_start, col_end, label, color))


def _layout(diagram: Diagram) -> None:
    usable_w = diagram.canvas_w - diagram.left_margin - diagram.right_margin
    usable_h = diagram.canvas_h - diagram.top_margin - diagram.bottom_margin
    col_w = (usable_w - diagram.col_gap * (diagram.columns - 1)) / diagram.columns
    row_h = (usable_h - diagram.row_gap * (diagram.rows - 1)) / diagram.rows

    for node in diagram.nodes:
        node_w = col_w * node.width_units + diagram.col_gap * (node.width_units - 1)
        left = diagram.left_margin + node.col * (col_w + diagram.col_gap)
        # rows numbered from top (0) to bottom
        top = diagram.canvas_h - diagram.top_margin - node.row * (row_h + diagram.row_gap)
        node.w = node_w
        node.h = row_h
        node.x = left + node_w / 2
        node.y = top - row_h / 2


def _find(diagram: Diagram, key: str) -> Node:
    for node in diagram.nodes:
        if node.key == key:
            return node
    raise KeyError(key)


def _anchor(node: Node, side: str) -> tuple[float, float]:
    if side == "top":
        return node.x, node.y + node.h / 2
    if side == "bottom":
        return node.x, node.y - node.h / 2
    if side == "left":
        return node.x - node.w / 2, node.y
    if side == "right":
        return node.x + node.w / 2, node.y
    raise ValueError(side)


def _auto_sides(src: Node, dst: Node) -> tuple[str, str]:
    dx = dst.x - src.x
    dy = dst.y - src.y
    if abs(dy) >= abs(dx):
        # primarily vertical
        return ("bottom", "top") if dy < 0 else ("top", "bottom")
    # primarily horizontal
    return ("right", "left") if dx > 0 else ("left", "right")


def _render(diagram: Diagram, output_path: Path) -> Path:
    _layout(diagram)
    fig, ax = plt.subplots(figsize=(diagram.canvas_w, diagram.canvas_h))
    ax.set_xlim(0, diagram.canvas_w)
    ax.set_ylim(0, diagram.canvas_h)
    ax.axis("off")

    # Title
    ax.text(
        diagram.canvas_w / 2,
        diagram.canvas_h - diagram.top_margin / 2 + 0.05,
        diagram.title,
        ha="center",
        va="center",
        fontsize=14,
        weight="bold",
        color=NAVY,
    )

    # Lanes (background bands across selected columns)
    if diagram.lanes:
        usable_w = diagram.canvas_w - diagram.left_margin - diagram.right_margin
        col_w = (usable_w - diagram.col_gap * (diagram.columns - 1)) / diagram.columns
        for col_start, col_end, label, color in diagram.lanes:
            x_start = diagram.left_margin + col_start * (col_w + diagram.col_gap) - diagram.col_gap / 2
            x_end = diagram.left_margin + (col_end + 1) * (col_w + diagram.col_gap) - diagram.col_gap / 2
            band = FancyBboxPatch(
                (x_start, diagram.bottom_margin - 0.05),
                x_end - x_start,
                diagram.canvas_h - diagram.top_margin - diagram.bottom_margin + 0.05,
                boxstyle="round,pad=0.02,rounding_size=0.08",
                linewidth=0,
                facecolor=color,
                alpha=0.35,
                zorder=0,
            )
            ax.add_patch(band)
            ax.text(
                (x_start + x_end) / 2,
                diagram.canvas_h - diagram.top_margin + 0.1,
                label,
                ha="center",
                va="bottom",
                fontsize=9,
                weight="bold",
                color=NAVY,
                alpha=0.9,
            )

    # Nodes
    for node in diagram.nodes:
        style = STYLES.get(node.style, STYLES["frontend"])
        box = FancyBboxPatch(
            (node.x - node.w / 2, node.y - node.h / 2),
            node.w,
            node.h,
            boxstyle="round,pad=0.02,rounding_size=0.12",
            linewidth=1.6,
            facecolor=style["fc"],
            edgecolor=style["ec"],
            zorder=2,
        )
        ax.add_patch(box)
        title_y_offset = 0.16 if node.subtitle else 0.0
        ax.text(
            node.x,
            node.y + title_y_offset,
            node.title,
            ha="center",
            va="center",
            fontsize=10.5,
            color=style["tc"],
            weight="bold",
            zorder=3,
        )
        if node.subtitle:
            ax.text(
                node.x,
                node.y - 0.18,
                node.subtitle,
                ha="center",
                va="center",
                fontsize=8.4,
                color=style["tc"],
                zorder=3,
            )

    # Edges — orthogonal 1 or 2-segment lines
    for src_key, dst_key, label, style, sf, st in diagram.edges:
        src = _find(diagram, src_key)
        dst = _find(diagram, dst_key)
        if not sf or not st:
            sf, st = _auto_sides(src, dst)
        x1, y1 = _anchor(src, sf)
        x2, y2 = _anchor(dst, st)

        dashed = style == "dashed"
        # Determine intermediate point for orthogonal routing
        if sf in ("bottom", "top") and st in ("bottom", "top"):
            # vertical run — bend halfway
            if abs(x1 - x2) < 0.05:
                pts = [(x1, y1), (x2, y2)]
            else:
                mid_y = (y1 + y2) / 2
                pts = [(x1, y1), (x1, mid_y), (x2, mid_y), (x2, y2)]
        elif sf in ("left", "right") and st in ("left", "right"):
            if abs(y1 - y2) < 0.05:
                pts = [(x1, y1), (x2, y2)]
            else:
                mid_x = (x1 + x2) / 2
                pts = [(x1, y1), (mid_x, y1), (mid_x, y2), (x2, y2)]
        else:
            # mixed — L-shape
            if sf in ("bottom", "top"):
                pts = [(x1, y1), (x1, y2), (x2, y2)]
            else:
                pts = [(x1, y1), (x2, y1), (x2, y2)]

        for i in range(len(pts) - 2):
            xa, ya = pts[i]
            xb, yb = pts[i + 1]
            ax.plot(
                [xa, xb],
                [ya, yb],
                color=GRAY,
                linewidth=1.4,
                linestyle="dashed" if dashed else "solid",
                zorder=1,
            )

        arrow = FancyArrowPatch(
            pts[-2],
            pts[-1],
            arrowstyle="-|>",
            mutation_scale=13,
            linewidth=1.4,
            color=GRAY,
            linestyle="dashed" if dashed else "solid",
            zorder=1,
        )
        ax.add_patch(arrow)

        if label:
            # Place the label at the midpoint of the LONGEST segment so it sits
            # in whitespace between nodes rather than on top of a node.
            longest_idx = 0
            longest_len = 0.0
            for i in range(len(pts) - 1):
                seg_len = (pts[i + 1][0] - pts[i][0]) ** 2 + (pts[i + 1][1] - pts[i][1]) ** 2
                if seg_len > longest_len:
                    longest_len = seg_len
                    longest_idx = i
            lx = (pts[longest_idx][0] + pts[longest_idx + 1][0]) / 2
            ly = (pts[longest_idx][1] + pts[longest_idx + 1][1]) / 2
            ax.text(
                lx,
                ly,
                label,
                fontsize=8.6,
                color=NAVY,
                ha="center",
                va="center",
                weight="bold",
                bbox=dict(boxstyle="round,pad=0.22", facecolor="white", edgecolor=GRAY, linewidth=0.7, alpha=0.95),
                zorder=5,
            )

    fig.savefig(output_path, dpi=200, bbox_inches="tight", facecolor="white")
    plt.close(fig)
    return output_path


# ── Concrete diagrams ───────────────────────────────────────────────────────

def build_system_overview(out_dir: Path) -> Path:
    d = Diagram(
        title="Figure 1 — CMAT System Overview",
        columns=3,
        rows=5,
        canvas_w=11.5,
        canvas_h=9.0,
        top_margin=1.0,
        row_gap=0.45,
    )

    d.add(Node("user", "RFP Team", "Uploads documents · reviews recommendations", "user", col=0, row=0, width_units=3))
    d.add(Node("frontend", "React + Vite Frontend", "AgentDesk.jsx · sessions · UI · uploads", "frontend", col=0, row=1, width_units=3))
    d.add(Node("backend", "Application Services", "Document ingestion · orchestration · streaming", "backend", col=0, row=2, width_units=2))
    d.add(Node("azure", "Azure OpenAI GPT", "Service-side credentials", "llm", col=2, row=2))
    d.add(Node("intake", "Intake Rules Engine", "rulesEngine.js", "engine", col=0, row=3))
    d.add(Node("qa", "QA Review Engine", "qaEngine.js", "engine", col=1, row=3))
    d.add(Node("scoring", "Scoring Engine", "scoringEngine.js", "engine", col=2, row=3))
    d.add(Node("output", "Explainable Outputs", "Recommendations · QA reviews · Score cards", "output", col=0, row=4, width_units=3))

    d.connect("user", "frontend")
    d.connect("frontend", "backend")
    d.connect("backend", "azure", "grounded LLM")
    d.connect("backend", "intake")
    d.connect("backend", "qa")
    d.connect("backend", "scoring")
    d.connect("intake", "output")
    d.connect("qa", "output")
    d.connect("scoring", "output")

    return _render(d, out_dir / "01_system_overview.png")


def build_intake_flow(out_dir: Path) -> Path:
    d = Diagram(
        title="Figure 2 — Intake and Assignment Workflow",
        columns=1,
        rows=7,
        canvas_w=8.5,
        canvas_h=10.5,
        top_margin=1.0,
        row_gap=0.4,
    )
    steps = [
        ("upload", "1. Document Upload", "RFP / RFI / RFR received in frontend", "frontend"),
        ("parse", "2. Parse Documents", "Local parsers + service ingestion for PDF/DOCX/XLSX", "backend"),
        ("extract", "3. LLM Profile Extraction", "Azure OpenAI GPT extracts structured intake profile", "llm"),
        ("validate", "4. Contract Validation & Enrichment", "Reject or repair malformed output; resolve semantic edge cases", "backend"),
        ("normalize", "5. Frontend Normalization", "Canonical markets, request type, opportunity, product", "engine"),
        ("assess", "6. Score Complexity & Detect Risks", "scoreComplexity + detectRisks + specialHandling", "engine"),
        ("recommend", "7. Recommend Proposal Consultant", "recommendPC → lead, support, alternates, rationale", "output"),
    ]
    for idx, (key, title, subtitle, style) in enumerate(steps):
        d.add(Node(key, title, subtitle, style, col=0, row=idx))
    for i in range(len(steps) - 1):
        d.connect(steps[i][0], steps[i + 1][0])
    return _render(d, out_dir / "02_intake_flow.png")


def build_scoring_pipeline(out_dir: Path) -> Path:
    d = Diagram(
        title="Figure 3 — Scoring Engine Pipeline",
        columns=3,
        rows=6,
        canvas_w=11.0,
        canvas_h=10.5,
        top_margin=1.0,
        row_gap=0.45,
    )

    d.add(Node("upload", "1. Draft Proposal Upload", "Final draft ingested by RFP Scoring Agent", "frontend", col=1, row=0))
    d.add(Node("extract", "2. Extract Q/A Structure", "extractQaItems (Q1/Response + numbered paragraphs)", "engine", col=1, row=1))
    d.add(Node("financial", "3. Detect Financial Sections", "FINANCIAL_TOPIC_PATTERNS · excluded from scoring", "engine", col=1, row=2))
    d.add(Node("decision", "4. Rubric Provided?", "", "decision", col=1, row=3))

    d.add(Node("rubric", "5a. Rubric Evaluation", "Client rubric weights and criteria", "engine", col=0, row=4))
    d.add(Node("default", "5b. Default 5-Dimension Score", "Completeness · Specificity · Relevance · Persuasiveness · Compliance (20 pts each)", "engine", col=2, row=4))

    d.add(Node("output", "6. Scoring Output", "Score card · weak-question list · deep-dive rationale · evidence", "output", col=1, row=5, width_units=3))

    d.connect("upload", "extract")
    d.connect("extract", "financial")
    d.connect("financial", "decision")
    d.connect("decision", "rubric", "yes")
    d.connect("decision", "default", "no")
    d.connect("rubric", "output")
    d.connect("default", "output")
    return _render(d, out_dir / "03_scoring_pipeline.png")


def build_qa_flow(out_dir: Path) -> Path:
    d = Diagram(
        title="Figure 4 — QA Review Agent Flow",
        columns=1,
        rows=6,
        canvas_w=8.5,
        canvas_h=9.5,
        top_margin=1.0,
        row_gap=0.45,
    )
    steps = [
        ("upload", "1. Draft Upload", "Draft response ingested by QA Agent", "frontend"),
        ("parse", "2. Parse & Extract Q/A", "Local or service parse; extractStructuredQaItems", "backend"),
        ("critical", "3. Readiness & Confidentiality", "TBD/placeholders · internal-only markers · parsing gaps (High severity)", "engine"),
        ("style", "4. Style & Terminology", "KP style guide checks (Medium severity)", "engine"),
        ("format", "5. Formatting, Encoding & Tone", "Double spaces · mixed apostrophes · passive voice (Low severity)", "engine"),
        ("score", "6. Readiness Score & Output", "0–100 readiness score · categorized issue list · formatQaReview", "output"),
    ]
    for idx, (key, title, subtitle, style) in enumerate(steps):
        d.add(Node(key, title, subtitle, style, col=0, row=idx))
    for i in range(len(steps) - 1):
        d.connect(steps[i][0], steps[i + 1][0])
    return _render(d, out_dir / "04_qa_flow.png")


def build_complexity_scoring(out_dir: Path) -> Path:
    d = Diagram(
        title="Figure 5 — Complexity Scoring Formula",
        columns=4,
        rows=3,
        canvas_w=12.0,
        canvas_h=6.5,
        top_margin=1.0,
        row_gap=0.6,
        col_gap=0.4,
    )
    d.add(Node("content", "Content Score", "SME · rates · compliance\nweight 0.4", "engine", col=0, row=0))
    d.add(Node("volume", "Volume Score", "Response items → 1–5\nweight 0.3", "engine", col=1, row=0))
    d.add(Node("opp", "Opportunity Score", "New 5 · Multi 3 · Renewal 1\nweight 0.2", "engine", col=2, row=0))
    d.add(Node("extra", "Additional Factors", "Urgency · markets · binder\nweight 0.1", "engine", col=3, row=0))

    d.add(Node("weighted", "Weighted Formula",
               "0.4·Content + 0.3·Volume + 0.2·Opportunity + 0.1·Additional",
               "note", col=0, row=1, width_units=4))
    d.add(Node("level", "Complexity Level 1 – 5", "round(weighted score), clamped to [1, 5]", "output", col=0, row=2, width_units=4))

    for src in ("content", "volume", "opp", "extra"):
        d.connect(src, "weighted")
    d.connect("weighted", "level")
    return _render(d, out_dir / "05_complexity_scoring.png")


def build_pc_recommendation(out_dir: Path) -> Path:
    d = Diagram(
        title="Figure 6 — Proposal Consultant Recommendation",
        columns=3,
        rows=5,
        canvas_w=11.5,
        canvas_h=9.5,
        top_margin=1.0,
        row_gap=0.5,
    )

    d.add_lane(0, 0, "Filter", BLUE_SOFT)
    d.add_lane(1, 1, "Score", PURPLE_SOFT)
    d.add_lane(2, 2, "Result", GREEN_SOFT)

    d.add(Node("profile", "Normalized profile + complexity", "Input from intake pipeline", "frontend", col=0, row=0, width_units=3))

    d.add(Node("levels", "requiredPcLevels()", "Level-eligible pool", "engine", col=0, row=1))
    d.add(Node("route", "sourceAssignmentRoute()", "Capsule + preferred names", "engine", col=0, row=2))
    d.add(Node("tags", "profileSkillTags() +\nrequestedMarketTags()", "Required skill/market filters", "engine", col=0, row=3))

    d.add(Node("scoreLead", "scoreCandidate(role=lead)",
               "level(25) + skill(≤25) + capacity(≤20) +\nPTO(15) + workload(≤5) + history(≤10)",
               "engine", col=1, row=1))
    d.add(Node("scoreSupport", "scoreCandidate(role=support)",
               "Runs when complexity ≥ 3, multi-market,\nor volume > 50",
               "engine", col=1, row=2))
    d.add(Node("altScore", "Rank alternates", "Top 3 excluding lead / support", "engine", col=1, row=3))

    d.add(Node("lead", "Lead PC", "Highest scored candidate", "output", col=2, row=1))
    d.add(Node("support", "Support PC", "Optional based on trigger", "output", col=2, row=2))
    d.add(Node("alts", "Alternates + rationale", "Explainable output card", "output", col=2, row=3))

    d.add(Node("card", "Recommendation Card", "formatRecommendation → assistant message", "output", col=0, row=4, width_units=3))

    d.connect("profile", "levels")
    d.connect("profile", "route")
    d.connect("profile", "tags")
    d.connect("levels", "scoreLead")
    d.connect("route", "scoreSupport")
    d.connect("tags", "altScore")
    d.connect("scoreLead", "lead")
    d.connect("scoreSupport", "support")
    d.connect("altScore", "alts")
    d.connect("lead", "card")
    d.connect("support", "card")
    d.connect("alts", "card")
    return _render(d, out_dir / "06_pc_recommendation.png")


def build_security(out_dir: Path) -> Path:
    d = Diagram(
        title="Figure 7 — Security and Secret Isolation",
        columns=3,
        rows=2,
        canvas_w=11.0,
        canvas_h=5.5,
        top_margin=1.0,
        row_gap=0.5,
    )
    d.add(Node("browser", "Browser (React)", "No LLM secrets in bundle or storage", "frontend", col=0, row=0))
    d.add(Node("backend", "Application Services", "Holds credentials · applies guardrails", "backend", col=1, row=0))
    d.add(Node("llm", "Azure OpenAI GPT", "Vaulted keys · server-to-server only", "llm", col=2, row=0))

    d.add(Node("controls", "Enterprise Controls",
               "Secrets in managed vault · service-side credentials only · deterministic decision layers",
               "note", col=0, row=1, width_units=3))

    d.connect("browser", "backend", "HTTPS · files, chat, streams")
    d.connect("backend", "llm", "server-to-server")
    d.connect("backend", "controls")
    return _render(d, out_dir / "07_security.png")


def build_enterprise_architecture(out_dir: Path) -> Path:
    """Layered enterprise architecture (Users → Presentation → Access → App
    Services → Decision Engines → AI Provider → Data & Retrieval → Governance).
    Rendered as Figure 1a in the specification."""

    d = Diagram(
        title="Figure 1a — CMAT Enterprise Architecture (Layered View)",
        columns=4,
        rows=8,
        canvas_w=14.0,
        canvas_h=12.5,
        left_margin=0.6,
        right_margin=0.6,
        top_margin=1.1,
        bottom_margin=0.5,
        col_gap=0.55,
        row_gap=0.4,
    )

    # Tier labels (column 0)
    tiers = [
        (0, "Users"),
        (1, "Presentation"),
        (2, "Access"),
        (3, "Application Services"),
        (4, "Decision Engines"),
        (5, "AI Provider"),
        (6, "Data & Retrieval"),
        (7, "Governance & Ops"),
    ]
    for row, name in tiers:
        d.add(Node(f"tier_{row}", name, "", "note", col=0, row=row, width_units=1))

    # Row 0 — Users
    d.add(Node("rfp_team", "RFP Response Team",
               "Upload proposals · review recommendations · run QA and scoring",
               "user", col=1, row=0, width_units=3))

    # Row 1 — Presentation
    d.add(Node("react_spa", "CMAT Web Application",
               "React + Vite SPA · session management · streaming UI · uploads",
               "frontend", col=1, row=1, width_units=3))

    # Row 2 — Access / API gateway
    d.add(Node("gateway", "Enterprise API Gateway",
               "HTTPS · SSO / AuthN · rate limiting · request routing",
               "backend", col=1, row=2, width_units=3))

    # Row 3 — Application Services
    d.add(Node("ingestion_svc", "Document Ingestion Service",
               "Parse & validate · publish to pipelines",
               "backend", col=1, row=3))
    d.add(Node("orchestration_svc", "Orchestration Service",
               "Route tasks · guardrails · aggregate",
               "backend", col=2, row=3))
    d.add(Node("streaming_svc", "Streaming Service",
               "SSE progress · chat streams · fallback",
               "backend", col=3, row=3))

    # Row 4 — Decision Engines
    d.add(Node("intake_eng", "Intake Decision Engine",
               "Complexity · risks · PC recommendation",
               "engine", col=1, row=4))
    d.add(Node("qa_eng", "QA Review Engine",
               "Readiness · style · formatting",
               "engine", col=2, row=4))
    d.add(Node("scoring_eng", "Scoring Engine",
               "Rubric · 5-dimension · weak questions",
               "engine", col=3, row=4))

    # Row 5 — AI Provider
    d.add(Node("llm", "Azure OpenAI GPT",
               "Structured extraction · grounded Q&A · service-side credentials",
               "llm", col=1, row=5, width_units=3))

    # Row 6 — Data & Retrieval
    d.add(Node("mongo", "MongoDB",
               "Sessions · profiles · results · roster",
               "output", col=1, row=6))
    d.add(Node("ai_search", "Azure AI Search",
               "Semantic index · embeddings · RAG",
               "output", col=2, row=6))
    d.add(Node("pipelines", "Data Pipelines",
               "Chunk · embed · normalize · route",
               "output", col=3, row=6))

    # Row 7 — Governance
    d.add(Node("governance", "Governance & Operations",
               "Identity / SSO · managed secrets vault · observability & audit · policy controls",
               "note", col=1, row=7, width_units=3))

    # Primary flow (top-down)
    d.connect("rfp_team", "react_spa")
    d.connect("react_spa", "gateway", "HTTPS")
    d.connect("gateway", "orchestration_svc")
    d.connect("orchestration_svc", "ingestion_svc")
    d.connect("orchestration_svc", "streaming_svc")
    d.connect("ingestion_svc", "intake_eng")
    d.connect("orchestration_svc", "qa_eng")
    d.connect("orchestration_svc", "scoring_eng")

    # Engines → AI Provider
    d.connect("intake_eng", "llm")
    d.connect("qa_eng", "llm", "grounded LLM")
    d.connect("scoring_eng", "llm")

    # Data pipelines feed both stores
    d.connect("pipelines", "mongo", side_from="left", side_to="right")
    d.connect("pipelines", "ai_search", side_from="left", side_to="right")

    return _render(d, out_dir / "01a_enterprise_architecture.png")


def build_all(out_dir: Path) -> list[Path]:
    out_dir.mkdir(exist_ok=True, parents=True)
    return [
        build_system_overview(out_dir),
        build_enterprise_architecture(out_dir),
        build_intake_flow(out_dir),
        build_scoring_pipeline(out_dir),
        build_qa_flow(out_dir),
        build_complexity_scoring(out_dir),
        build_pc_recommendation(out_dir),
        build_security(out_dir),
    ]


if __name__ == "__main__":
    here = Path(__file__).resolve().parent
    paths = build_all(here / "spec_diagrams")
    for p in paths:
        print(p)
