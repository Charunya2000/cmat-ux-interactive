# CMAT Studio — Engineering Memory & Agent Handoff Log (`memory.md`)

> **Current docs:** [AGENTS.md](AGENTS.md) (start here), [DEPLOYMENT.md](docs/DEPLOYMENT.md) and [HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md). This file is a historical engineering log. Since it was written: the Split Studio / Full Canvas modes and `StudioWorkbench` live exchange were removed (chat-first layout; QA keeps a manuscript view); the `xlsx` (SheetJS) package and its build chunk were replaced by `src/intake/spreadsheet.js`; the Intake agent uses live SharePoint roster, routing and Book of Business data with a production gate (`CMAT_REQUIRE_LIVE_DATA`); GPT reasoning summaries can stream as live "thinking"; the Vite/React 19 frontend was replaced by a Next.js 15 App Router app (plain `.js`, root `app/` + `lib/` + `components/`, matching the Nexus OS `develop_1201` layout) where agent turns run server-side through `app/api/<agent>/route.js` and the backend URL is `CMAT_API_BASE_URL` (Vite commands, port 5173 and `VITE_*` variables below no longer apply). Current test counts: 68 frontend, 55 passed + 1 skipped backend.


> **Purpose**: Authoritative technical memory for subsequent AI coding agents and engineers working on the **Kaiser Permanente CMAT RFP Proposal Intelligence Studio**. Read this alongside [docs/ai-agent-handoff.md](docs/ai-agent-handoff.md) before modifying architecture, prompts, scoring math, or UI components.

---

## 1. Quick-Start & Verification Commands

Run all commands from the repository root (`C:\Users\rohit.ananthan\Desktop\CMAT AGENT PRE FINAL Draft`):

```powershell
# 1. Start both local backend (port 8000) and frontend (port 5173) in one step
.\start-local.ps1

# 2. Or start backend manually (IMPORTANT: run from parser_server/ or set PYTHONPATH)
Push-Location parser_server
..\.venv\Scripts\python.exe -m uvicorn parse_file:app --host 127.0.0.1 --port 8000
Pop-Location

# 3. Or start Vite dev server manually
npm.cmd run dev

# 4. Run full regression & build verification (all must pass with 0 errors)
node --test tests/*.test.js                                  # 20/20 frontend unit/integration tests
.\.venv\Scripts\python.exe -m pytest -q                      # 26/26 backend pytest tests (1 optional OCR skip)
node ./node_modules/vite/bin/vite.js build --clearScreen false  # Production code-split bundle check
Invoke-RestMethod -Uri "http://127.0.0.1:8000/health"        # Live backend & LLM readiness check
```

---

## 2. Core Architectural Principles (Non-Negotiable)

1. **Strict Agent Isolation**:
   - The three workflows—`intake` (**01 · Intake & Assignment**), `qa` (**02 · QA Style Review**), and `score` (**03 · RFP Scoring**)—maintain **isolated** session histories, file packets, and controls (`sessions = { intake: [], qa: [], score: [] }` in `src/AgentDesk.js`). Do **not** merge them into a single cross-bleeding agent unless business requirements explicitly change.
2. **Hybrid Deterministic + Grounded LLM Design**:
   - **Intake & Assignment**: LLM extracts factual packet fields (`/extract-profile`), while `src/intake/rulesEngine.js` deterministically computes complexity (`Level 1–5`), PTO conflicts, capacity scores, Book-of-Business (`"bob"` / `"normal"` / `"compare"`) preassignments, and Lead/Support PC + QA routing. Never let an LLM invent roster availability or override hard routing rules.
   - **QA Style Review**: `src/qa/qaEngine.js` runs deterministic Kaiser Permanente terminology, voice, formatting, placeholder, and compliance checks; `src/qa/QaReaderPane.js` provides side-by-side item-level AI style reviews, Pre-QA vs. Post-QA comparison (`/compare`), Excel export, and highlighted Word XML export (`/add-word-comments`).
   - **RFP Scoring**: All numeric math is computed deterministically in Python (`parser_server/parse_file.py`). Default 5-dimension mode uses yes/no checklist evidence signals (`score_dimensions_with_checklist_llm`, `temperature=0.0`); client-rubric mode uses verbatim-verified strength/gap candidate extraction (`_compute_score_from_candidates`) cached by content SHA-256 (`evidence_extraction_cache.json`, `rubric_result_cache.json`).
3. **Security & Git Hygiene**:
   - Azure OpenAI / Azure Anthropic / MS Graph credentials stay strictly in `parser_server/.env` (backend-only). Never place secrets in `VITE_*` variables or commit `source_files/`.

---

## 3. Complete Work Log Across Stages 1–4

