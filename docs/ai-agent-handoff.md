# AI Agent Handoff Guide

> **Current docs:** [AGENTS.md](../AGENTS.md) (start here), [DEPLOYMENT.md](DEPLOYMENT.md) and [HOW-IT-WORKS.md](HOW-IT-WORKS.md). This file is a historical engineering log. Since it was written: the Split Studio / Full Canvas modes and `StudioWorkbench` live exchange were removed (chat-first layout; QA keeps a manuscript view); the `xlsx` (SheetJS) package and its build chunk were replaced by `src/intake/spreadsheet.js`; the Intake agent uses live SharePoint roster, routing and Book of Business data with a production gate (`CMAT_REQUIRE_LIVE_DATA`); GPT reasoning summaries can stream as live "thinking"; the Vite/React 19 frontend was replaced by a Next.js 15 App Router app (plain `.js`, root `app/` + `lib/` + `components/`, matching the Nexus OS `develop_1201` layout) where agent turns run server-side through `app/api/<agent>/route.js` and the backend URL is `CMAT_API_BASE_URL` (Vite commands, port 5173 and `VITE_*` variables below no longer apply). Current test counts: 68 frontend, 55 passed + 1 skipped backend.


This document is for any AI coding agent taking over this repository.
> **See also**: [../memory.md](../memory.md) in the repository root for the complete Stage 1–4 engineering log, UI/UX architecture, multi-attachment role-tagging rules, and troubleshooting notes.

## Current project state

- Frontend: React 19 + Vite 8 + `framer-motion` + `lucide-react` (`vite.config.js` with manual chunking + lazy-loaded agent orchestrators and QA Reader).
- Studio UI/UX: Kaiser Permanente Navy/Blue × Apple-grade Studio (`src/AgentDesk.js`, `src/components/AppleMotionPrimitives.js`, `src/components/ChatResultCards.js`, `src/components/chatInteractions.js`, `src/components/StudioWorkbench.js`, `src/styles/agentDesk.css`) with strictly isolated agents (`intake`, `qa`, `score`) and a chat-first layout: answers render as interactive result cards (Intake fit ring + click-to-correct fields + Approve hand-off, Scoring criteria bars with evidence hover, QA readiness/issue counts) with Copy/Regenerate/Download actions, `/` slash commands in the composer, upload-then-run capability cards, clickable classification option chips, and a QA-only full-width manuscript review (`QaManuscriptWorkbench`, toggled from the chat header/result card; the old Split/Canvas modes were removed). Also ChatGPT/Claude-style auto-titling (`/generate-title`) and explicit file-role tagging (`__cmatRole`, toggleable from the Session Packet).
- Backend: Modular Python FastAPI in `parser_server/` (`parse_file.py`, `doc_parsers.py`, `attachment_resolver.py`, `word_exporter.py`, `roster_store.py`, `llm_gateway.py`, `storage.py`).
- Default connection mode: Local-first (`http://127.0.0.1:8000/extract-profile`) with same-origin auto-detection when served from `CMAT_SERVE_DIST=true` or a production origin, plus runtime URL override & Excel roster upload in Workspace Settings (`src/components/DeskModals.js`).
- Hybrid deterministic architecture:
  - **Assignment Agent**: LLM extracts factual fields; `src/intake/rulesEngine.js` deterministically computes complexity, PC/QA routing, PTO conflicts, and BOB (`"bob"` / `"normal"` / `"Compare both"`) overrides.
  - **QA Agent**: `src/qa/qaEngine.js` runs deterministic style/compliance checks; `src/qa/QaReaderPane.js` + `src/qa/qaReaderUtils.js` drive item-by-item AI style review, Pre-QA comparison, Excel export, and Word XML export (`/add-word-comments` replacing `finalAnswer` in bold + yellow highlight).
  - **Scoring Agent**: `parser_server/parse_file.py` uses criteria-aware chunk selection (`_select_relevant_chunks`), checklist signals (`temperature=0.0`), and verbatim-verified candidate scoring (`_compute_score_from_candidates`) with content-hash caching.
  - **Attachments & SharePoint**: `parser_server/attachment_resolver.py` recursively unpacks `.zip`, `.msg`, `.eml`, and Office `*/embeddings/*` (including OLE1 `Package` streams), extracts hidden DOCX/XLSX/PDF hyperlinks, matches companion uploads by filename stem, and optionally downloads `*.sharepoint.com` files via MS Graph (`MS_GRAPH_*`).
