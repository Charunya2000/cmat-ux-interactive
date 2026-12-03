# AGENTS.md — CMAT Studio start here

This is the entry point for anyone, person or AI coding agent, who deploys, maintains or changes **CMAT Studio**, the Kaiser Permanente RFP proposal assistant. Read it first. It tells you where everything is and which file to edit for each kind of change.

> File references name the **function or constant** to look for rather than a line number, because line numbers drift. Use your editor's symbol search (Ctrl+Shift+O / Ctrl+T in VS Code) or `grep` to jump to them.

---

## 1. What the app is

CMAT Studio is a chat-first web app with three AI agents:

| Agent | Key | What it does | Folder |
| --- | --- | --- | --- |
| **Intake & Assignment** | `intake` | Reads an RFP / questionnaire / assignment email, scores complexity (Level 1–5), routes the markets to a capsule, checks the Book of Business (BoB), and recommends a lead and support Proposal Consultant (PC) and a QA reviewer. | [src/intake/](src/intake/) |
| **QA Style Review** | `qa` | Checks a draft proposal against the KP style guide (terminology, voice, placeholders, compliance, citations …), gives a readiness score, and opens a question-by-question manuscript reader with rewrites and Word/Excel export. | [src/qa/](src/qa/) |
| **RFP Scoring** | `score` | Scores a draft proposal "through the buyer's lens": 5 default dimensions, or the client's own rubric with verbatim-verified evidence. | [src/scoring/](src/scoring/) |

It has two parts:

- **Frontend**: Next.js 15 (App Router) + React 18 app. Routes are in [app/](app/), server helpers in [lib/](lib/), the workspace UI and agent logic in [src/](src/). Plain `.js` files only (no `.jsx`/TypeScript). Each agent has its own page (`app/<agent>/page.js`), its own server-side runner route (`app/api/<agent>/route.js`) and its own backend proxy (`app/api/<agent>/[...path]/route.js`).
- **Backend**: Python 3.12 FastAPI service in [parser_server/](parser_server/). It parses documents, calls Azure OpenAI and stores live reference data. The browser never calls it directly: agent turns run on the Next.js server (`app/api/<agent>/route.js`), and the `[...path]` proxies forward the remaining browser calls. Both use `CMAT_API_BASE_URL` (the older `PYTHON_API_URL` still works) and add the API key on the server.

**Core design rule:** the LLM **extracts facts and writes text**; **deterministic code** makes the decisions (complexity level, capsule, who gets assigned, QA readiness, client-rubric scores) so results are repeatable and explainable. Keep it that way.

> **One known exception:** in the Scoring agent's **default 5-dimension mode** (no client rubric uploaded), GPT currently sets the dimension scores directly (`score_dimensions_with_llm`); the rule-based scores in `scoringEngine.js` are used only when the AI is unavailable. Setting `USE_CHECKLIST_SCORING=true` on the backend switches this mode to "LLM answers yes/no per signal, Python computes the number". Client-rubric scoring is always computed in Python.

---

## 2. Documentation map: where to find what