### Stage 1: Demo Hardening, Word Export Fix & Attachment / SharePoint Pipeline
- **Local-First Backend Config** (`src/intake/config.js`, `src/intake/llmClient.js`):
  - Defaults to `http://127.0.0.1:8000/extract-profile` (or same-origin when hosted behind `CMAT_SERVE_DIST=true`), with runtime URL override stored in `localStorage["cmat.backend-api-url"]` via the top-right **Workspace Settings** slide-over drawer. Removed silent fallback to stale external Azure demo URLs.
- **Recursive Embedded & Companion Attachment Unpacking** (`parser_server/attachment_resolver.py`, `src/intake/fileParser.js`):
  - Recursively unpacks `.zip`, Outlook `.msg` (CFBF via `olefile`), `.eml`, and Office `word/embeddings/*`, `xl/embeddings/*`, `ppt/embeddings/*` (including OLE1 `Package` streams).
  - Extracts hidden hyperlinks from DOCX relationships, XLSX worksheet hyperlinks, PDF `/URI` annotations, and raw text.
  - Auto-resolves linked filenames when the user uploads the matching companion file into the session packet, and optionally downloads `*.sharepoint.com` links via Microsoft Graph (`MS_GRAPH_TENANT_ID`, `MS_GRAPH_CLIENT_ID`, `MS_GRAPH_CLIENT_SECRET` with SSRF host allowlisting).
  - `AttachmentLinksBanner` in `src/AgentDesk.js` alerts users when linked SharePoint/companion documents are referenced inside an uploaded packet and lets them attach missing files inline.
- **Word Export Fix** (`parser_server/word_exporter.py`, `/add-word-comments`):
  - Replaces `originalResponses` in the `.docx` body with `finalAnswer` (formatted bold + yellow highlight) even when `userComment` is empty, returning `X-Replaced-Count` and `X-Added-Comments` headers.

---

### Stage 2: Modularization, Deterministic Long-Doc Scoring & Dynamic Roster API
- **Frontend Modularization**:
  - Split monolithic `src/AgentDesk.js` (originally >10,180 lines) into focused modules:
    - `src/AgentDesk.js` — Studio chrome, isolated session state, multi-file packet manager, view-mode controller
    - `src/components/AppleMotionPrimitives.js` — Spring physics constants, `RadialScoreRing`, `AnimatedNumber`, `SegmentedControl`, `SpotlightCard`, `FileTypeBadge`, `ReasoningReceipt`
    - `src/components/StudioWorkbench.js` — Right-hand / full-screen Bento Workbenches for Intake, QA (`<QaReaderPane>`), and Scoring + `WorkbenchLiveExchange`
    - `src/components/DeskModals.js` — `WorkspaceSettingsModal` slide-over drawer (backend health + live Excel roster upload), `RubricPromptModal`, `FilePasswordPromptModal`, `PreQaUploadModal`, `TypingIndicator`
    - `src/components/MarkdownPrimitives.js` — Markdown tables, animated `CoverageBarCell`, emoji-sanitized `FormattedLine`
    - `src/components/ErrorBoundary.js` — Crash isolation wrapper
    - `src/qa/QaReaderPane.js` & `src/qa/qaReaderUtils.js` — Lazy-loaded Manuscript Reader & pure Q&A parser utilities
    - `src/scoring/ScoringPanels.js`, `QuestionGapModal.js`, `WeakQuestionModal.js` — Criterion gap cards, deep-dive accordion, question rewrite modals
    - `src/intake/IntakeRuleManager.js` — Interactive complexity/routing rule editor & `/rules` chat commands
    - `src/styles/agentDesk.css` — Kaiser Permanente Navy/Blue + Apple Liquid Glass design system
- **Backend Modularization** (`parser_server/`):
  - Extracted `doc_parsers.py`, `attachment_resolver.py`, `word_exporter.py`, `roster_store.py`, and `llm_gateway.py` from `parse_file.py` while keeping `parse_file:app` exports backward-compatible for existing tests.
- **Criteria-Aware Chunking & Rubric Scoring Fixes** (`parser_server/parse_file.py`):
  - Replaced blind head/tail truncation with `_select_relevant_chunks()` so evidence in middle sections of 100+ page RFPs is preserved in document order.
  - Fixed `UnboundLocalError` on `compact_prompt` in `score_with_rubric_llm` (`parser_server/parse_file.py`) when `RUBRIC_EVIDENCE_CACHE` missed (previously indented outside `except Exception as primary_parse_error:`).
  - Parallelized `_generate_criterion_gaps` with `ThreadPoolExecutor(max_workers=4)` to eliminate sequential LLM timeouts on multi-criterion rubrics.
  - Fixed `overall` rubric denominator calculation so `financial` and `postSubmission` criteria weights are excluded consistently with `runScoringTask.js`.