- `source_files/` is local validation material and is intentionally ignored/not pushed.

## Start here

```text
README.md
  -> start-local.ps1
  -> src/AgentDesk.js
  -> src/intake/runIntakeTask.js & src/intake/rulesEngine.js
  -> src/qa/QaReaderPane.js & src/qa/qaEngine.js
  -> src/scoring/runScoringTask.js & src/scoring/scoringEngine.js
  -> parser_server/parse_file.py & parser_server/attachment_resolver.py
```

## Non-negotiable behavior

1. Keep Azure OpenAI secrets backend-only.
2. Do not put API keys in frontend code or frontend `.env` files.
3. Do not commit `.env.local`, `parser_server\.env`, or `source_files\`.
4. Keep direct PC assignment decisions in the Assignment Agent, not the LLM.
5. Preserve missing critical classification prompts before recommendation unless the user explicitly proceeds.
6. Preserve network adequacy guardrail: incidental network adequacy mentions in renewal/RFR files must not block normal assignment.
7. Preserve PTO/capacity explanation in recommendation logic.
8. Preserve source-backed behavior in code/tests, but keep source workbooks/documents local unless explicitly approved.

## File responsibilities

| File | Purpose |
|---|---|
| `src/AgentDesk.js` & `src/styles/agentDesk.css` | Main workspace shell, session manager, file uploader, attachment/SharePoint banner, CSS |
| `src/components/DeskModals.js` & `ErrorBoundary.js` | Rubric, password, Pre-QA, Workspace/Roster Settings modals, and UI crash recovery |
| `src/intake/runIntakeTask.js` & `IntakeRuleManager.js` | Intake orchestration, BOB/normal/compare modes, rule overrides |
| `src/intake/rulesEngine.js` & `referenceData.js` | Deterministic complexity, risk, PC/QA routing, and dynamic runtime roster overrides |
| `src/qa/QaReaderPane.js` & `qaReaderUtils.js` | Lazy-loaded QA Document Reader, AI style review, Pre-QA comparison, Excel/Word exporters |
| `src/scoring/runScoringTask.js` & `scoringEngine.js` | Scoring orchestrator, 5-dimension fallback engine, deep-dive and weak-question modals |
| `parser_server/parse_file.py` | FastAPI endpoints, API-key/upload-size guards, deterministic checklist & rubric scoring |
| `parser_server/doc_parsers.py` & `attachment_resolver.py` | PDF/DOCX/XLSX/PPTX/OCR parsing, `.zip`/`.msg`/`.eml`/embedded unpacking, SharePoint links |
| `parser_server/word_exporter.py` & `roster_store.py` | DOCX comment + `finalAnswer` XML writer and `/roster` Excel/JSON store |
| `parser_server/llm_gateway.py` | Azure OpenAI & Azure Anthropic sync/SSE streaming client + JSON repair |
| `tests/*.test.js` & `parser_server/test_*.py` | 20 frontend Node tests + 24 backend pytest tests |
| `Dockerfile`, `vite.config.js`, `.github/workflows/ci.yml` | Code-split Vite build, single-origin container image, and CI workflow |

## Validation commands

Run these after behavior changes:

```powershell
npm.cmd test
.\.venv\Scripts\python.exe -m pytest -q
.\.venv\Scripts\python.exe -m py_compile parser_server\parse_file.py parser_server\doc_parsers.py parser_server\attachment_resolver.py parser_server\word_exporter.py parser_server\roster_store.py parser_server\llm_gateway.py
npm.cmd run build -- --clearScreen false
```

## Local run commands

One-command local demo launcher:

```powershell
.\start-local.ps1
```

Frontend:

```powershell
npm.cmd install
npm.cmd run dev
```

Backend:

```powershell
cd parser_server
python -m pip install -r requirements.txt
python -m uvicorn parse_file:app --host 127.0.0.1 --port 8000
```

Health check:

```powershell
Invoke-RestMethod -Uri "http://127.0.0.1:8000/health"
```

## Do not accidentally commit

`.gitignore` excludes:

- `node_modules\`
- `dist\`
- `.env`, `.env.*`, except `.env.example`
- `parser_server\.env`
- Python caches and virtual environments
- logs/temp/db files
- `source_files\`

Before pushing, confirm no secrets or local validation documents are staged.