| I need to… | Read |
| --- | --- |
| Deploy, configure, secure, monitor or troubleshoot the app | [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) |
| Understand **how each agent decides** (formulas, weights, thresholds, pipelines) | [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md) |
| Change a business rule quickly | [§5 "Where to change what"](#5-where-to-change-what) below |
| Run locally / run tests | [§4 Commands](#4-commands) below, or [README.md](README.md) |
| See every backend endpoint and environment variable | [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) §4 and §9 |
| Historical background (engineering log, July 2026 design docs) | [memory.md](memory.md), [docs/intake-assignment-workflow.md](docs/intake-assignment-workflow.md), [docs/FINAL-workflow.md](docs/FINAL-workflow.md), [docs/flow-diagrams-with-sources.md](docs/flow-diagrams-with-sources.md). These are **historical** and partly out of date; when they disagree with the files above, the files above win. |
| Functional specification (Word) | `docs/CMAT_Enterprise_Functional_Specification_v2.1.docx` |

---

## 3. Repository map

```text
AGENTS.md                  ← you are here
README.md                  quick start, tests, container, live-data summary
Dockerfile                 backend container: FastAPI API only (port 8000)
Dockerfile.web             frontend container: Next.js UI + /api proxy (port 3000)
start-local.ps1            Windows: starts backend (8000) + Next.js frontend (3000) together
.env.example               frontend settings: server-only CMAT_API_BASE_URL / CMAT_API_KEY + public NEXT_PUBLIC_* flags
.github/workflows/ci.yml   CI: frontend tests + build, backend py_compile + pytest
next.config.mjs            Next.js config; jsconfig.json adds the @/* → repo-root import alias
pyproject.toml             pytest discovery (testpaths = parser_server)

app/                       NEXT.JS APP ROUTER
  layout.js                root layout: global CSS, fonts, metadata; renders the workspace shell once (StudioShell)
  page.js                  / (home)
  intake/page.js           /intake  → Intake agent      (pages render nothing; the shell follows the URL)
  qa/page.js               /qa      → QA Style Review
  scoring/page.js          /scoring → RFP Scoring
  not-found.js             unknown URLs fall back to home
  api/intake|qa|scoring/route.js   POST: runs one agent turn on the server, streams SSE (lib/agentRunRoute.js)
  api/<group>/[...path]/route.js   backend proxies for direct browser calls: intake, qa, scoring, shared
components/
  StudioShell.js           client-only loader for the shell (no server rendering: it uses window/localStorage)
  StudioApp.js             <ErrorBoundary><AgentDesk/></ErrorBoundary> + dialog host
lib/
  agentRoutes.js           agent key ↔ URL (AGENT_ROUTES, agentKeyFromPath)
  agentRunRoute.js         server-only agent route handler: multipart request → run → SSE events
  callAgentApi.js          browser side of the agent routes: posts files + payload, reads the SSE stream
  backendRoutes.js         ALLOWLIST of backend endpoints per proxy group; backend URL from CMAT_API_BASE_URL
  backendProxy.js          server-only proxy: CMAT_API_BASE_URL, CMAT_API_KEY, streaming pass-through

src/
  agents.js                AGENT REGISTRY: AGENTS list → AGENT_CONFIG / AGENT_KEYS (order = UI order); runAgentTask → /api/<agent>
  agentRunners.js          SERVER-SIDE runner per agent (option mapping → run*Task); used by lib/agentRunRoute.js
  AgentDesk.js            app shell ("use client"): home vs agent desk, URL sync, sidebar, sessions, upload, chat, streaming, health poll
  components/
    HomePage.js           landing page with one card per agent
    DeskModals.js         Workspace Settings drawer (connection + Live data sources), password/rubric/Pre-QA modals, ThinkingStream
    ChatResultCards.js    answer actions (Copy / Regenerate / Download)
    StudioWorkbench.js    QA full-width manuscript workbench
    AppleMotionPrimitives.js  animation + ReasoningReceipt ("Thought process")
    reasoningStream.js     live "thinking" accumulator (throttle + 8,000-char cap)
    chatInteractions.js    answer cleanup/export, slash-command matching
    MarkdownPrimitives.js markdown tables/lines renderer
    AppDialog.js, ErrorBoundary.js, useFocusTrap.js, useEscapeKey.js   a11y + crash isolation
  intake/                  Intake agent (see docs/HOW-IT-WORKS.md §3)
    intakeAgent.js        agent definition (copy, suggestions, file roles, result card)
    runIntakeTask.js       orchestration + message formatting (formatRecommendation …)
    rulesEngine.js         DETERMINISTIC core: complexity, routing, PC/QA ranking, risks
    ruleConfig.js          DEFAULT_INTAKE_RULE_CONFIG (weights/thresholds the Rules panel edits)
    routingData.js         market aliases + sample market→capsule routes; live routes replace them
    referenceData.js       sample PC/QA roster + runtime roster override; FULL_CAPACITY_SCORE
    liveData.js            live-vs-sample status, production gate, BoB resolution, 30 s poll
    bobData.js             sample Book of Business (dev only, ~290 KB, lazy-loaded)
    llmClient.js           ALL backend HTTP calls (browser: via the /api proxy; server: direct + API key) + SSE stream reader
    config.js              backend URL resolution (proxy base or stored debug override) + NEXT_PUBLIC_* flags
    fileParser.js, spreadsheet.js   in-browser file reading (xlsx/xlsm/csv/text) — no SheetJS
    IntakeRuleManager.js  in-app Rules panel + /rules chat command
    IntakeResultCard.js   fit ring / detected inputs / approve card
  qa/                      QA agent (qaEngine.js = deterministic rules; QaReaderPane.js = manuscript reader)
  scoring/                 Scoring agent (scoringEngine.js = default 5 dimensions; runScoringTask.js = orchestration)
  styles/agentDesk.css     the whole design system (:root tokens at top; homepage styles at the end)

parser_server/
  parse_file.py            FastAPI app: ALL endpoints, auth/CORS/limits middleware, extraction + scoring prompts
  llm_gateway.py           Azure OpenAI / Azure Anthropic clients, SSE streaming, reasoning summaries
  reference_data.py        live routing + BoB stores, SharePoint (Graph) sync, match_bob, status
  roster_store.py          live PC/QA roster store + Excel import
  doc_parsers.py           PDF / DOCX / XLSX / PPTX / CSV / OCR / password-protected Office
  attachment_resolver.py   .zip / .msg / .eml / embedded objects, hidden links, SharePoint link fetch
  word_exporter.py         DOCX export: replace answers (bold+yellow) + Word comments
  rubric_scoring_engine.py deterministic rubric scoring rules
  storage.py               optional Cosmos (Mongo) / Azure AI Search persistence
  env.example              backend settings template → copy to parser_server/.env
  test_*.py                backend tests

tests/                     frontend tests (node --test); fixtures/ has a sample xlsx
docs/                      deployment + logic docs (current) and historical docs/specs
source_files/              LOCAL ONLY (git-ignored): real KP source docs and example RFPs — never commit
```

---

## 4. Commands

Windows note: PowerShell blocks `npm.ps1`, so use **`npm.cmd`**.

```powershell
# One-time setup
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r parser_server\requirements-dev.txt
npm.cmd install
Copy-Item parser_server\env.example parser_server\.env    # then fill in Azure OpenAI values

# Run locally (backend 127.0.0.1:8000 + Next.js frontend 127.0.0.1:3000)
.\start-local.ps1

# Validate after ANY change (all must pass)
npm.cmd test                                                   # frontend tests
npm.cmd run build                                              # Next.js production build
Set-Location parser_server; ..\.venv\Scripts\python.exe -m pytest -q -p no:cacheprovider; Set-Location ..   # backend tests

# Health (direct, and through the Next.js proxy)
Invoke-RestMethod http://127.0.0.1:8000/health
Invoke-RestMethod http://127.0.0.1:3000/api/shared/health
Invoke-RestMethod http://127.0.0.1:8000/reference-data/status

# Containers (production shape): backend + frontend
docker build -t cmat-api:latest .
docker run --rm -p 8000:8000 --env-file parser_server/.env -v cmat-data:/app/data cmat-api:latest
docker build -f Dockerfile.web -t cmat-web:latest .
docker run --rm -p 3000:3000 -e CMAT_API_BASE_URL=http://host.docker.internal:8000 -e CMAT_API_KEY=<same as backend> cmat-web:latest
```

Uvicorn must run **from `parser_server/`** (`python -m uvicorn parse_file:app`) because the backend uses sibling imports.

---

## 5. Where to change what

The table names the file and the function or constant to edit. The full logic behind each item is in [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).

### Intake & Assignment

| Change | Edit | Notes |
| --- | --- | --- |
| Complexity weights (content 0.4 / volume 0.3 / opportunity 0.2 / additional 0.1) or volume thresholds (25/50/100/200) | `DEFAULT_INTAKE_RULE_CONFIG.complexity` in [src/intake/ruleConfig.js](src/intake/ruleConfig.js) | Users can also change these in the in-app **Rules** panel; their changes are saved in their browser (`cmat_intake_rule_config_v1`). |
| What counts as "content" / "opportunity" / "additional" complexity signals | `scoreComplexity` in [src/intake/rulesEngine.js](src/intake/rulesEngine.js) | Regex/keyword lists live inline in that function. |
| When a support PC is required (complexity ≥ 3, > 50 items, multi-market) | `DEFAULT_INTAKE_RULE_CONFIG.assignment` in [ruleConfig.js](src/intake/ruleConfig.js) | Also editable in the Rules panel. |
| Senior-review / compliance risk thresholds | `DEFAULT_INTAKE_RULE_CONFIG.risk` in [ruleConfig.js](src/intake/ruleConfig.js); risk text in `detectRisks` ([rulesEngine.js](src/intake/rulesEngine.js)) | |
| **Production** market → capsule routing | The **Routing** sheet of the SharePoint workbook (or Settings → Live data sources → Upload) | No code change. See [DEPLOYMENT.md §5](docs/DEPLOYMENT.md#5-live-data-roster-routing-book-of-business). |
| Sample/dev routing, or built-in market names & aliases | `DEFAULT_MARKET_ROUTES` (sample routes), `BUILTIN_MARKET_ALIASES`, `BUILTIN_MARKET_TAGS` in [src/intake/routingData.js](src/intake/routingData.js) | Live routing **replaces** the sample routes entirely; built-in aliases always stay. |
| Temporary capsule override for a market | In-app **Rules** panel (or `/rules` in chat) → `marketCapsuleOverrides` | Overrides beat the routing workbook. |
| Fit-score points (level 25, skills 25, capacity 20, PTO 15, workload 5, history 10) | `scoreCandidate` in [rulesEngine.js](src/intake/rulesEngine.js); capacity scale `FULL_CAPACITY_SCORE = 37` in [referenceData.js](src/intake/referenceData.js) | QA reviewer scoring is the parallel function inside `recommendQA`. |
| Which PC levels are eligible per complexity | `requiredPcLevels` / `requiredQaLevels` in [rulesEngine.js](src/intake/rulesEngine.js) | QA = one level above PC, max 5. |
| PTO look-ahead window (due date, else intake + 21 days) | `recommendPC` in [rulesEngine.js](src/intake/rulesEngine.js) (search for `21`) | |
| Number of alternates shown (3) | `scoredAlternates.slice(0, 3)` in [rulesEngine.js](src/intake/rulesEngine.js) | |
| BoB match thresholds (no match < 45, medium ≥ 55, high ≥ 70) | **Both** `match_bob` in [parser_server/reference_data.py](parser_server/reference_data.py) (live) **and** `findBobAssignment` in [src/intake/bobData.js](src/intake/bobData.js) (sample) | Keep them in sync. |
| Wording of the recommendation message | `formatRecommendation`, `recommendationContextLine`, `plainPcRationale`, `recommendationFactorsText` in [runIntakeTask.js](src/intake/runIntakeTask.js) | [tests/intake-regression.test.js](tests/intake-regression.test.js) checks some of this wording. |
| LLM extraction prompt / extracted fields | `extract_intake_profile_with_azure` and `enrich_intake_profile` in [parser_server/parse_file.py](parser_server/parse_file.py); field types in `validate_intake_extraction_contract` | The frontend sends files only; it has no extraction prompt. |
| Intake follow-up chat prompt | `answer_intake_question` / `answer_intake_question_stream` in [parse_file.py](parser_server/parse_file.py) | |
| Production gate message ("Live data isn't connected yet") | `liveDataGate` / `formatLiveDataBlocked` / `sampleDataNote` in [src/intake/liveData.js](src/intake/liveData.js) | |

### QA Style Review

| Change | Edit |
| --- | --- |
| Add/change a terminology rule (today: `KP`, `customer service`, `and/or`) | `STYLE_GUIDE_TERMS` in [src/qa/qaEngine.js](src/qa/qaEngine.js) |
| Add a banned phrase / new pattern check / change a finding's severity | the `addIssue(...)` calls inside `runQaReview` in [qaEngine.js](src/qa/qaEngine.js) |
| Readiness score formula | `readinessScore` in [qaEngine.js](src/qa/qaEngine.js) |
| Which categories a "style" / "brand" / "compliance" review shows | `filterQaIssues` in [qaEngine.js](src/qa/qaEngine.js) |
| Per-question AI review and rewrite prompts | [src/qa/qaReaderUtils.js](src/qa/qaReaderUtils.js) (review + rewrite instruction builders) |
| QA follow-up chat prompt | `answer_qa_question` / `answer_qa_question_stream` in [parse_file.py](parser_server/parse_file.py) |
| Word export formatting (bold + yellow replacement, comments) | [parser_server/word_exporter.py](parser_server/word_exporter.py) |
| Excel export columns | `exportToExcel` in [src/qa/QaReaderPane.js](src/qa/QaReaderPane.js) |

### RFP Scoring

| Change | Edit |
| --- | --- |
| Default 5 dimensions (Completeness, Specificity, Relevance, Persuasiveness, Compliance; 20 each), their signals and gaps | `SCORING_DIMENSIONS` in [src/scoring/scoringEngine.js](src/scoring/scoringEngine.js) (offline/rule-based scores) **and** the dimension prompt in `score_dimensions_with_llm` in [parse_file.py](parser_server/parse_file.py) (what GPT scores against by default). Keep the two in step. |
| Default score summary bands (≥ 85 / ≥ 70 / ≥ 55), letter grade and attention severities (Critical < 30, High < 60) | `scoreSummary`, `letterGrade`, `runScoringReview` in [scoringEngine.js](src/scoring/scoringEngine.js) |
| Criterion labels (Excellent ≥ 90, Mostly Met ≥ 80, Partially Met ≥ 65, At Risk ≥ 50) | `fitLabel` / `fitIcon` in [src/scoring/runScoringTask.js](src/scoring/runScoringTask.js) |
| Client-rubric letter grades (A ≥ 90, B ≥ 80, C ≥ 70, D ≥ 60, else F) and overall formula | the `grade = ...` lines in **both** `_score_with_evidence_extraction` and `score_with_rubric_llm` in [parse_file.py](parser_server/parse_file.py); per-criterion maths in `_compute_score_from_candidates` |
| Client-rubric guide approval gate, saved guide, provisional criteria and endpoints | `_build_rubric_guide`, `_approve_rubric_guide` and the `/rubric-guide*` routes in [parse_file.py](parser_server/parse_file.py); orchestration and cache key in [runScoringTask.js](src/scoring/runScoringTask.js); reviewer card in [RubricGuideCard.js](src/scoring/RubricGuideCard.js) with pure helpers (status, prefill, "edit scoring guide" command regex) in [rubricGuide.js](src/scoring/rubricGuide.js). The exact guide must be approved before scoring, and a reviewer confirms it (pre-ticked) on every new score request; only the card's `APPROVED_GUIDE_SCORE_PROMPT` starts rubric scoring. Explicit look-fors store the verbatim rubric quote; scoring evidence/gaps count only if they cite an approved look-for ID **and** share key terms with it (`_filter_candidates_by_approved_look_fors`, `_content_matches_look_for`). Per-criterion evidence is pinned (`_criterion_evidence_pin_key`) so re-approving one criterion doesn't shift the others. Bump `RUBRIC_GUIDE_VERSION` / both rubric cache versions when guide or filter logic changes (old approvals must then be re-reviewed). See [HOW-IT-WORKS.md §5](docs/HOW-IT-WORKS.md#5-rfp-scoring-agent). |
| Evidence strictness (quote must appear verbatim) | `_pick_top_strength_from_candidates`, `_pick_top_gap_from_candidates`, `_evidence_has_specific_thing`, `_normalize_for_verbatim_match` in [parse_file.py](parser_server/parse_file.py) |
| Rubric/evidence prompts, temperatures | `score_with_rubric_llm` (main client-rubric path), `_score_with_evidence_extraction` (fallback when `USE_EVIDENCE_BASED_RUBRIC_SCORING=false`), `_build_checklist_prompt` (checklist mode); `SCORING_MODEL_TEMPERATURE = 0.3`, `RUBRIC_TEXTUAL_MODEL_TEMPERATURE = 0.0` in [parse_file.py](parser_server/parse_file.py) |
| Which criteria get gap suggestions (< 80 %) | `_generate_criterion_gaps` in [parse_file.py](parser_server/parse_file.py) |
| **After changing any scoring rule** | bump `RUBRIC_SCORING_CACHE_VERSION` in [parse_file.py](parser_server/parse_file.py) **and** `RUBRIC_SCORE_CACHE_VERSION` in [runScoringTask.js](src/scoring/runScoringTask.js), or old cached scores keep appearing |

### App shell, look & feel, platform

| Change | Edit |
| --- | --- |
| Add / remove / reorder an agent | create `src/<agent>/<agent>Agent.js` with the same fields as [intakeAgent.js](src/intake/intakeAgent.js), add it to `AGENTS` in [src/agents.js](src/agents.js), add its key to the initial `sessions` state (`{ intake: [], qa: [], score: [] }`) in [AgentDesk.js](src/AgentDesk.js), add its server runner to `RUNNERS` in [src/agentRunners.js](src/agentRunners.js) with a matching `app/api/<route>/route.js` (`POST = createAgentRunHandler("<key>")`; `agentApiPath` in [lib/callAgentApi.js](lib/callAgentApi.js) derives `/api/<route>` from `AGENT_ROUTES`), add its URL to `AGENT_ROUTES` in [lib/agentRoutes.js](lib/agentRoutes.js) with a matching `app/<route>/page.js`, and (if the browser calls its endpoints directly) a proxy group in [backendRoutes.js](lib/backendRoutes.js) + `app/api/<group>/[...path]/route.js`. The homepage, sidebar and slash commands then follow automatically. Agent-specific extras (Rules button, rubric prompt, Pre-QA dialog, manuscript) are `agentKey === "…"` checks in AgentDesk. Details in [HOW-IT-WORKS.md §2](docs/HOW-IT-WORKS.md#2-the-shared-shell-all-agents). |
| Agent name, banner, headline, upload hint, suggestions, follow-up chips | that agent's `*Agent.js` (`name`, `greeting`, `suggestions`, `followUpPrompts`) |
| Homepage cards | [src/components/HomePage.js](src/components/HomePage.js) |
| Colours, fonts, spacing | `:root` tokens at the top of [src/styles/agentDesk.css](src/styles/agentDesk.css) |
| Settings drawer / Live data sources UI | `WorkspaceSettingsModal` in [src/components/DeskModals.js](src/components/DeskModals.js) |
| Backend URL logic | browser: [src/intake/config.js](src/intake/config.js) + `resolveApiEndpoint` in [llmClient.js](src/intake/llmClient.js); server: `backendBaseUrlFromEnv` (`CMAT_API_BASE_URL`, then `PYTHON_API_URL`) in [lib/backendRoutes.js](lib/backendRoutes.js), used by the proxy ([lib/backendProxy.js](lib/backendProxy.js)) and the agent routes (`configureServerBackend` in [lib/agentRunRoute.js](lib/agentRunRoute.js)). The Settings drawer's direct URL only affects the browser's own calls, not agent turns. |
| Agent turn request/stream protocol | server: [lib/agentRunRoute.js](lib/agentRunRoute.js) (multipart `payload` + `files`, SSE `token` / `thinking` / `progress` / `done` / `error`); browser: [lib/callAgentApi.js](lib/callAgentApi.js); options per agent: [src/agentRunners.js](src/agentRunners.js) |
| Health / live-data poll interval (30 s) | health `useEffect` in [src/AgentDesk.js](src/AgentDesk.js) (search `pollLiveReferenceData`) |
| LLM provider, timeouts (90 s), reasoning summaries | [parser_server/llm_gateway.py](parser_server/llm_gateway.py) + env vars ([DEPLOYMENT.md §4](docs/DEPLOYMENT.md#4-configuration-reference)) |
| Upload limits, API key, CORS, rate limit | env vars; code in the middleware section of [parse_file.py](parser_server/parse_file.py) (search `CMAT_API_KEY`) |
| Add a backend endpoint | the `@app.post` / `@app.get` block after `app = FastAPI(...)` in [parse_file.py](parser_server/parse_file.py); if the browser calls it directly, add its path to the right group in `BACKEND_ROUTE_GROUPS` ([lib/backendRoutes.js](lib/backendRoutes.js)) or the proxy returns 404 (calls made inside an agent run go straight to the backend); add the client call in [src/intake/llmClient.js](src/intake/llmClient.js) using `resolveApiEndpoint("/path")`; if it calls the LLM, add its path to `AI_RATE_LIMITED_PREFIXES` |

---

## 6. Rules that must not be broken

1. **Secrets stay on the server.** Azure OpenAI, Graph and API keys go only in `parser_server/.env` or the host's app settings; the frontend's `CMAT_API_KEY` and `CMAT_API_BASE_URL` are server-only (used by the `route.js` handlers). Never put secrets in `NEXT_PUBLIC_*` variables: those are compiled into the public JavaScript bundle.
2. **Never commit** `parser_server/.env`, `.env`, `source_files/` (real KP documents), or runtime data (`*_cache.json`, `qa_sessions.json`, `roster_override.json`, `routing_rules.json`, `bob_assignments.json`, `scoring_examples.json`, `rubric_guides.json`). `.gitignore` already covers these; check before pushing.
3. **The LLM never decides assignments, complexity, QA readiness or client-rubric scores.** It extracts facts and writes prose; [rulesEngine.js](src/intake/rulesEngine.js), [qaEngine.js](src/qa/qaEngine.js), [scoringEngine.js](src/scoring/scoringEngine.js) and the Python scoring functions decide. (Exception: default-dimension scoring, see §1.)
4. **Keep the confirmation prompts in Intake.** Missing market/scope asks the user to classify first (`formatClassificationPrompt`), and a medium/high BoB match asks "Use BOB preassignment / Run normal matching / Compare both" (`formatBobChoicePrompt`). Tests guard both.
5. **Network-adequacy guardrail:** passing mentions of network adequacy in renewal files must not block normal assignment. It's enforced in `extractWithLocalRules` (the `networkPrimary` check) in [rulesEngine.js](src/intake/rulesEngine.js) and in the extraction prompt (`networkAdequacyScope: mentioned-only`) in [parse_file.py](parser_server/parse_file.py).
6. **Bundled roster, routing and BoB are development samples.** Production must run on live data (see [DEPLOYMENT.md §5](docs/DEPLOYMENT.md#5-live-data-roster-routing-book-of-business)), ideally with the production gate on.
7. **Agents stay isolated.** Each agent has its own session list and file packet (`sessions = { intake, qa, score }` in AgentDesk). Don't let one agent's files leak into another.
8. **No new dependencies without review.** The xlsx/SheetJS package was removed on purpose; spreadsheets are handled by [src/intake/spreadsheet.js](src/intake/spreadsheet.js). Backend dependencies are pinned in [parser_server/requirements.txt](parser_server/requirements.txt).

---

## 7. Conventions and gotchas

- **Tests to update when behaviour changes:** frontend tests in [tests/](tests/) (Node's built-in `node --test`; no Jest), backend tests in `parser_server/test_*.py`. Add a focused test next to the existing ones for the area you change.
- **Line endings are mixed per file** (for example `README.md`, `agentDesk.css` and `tests/*.js` are CRLF; `rulesEngine.js` and `AgentDesk.js` are LF). Keep each file's existing style. Check with `git ls-files --eol <file>`.
- **Files are `.js`, never `.jsx`** (the Nexus OS platform requires it). Next.js compiles JSX inside `.js` files. Components that use hooks or browser APIs need `"use client"` at the top of the file that crosses the server → client boundary (today: `components/StudioShell.js`, `components/StudioApp.js`, `src/AgentDesk.js`). Code imported by `src/agentRunners.js` also runs on the server, so guard browser-only APIs with `typeof window`.
- **Next.js 15 + React 18** match the Nexus OS reference branch (`develop_1201` uses 14.2); 15.5 is used because 14.x has unpatched security advisories. `package.json` pins `postcss` via `overrides` to clear an advisory in Next's bundled copy.
- **The Node tests run outside Next.js**, so there is no `window`; the backend base URL defaults to `http://localhost:3000/api` and requests go to `/api/<group>/<endpoint>`. Tests that need the network stub `globalThis.fetch`.
- **Chat history is not saved in the browser.** Sessions live in React state (`sessions` in AgentDesk) and disappear on page reload. QA reader sessions are the exception; they're saved on the backend (`qa_sessions.json`).
- **The intake fallback extractor guesses the client from the file name** when the LLM is unavailable, so BoB matching works best with the LLM online.
- **`NEXT_PUBLIC_INTAKE_MODE` must be `llm-extraction` (or unset) in production.** `demo-aarp` skips backend LLM extraction entirely. `NEXT_PUBLIC_*` values are baked in at `next build` time; rebuild after changing them.
- **JSON-file storage is single-instance.** Run **one** backend replica until storage moves to a shared database.
- **Scoring caches** are keyed by the cache version constants; bump them after changing scoring logic (see §5).
- CORS only matters for the optional direct-backend debug URL: the browser normally talks to its own origin (`/api/*`) and the Next.js server calls FastAPI. The backend allow-list has one hard-coded Azure App Service origin (`*.canadacentral-01.azurewebsites.net`); add others with `CMAT_CORS_ORIGINS`.

---

## 8. Open items before real users

Tracked in [README.md](README.md#open-item-login--security-before-real-users) and [DEPLOYMENT.md §6](docs/DEPLOYMENT.md#6-security):

1. **Login & security.** There is no user sign-in yet. The API key (`CMAT_API_KEY`) now stays on the Next.js server and is added by the `route.js` handlers, so the browser never sees it, but anyone who can reach the web app can still use it. Recommended fix: Microsoft Entra ID SSO (or the Nexus OS platform's sign-in) checked in the `route.js` handlers, with per-role agent access (this is also what enables "users see only the agents they're permitted to use").
2. **Shared storage** (Cosmos/Postgres/Blob) instead of JSON files, so the app can scale past one replica.
3. **Security scans:** `npm audit` and the Sonatype scan on the KP VDI before release.
4. **Live data turned on** with `CMAT_REQUIRE_LIVE_DATA=true`.