- **Dynamic Runtime Roster API** (`parser_server/roster_store.py`, `/roster`, `/roster/upload-xlsx`):
  - Allows uploading an updated CMAT roster `.xlsx` or JSON payload at runtime via Workspace Settings without editing `src/intake/referenceData.js`.

---

### Stage 3: Bundle Splitting, Auth/Upload Guards, Docker & CI
- **Code-Split Production Build** (`vite.config.js`):
  - Configured Rollup `manualChunks` (`react-vendor`, `ui-motion`, `bob-data`, `xlsx`) plus dynamic `import()` for `runIntakeTask`, `runQaTask`, `runScoringTask`, and `QaReaderPane`. Zero Vite chunk-size warnings.
- **API Hardening & Single-Origin Container** (`parser_server/parse_file.py`, `Dockerfile`, `.github/workflows/ci.yml`, `pyproject.toml`):
  - Optional `CMAT_API_KEY` authentication middleware (`Authorization: Bearer` or `X-API-Key`, exempting `/health` and static SPA assets).
  - Streaming upload size caps (`CMAT_MAX_UPLOAD_MB` default `50`, `CMAT_MAX_BATCH_MB` default `120`) returning `HTTP 413`.
  - Single-origin static SPA serving when `CMAT_SERVE_DIST=true` (built automatically by the multi-stage `Dockerfile`).

---

