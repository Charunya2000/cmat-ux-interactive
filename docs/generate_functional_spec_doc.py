from datetime import date
from pathlib import Path

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt, RGBColor


OUTPUT_PATH = Path(__file__).resolve().parent / "CMAT_Enterprise_Functional_Specification_v1.0.docx"


def set_cell_shading(cell, fill_hex: str) -> None:
    tc_pr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill_hex)
    tc_pr.append(shd)


def add_heading(document: Document, text: str, level: int = 1) -> None:
    h = document.add_heading(text, level=level)
    if level == 1:
        h.runs[0].font.color.rgb = RGBColor(0x00, 0x3B, 0x71)


def add_bullets(document: Document, items: list[str]) -> None:
    for item in items:
        p = document.add_paragraph(item, style="List Bullet")
        p.paragraph_format.space_after = Pt(4)


def add_table_with_header(document: Document, headers: list[str], rows: list[list[str]]) -> None:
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


def build_document() -> Path:
    doc = Document()
    section = doc.sections[0]
    section.left_margin = Inches(0.8)
    section.right_margin = Inches(0.8)
    section.top_margin = Inches(0.8)
    section.bottom_margin = Inches(0.8)

    # Base font
    style = doc.styles["Normal"]
    style.font.name = "Calibri"
    style.font.size = Pt(11)

    # Cover page
    title = doc.add_paragraph()
    title.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run = title.add_run("Functional Specification")
    run.bold = True
    run.font.size = Pt(28)
    run.font.color.rgb = RGBColor(0x00, 0x3B, 0x71)

    subtitle = doc.add_paragraph()
    subtitle.alignment = WD_ALIGN_PARAGRAPH.CENTER
    run = subtitle.add_run("CMAT AI Assistant\nEnterprise Client Submission")
    run.font.size = Pt(16)
    run.font.color.rgb = RGBColor(0x1E, 0x63, 0xA8)

    doc.add_paragraph()
    meta = doc.add_paragraph()
    meta.alignment = WD_ALIGN_PARAGRAPH.CENTER
    meta_run = meta.add_run(
        f"Version: 1.0\nDate: {date.today().isoformat()}\nPrepared by: CMAT Product and Engineering"
    )
    meta_run.font.size = Pt(11)

    doc.add_page_break()

    add_heading(doc, "Document Control", level=1)
    add_table_with_header(
        doc,
        ["Field", "Value"],
        [
            ["Document Title", "CMAT AI Assistant Functional Specification"],
            ["Submission Type", "Enterprise Client Review"],
            ["Version", "1.0"],
            ["Prepared Date", date.today().isoformat()],
            ["Confidentiality", "Internal and Client-Confidential"],
            ["Primary Platform", "React/Vite Frontend + Python FastAPI Backend"],
        ],
    )

    doc.add_paragraph()
    add_heading(doc, "Revision History", level=2)
    add_table_with_header(
        doc,
        ["Version", "Date", "Author", "Change Summary"],
        [["1.0", date.today().isoformat(), "CMAT Product and Engineering", "Initial enterprise submission draft."]],
    )

    doc.add_paragraph()
    add_heading(doc, "1. Executive Summary", level=1)
    doc.add_paragraph(
        "The CMAT AI Assistant is a three-agent workflow platform that accelerates proposal intake, quality assurance, and scoring for RFP/RFI/RFR responses. "
        "The system combines deterministic business rules with secure LLM-assisted extraction and question-answering to improve consistency, reduce cycle time, and increase submission quality."
    )

    add_heading(doc, "2. Business Objectives", level=1)
    add_bullets(
        doc,
        [
            "Reduce manual triage and routing time for incoming opportunities.",
            "Improve assignment quality by matching opportunities to suitable Proposal Consultants using explainable logic.",
            "Detect QA/style/compliance issues early in draft review cycles.",
            "Provide rubric-based scoring and gap insights before final submission.",
            "Maintain enterprise security posture by keeping LLM credentials backend-only.",
        ],
    )

    add_heading(doc, "3. In Scope", level=1)
    add_bullets(
        doc,
        [
            "Intake and Assignment workflow for uploaded RFP documents.",
            "QA Review workflow for draft proposal review and issue detection.",
            "RFP Scoring workflow for rubric evaluation, weak-question detection, and follow-up guidance.",
            "Conversation/session management by agent with runtime controls for search, pinning, renaming, and ordering.",
            "Streaming response support with progress snippets for user transparency.",
        ],
    )

    add_heading(doc, "4. Out of Scope", level=1)
    add_bullets(
        doc,
        [
            "Direct automatic submission to external procurement portals.",
            "Final legal sign-off automation.",
            "Global enterprise identity-provider integration beyond current local/demo runtime.",
        ],
    )

    add_heading(doc, "5. System Architecture", level=1)
    add_table_with_header(
        doc,
        ["Layer", "Components", "Responsibilities"],
        [
            ["Presentation", "React + Vite (src/AgentDesk.jsx)", "Agent UI, chat sessions, file upload, quick actions, live status/thinking snippets"],
            ["Orchestration", "runIntakeTask.js, runQaTask.js, runScoringTask.js", "Agent-specific flow orchestration and response assembly"],
            ["Business Rules", "rulesEngine.js, qaEngine.js, scoringEngine.js", "Deterministic scoring, routing, QA checks, and recommendation logic"],
            ["Backend API", "FastAPI (parser_server/parse_file.py)", "File parsing, profile extraction, secure LLM routing, QA/scoring chat support"],
            ["LLM Provider", "Azure OpenAI GPT", "Structured extraction and grounded natural-language answer generation"],
        ],
    )

    add_heading(doc, "6. Agent Functional Specifications", level=1)

    add_heading(doc, "6.1 Intake and Assignment Agent", level=2)
    doc.add_paragraph("Purpose: Triage incoming RFP documents and recommend a best-fit Proposal Consultant using explainable assignment logic.")
    add_table_with_header(
        doc,
        ["Capability", "Functional Behavior", "Primary Outputs"],
        [
            ["Document Intake", "Accepts PDF, Word, Excel, and related intake files; parses and normalizes profile fields.", "Extracted intake profile with client/broker/request context"],
            ["Complexity Scoring", "Computes complexity (1-5) using deterministic scoring criteria and extracted evidence.", "Complexity score, rationale, and flagged drivers"],
            ["Risk Detection", "Identifies risks such as deadline pressure, custom requirements, and classification gaps.", "Risk flags and practical mitigations"],
            ["PC Recommendation", "Evaluates roster fit by skill, market alignment, PTO/capacity, and historical load.", "Lead PC, optional support PC, alternatives, and reasons"],
        ],
    )

    add_heading(doc, "6.2 QA Review Agent", level=2)
    doc.add_paragraph("Purpose: Perform quality and compliance-oriented review of draft proposal responses before final submission.")
    add_table_with_header(
        doc,
        ["Capability", "Functional Behavior", "Primary Outputs"],
        [
            ["Style and Terminology", "Checks brand voice and approved terminology usage across content.", "Style deviations and correction guidance"],
            ["Consistency Validation", "Finds cross-section inconsistencies in terms, numbers, and statements.", "Issue map with references and severity"],
            ["Compliance Screening", "Flags potentially risky or non-compliant language patterns.", "Compliance warning list and recommended edits"],
            ["QA Session Support", "Supports session state and compare flows for review continuity.", "Persisted review snapshots and compare summaries"],
        ],
    )

    add_heading(doc, "6.3 RFP Scoring Agent", level=2)
    doc.add_paragraph("Purpose: Score final draft responses against rubric dimensions and surface critical response gaps that can affect win probability.")
    add_table_with_header(
        doc,
        ["Capability", "Functional Behavior", "Primary Outputs"],
        [
            ["Rubric-Based Evaluation", "Scores proposal responses per criterion and weighting rules.", "Overall score and criterion-level scores"],
            ["Gap Detection", "Detects weak or missing response areas using evidence-backed checks.", "Critical gaps list and targeted remediation actions"],
            ["Deep-Dive Analysis", "Provides criterion rationale, evidence references, and adjustment insights.", "Detailed scoring drill-down for reviewers"],
            ["Progress Transparency", "Streams stage-based progress snippets during scoring execution.", "Live status updates and final summary"],
        ],
    )

    add_heading(doc, "7. End-to-End Workflow", level=1)
    add_bullets(
        doc,
        [
            "User selects one of the three agents and uploads relevant documents.",
            "Frontend orchestrator invokes agent-specific task flow.",
            "Backend parses files and calls Azure OpenAI when extraction/Q&A is required.",
            "Rules engines apply deterministic business logic for recommendation/review/scoring.",
            "Application returns explainable outputs with suggested next actions.",
        ],
    )

    add_heading(doc, "8. Functional Requirements", level=1)
    add_table_with_header(
        doc,
        ["ID", "Requirement", "Priority", "Acceptance"],
        [
            ["FR-01", "System shall support three agent modes: Intake and Assignment, QA Review, and RFP Scoring.", "High", "Each mode loads distinct capabilities and workflows."],
            ["FR-02", "System shall support file upload and parsing for PDF, DOC/DOCX, XLS/XLSX, CSV, and TXT where applicable.", "High", "Uploaded files are parsed without runtime errors in supported formats."],
            ["FR-03", "System shall provide explainable outputs (rationale, flags, score drivers) for all agent decisions.", "High", "Outputs include user-readable reasoning."],
            ["FR-04", "System shall support session management features including search, rename, pinning, and ordering of conversations.", "Medium", "Users can locate and organize sessions efficiently."],
            ["FR-05", "System shall support streamed response updates and progress snippets for long-running tasks.", "Medium", "Users see incremental progress before final response."],
            ["FR-06", "System shall keep LLM provider credentials out of the frontend runtime.", "High", "No client-side secret exposure in code or network calls."],
        ],
    )

    add_heading(doc, "9. Non-Functional Requirements", level=1)
    add_table_with_header(
        doc,
        ["Category", "Requirement"],
        [
            ["Security", "All Azure OpenAI credentials are managed server-side only."],
            ["Reliability", "Graceful fallback behavior for non-stream endpoints when stream routes are unavailable."],
            ["Maintainability", "Modular agent orchestration and engine layers for isolated updates."],
            ["Usability", "Professional, role-oriented UI with quick actions and organized session controls."],
            ["Auditability", "Deterministic logic paths for recommendation and scoring decisions."],
        ],
    )

    add_heading(doc, "10. Data and Integration", level=1)
    add_bullets(
        doc,
        [
            "Primary backend endpoints include /extract-profile, /chat, /qa-chat, and streaming equivalents where available.",
            "Session artifacts for QA compare can be persisted in backend session storage for continuity.",
            "Frontend and backend communicate over HTTP(S) with multipart/form-data for document ingestion.",
        ],
    )

    add_heading(doc, "11. Risks and Mitigations", level=1)
    add_table_with_header(
        doc,
        ["Risk", "Potential Impact", "Mitigation"],
        [
            ["Malformed source documents", "Partial extraction and reduced confidence", "Parser fallback paths, validation rules, and user prompts for missing fields"],
            ["Model response variability", "Inconsistent language quality", "Deterministic rule engines for final decisions and structured output constraints"],
            ["Large document sizes", "Longer processing times", "Streaming progress updates and stage-based status messaging"],
            ["User workflow interruptions", "Lost context across steps", "Conversation/session controls and selective persistence policies"],
        ],
    )

    add_heading(doc, "12. Acceptance Criteria for Client Sign-Off", level=1)
    add_bullets(
        doc,
        [
            "All three agents execute their core workflows with representative enterprise documents.",
            "Outputs are explainable, actionable, and aligned to expected business controls.",
            "Security controls demonstrate backend-only secret handling.",
            "Regression tests and production build complete successfully before release.",
            "Client reviewers can trace recommendation/scoring rationale to visible evidence and rules.",
        ],
    )

    add_heading(doc, "13. Deployment and Operational Readiness", level=1)
    add_bullets(
        doc,
        [
            "Frontend build command: npm.cmd run build -- --clearScreen false",
            "Backend run command: python -m uvicorn parse_file:app --host 127.0.0.1 --port 8000",
            "Health check endpoint: http://127.0.0.1:8000/health",
            "Release checklist includes security scan, regression tests, and stakeholder walkthrough.",
        ],
    )

    add_heading(doc, "14. Appendix A: Agent-to-Module Mapping", level=1)
    add_table_with_header(
        doc,
        ["Agent", "Frontend Modules", "Backend/Support Modules"],
        [
            ["Intake and Assignment Agent", "src/AgentDesk.jsx; src/intake/runIntakeTask.js; src/intake/rulesEngine.js", "src/intake/llmClient.js; parser_server/parse_file.py"],
            ["QA Review Agent", "src/AgentDesk.jsx; src/qa/runQaTask.js; src/qa/qaEngine.js", "src/intake/llmClient.js; parser_server/parse_file.py"],
            ["RFP Scoring Agent", "src/AgentDesk.jsx; src/scoring/runScoringTask.js; src/scoring/scoringEngine.js", "src/intake/llmClient.js; parser_server/parse_file.py"],
        ],
    )

    doc.add_paragraph()
    closing = doc.add_paragraph("End of Document")
    closing.alignment = WD_ALIGN_PARAGRAPH.CENTER
    closing.runs[0].italic = True

    doc.save(OUTPUT_PATH)
    return OUTPUT_PATH


if __name__ == "__main__":
    path = build_document()
    print(f"Created: {path}")