### Stage 4: Kaiser Permanente × Apple-Grade Studio UI/UX, Auto-Titling & Multi-Attachment Memory
- **Visual & Color Hierarchy** (`src/styles/agentDesk.css`, `src/AgentDesk.js`):
  - **KP Deep Navy Topbar** (`#00264B → #003B71 → #005C96`) with collapsible sidebar toggle (`Ctrl+\` / `⌘\`), live backend health pill, and Workspace Settings trigger.
  - **3-Tier Contrast Surfaces**: Ice-blue app canvas (`#E4EDF7`), tinted slate-blue navigation sidebar (`#EDF4FB`), and wide editorial studio (`min(1160px, 96%)` reading width in Conversation; `1220px` in Workbench).
  - **Per-Agent Semantic Accents**:
    - `intake`: KP Sapphire Blue (`#006BA6`)
    - `qa`: Clinical Emerald-Teal (`#0B7A5E`)
    - `score`: Royal Indigo-Blue (`#1D4ED8`)
  - **Apple Motion & Custom SVG Primitives** (`src/components/AppleMotionPrimitives.js`):
    - Damped spring physics (`stiffness: 400, damping: 35, mass: 0.82`), shared-element `layoutId` pills, cursor-tracking `SpotlightCard` hover sheens, SVG `RadialScoreRing` gauges, `tabular-nums` animated counters, squircle `FileTypeBadge` icons, and collapsible `ReasoningReceipt` (`Verified N workflow checks · Xs`).
    - All decorative cartoon emojis stripped from UI chrome and markdown rendering (`FormattedLine`) in favor of `1.5px` `lucide-react` vector icons.
- **3-Mode Flexible Studio Stage (`Conversation` · `Split Studio` · `Workbench / Manuscript / Scorecard`)**:
  - **Conversation (`chat`)**: Default spacious view (`min(1160px, 96%)`)—Intake and Scoring stay in Conversation view by default rather than auto-jumping into a cramped split.
  - **Split Studio (`split`)**: Draggable resize sash (`30%–68%`). In Split view, `MessageBubble` suppresses wide `5+` column markdown tables and duplicate deep-dive accordions on the left pane, showing a clean **"Interactive breakdown open in Studio Canvas →"** jump card so content never collides with the right-hand Workbench.
  - **Full Canvas (`canvas`)**: Full-screen Bento Workbench / Scorecard / QA Manuscript Reader with a floating bottom Omni-Pill composer (`kp-omni-dock.canvas-floating`).
  - **In-Place Workbench Action Feedback (`WorkbenchLiveExchange` in `src/components/StudioWorkbench.js`)**:
    - Clicking actions like **Explain selection math**, **Check PTO & risks**, or **Critical Gaps**—or asking a question from the floating bar while in Workbench/Scorecard-only mode—scrolls smoothly to the top of the Workbench, displays the live `Running: ...` progress indicator, and renders a dismissible **Studio Analysis** response card directly inside the Workbench (with follow-up chips and an `Open in Conversation` shortcut).
  - **Layout Clipping Safeguard**: `.wb-scroll-inner > *` and `.apple-spotlight-card` enforce `flex-shrink: 0` so `RadialScoreRing` hero cards (`wb-score-hero`, `wb-hero-row`) never clip vertically when long criterion lists render below them.
- **ChatGPT / Claude-Style Automatic Session Renaming**:
  - Backend `POST /generate-title` (`generate_smart_session_title` in `parser_server/parse_file.py`) + client `generateSmartSessionTitle` (`src/intake/llmClient.js`) + instant deterministic fallback `deriveHeuristicSmartTitle` (`src/AgentDesk.js`).
  - Automatically renames new chats after the first assistant turn (e.g., `"Spotsylvania Rubric Scoring"`, `"AARP · Celeste Routing"`).
  - Manual user edits via the sidebar pencil icon set `session.userRenamed = true` so auto-titling never overwrites user-chosen names.
- **Mid-Conversation Multi-Attachment Role Tagging & Multi-Turn Context**:
  - Every uploaded `File` receives an explicit `__cmatRole` (`response`, `rubric`, `companion`, `draft`, `packet`) via `tagFileRole()` in `src/AgentDesk.js`.
  - In **RFP Scoring**, `buildScoringBundle()` (`src/scoring/runScoringTask.js`) honors `__cmatRole` *before* text/filename heuristics so attaching additional exhibits/appendices mid-chat never hijacks the rubric slot or mixes rubric text into `[Document N: filename]` response text. Users can also click a file's role pill in the sidebar **Session Packet** list (`handleToggleFileRole`) to cycle `Response` ⇄ `Companion` ⇄ `Rubric`.
  - Dropping or paperclip-attaching files mid-conversation posts an inline confirmation message (`**Packet updated in this session** — attached ...`) and hides duplicate file tokens above the composer once messages exist (`hasMessages`).
  - All three custom chat pipelines—Intake (`/chat-stream`), QA (`/qa-chat-stream` in `runQaTask.js` + `QaChatRequest.conversationHistory`), and Scoring (`/score-chat-stream` in `runScoringTask.js` with cached `rubricScorecard` summary in `buildCompactScoringContext`)—receive rolling multi-turn `conversationHistory`.

---

## 4. Key API Endpoints (`parser_server/parse_file.py`)

| Endpoint | Method | Purpose |
|---|---|---|
| `/health` | `GET` | Backend status, parser capabilities, and Azure GPT / Anthropic readiness |
| `/extract` | `POST` | Raw multi-file text extraction, OCR, embedded unpacking & hyperlink detection |
| `/extract-profile` | `POST` | Intake profile extraction + semantic enrichment + validation |
| `/chat` / `/chat-stream` | `POST` | Grounded Intake & Assignment follow-up Q&A (JSON / SSE) |
| `/qa-chat` / `/qa-chat-stream` | `POST` | Grounded QA Review follow-up Q&A with `conversationHistory` (JSON / SSE) |
| `/extract-qa-items` | `POST` | Structured Q&A item extraction for `QaReaderPane` |
| `/compare` | `POST` | Pre-QA vs. Post-QA item comparison JSON |
| `/qa-sessions` | `GET`/`POST`/`DELETE` | Persistent QA reader & Pre-QA reference session storage |
| `/add-word-comments` | `POST` | Exports `.docx` with `finalAnswer` replacements (bold + yellow) & Word comments |
| `/score-dimensions` | `POST` | Deterministic 5-dimension checklist scoring (`USE_CHECKLIST_SCORING=1`) |
| `/score-with-rubric` | `POST` | Verbatim-verified client rubric scoring + parallelized criterion gap generation |
| `/score-chat` / `/score-chat-stream` | `POST` | Grounded Scoring follow-up Q&A with `conversationHistory` + cached rubric context |
| `/generate-title` | `POST` | Concise 3–6 word ChatGPT/Claude-style session title generator |
| `/roster` & `/roster/upload-xlsx` | `GET`/`POST`/`DELETE` | Runtime PC & QA roster management and `.xlsx` uploader |

---

## 5. Known Gotchas & Guardrails for Future Agents

1. **Running Uvicorn Working Directory**: `parser_server/parse_file.py` uses sibling imports (`from doc_parsers import ...`). Either run uvicorn with `WorkingDirectory` set to `parser_server/` (`python -m uvicorn parse_file:app`) or rely on `pyproject.toml` (`pythonpath = [".", "parser_server"]`) when running `pytest` from root.
2. **Scoring Cache Invalidation**: Rubric and evidence caches live in `parser_server/evidence_extraction_cache.json` and `parser_server/rubric_result_cache.json` keyed by `RUBRIC_SCORING_CACHE_VERSION`. Bump that version constant whenever changing candidate extraction schemas or `_compute_score_from_candidates` rules.
3. **Flex Scroll Containers**: Any card added directly inside `.wb-scroll` / `.wb-scroll-inner` must keep `flex-shrink: 0` so `overflow: hidden` spotlight cards never compress vertically on shorter laptop viewports.
4. **BOB & Classification Prompts in Intake**: Preserve the two-step confirmation prompts (`formatClassificationPrompt` when market/scope is missing, and `formatBobChoicePrompt` when a high/medium Book-of-Business match is found) — `tests/intake-regression.test.js` explicitly guards these workflows.
