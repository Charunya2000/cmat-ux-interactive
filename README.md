# Kaiser Permanente · CMAT AI Assistant

This repo contains a Next.js (App Router, plain `.js`) frontend and Python FastAPI backend for the CMAT AI Assistant demo. Each agent has its own page (`app/<agent>/page.js` → `/intake`, `/qa`, `/scoring`) and its own server route (`app/api/<agent>/route.js`) that runs the agent on the Next.js server and streams the reply. The layout matches the Nexus OS reference branch `develop_1201`.

## What's new (Next.js / Nexus OS update)

- **Next.js 15.5 + React 18, plain `.js` only.** Vite, `index.html` and all `.jsx` files are gone; `npm.cmd run dev` / `npm.cmd run build` / `npm.cmd start` use Next.js on port 3000 (not 5173).
- **Per-agent `page.js` + `route.js`** in `app/`, server helpers in `lib/`, client shell in `components/`; agent logic stays in `src/`.
- **Agents run server-side.** The browser posts each turn (files + history) to `/api/intake|qa|scoring` and receives streamed tokens; the server calls FastAPI with `CMAT_API_KEY`, so no backend URL or key reaches the browser.
- **Environment:** set `CMAT_API_BASE_URL` (the old `PYTHON_API_URL` still works); `VITE_*` variables are ignored, use the `NEXT_PUBLIC_*` names in [.env.example](.env.example).
- **Operational notes:** AI rate limits for agent turns are per web server, not per user (raise `CMAT_AI_RATE_LIMIT_PER_MIN`); the Settings drawer's direct backend URL no longer affects agent turns; complexity-override analytics are kept in server memory. Details in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) and [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).

## Documentation

| Read this | For |
| --- | --- |
| [AGENTS.md](AGENTS.md) | **Start here.** What the app is, repo map, commands, "where to change what" tables, rules and gotchas |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Deploying and operating: every environment variable, live data (SharePoint), security, backups, monitoring, API list, troubleshooting, rollback |
| [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md) | How each agent decides: pipelines, formulas, weights and thresholds |

Older design notes and handoff logs are kept for history and may be out of date: [docs/intake-assignment-workflow.md](docs/intake-assignment-workflow.md), [docs/FINAL-workflow.md](docs/FINAL-workflow.md), [docs/flow-diagrams-with-sources.md](docs/flow-diagrams-with-sources.md), [docs/intake-dropdown-merge-handoff.md](docs/intake-dropdown-merge-handoff.md), [docs/ai-agent-handoff.md](docs/ai-agent-handoff.md), [memory.md](memory.md).

## Quick start (Local Demo)

One-command local startup (starts FastAPI parser backend on `127.0.0.1:8000` and the Next.js frontend on `127.0.0.1:3000`):

```powershell
.\start-local.ps1
```

Or start each service separately:

Frontend (Next.js; set `CMAT_API_BASE_URL` in `.env.local` if the backend is not on `http://127.0.0.1:8000`):

```powershell
npm.cmd install
npm.cmd run dev -- --hostname 127.0.0.1 --port 3000
```

Backend:

```powershell
cd parser_server
..\.venv\Scripts\python.exe -m pip install -r requirements.txt
..\.venv\Scripts\python.exe -m uvicorn parse_file:app --host 127.0.0.1 --port 8000
```

> **Note:** The browser only talks to the app's own server routes. Each agent turn is posted to that agent's route (`app/api/intake|qa|scoring/route.js`), which runs the agent on the Next.js server and streams the reply back; other calls (health, live data, the QA manuscript reader, exports) go through the allowlisted proxies in `app/api/*/[...path]/route.js`. Both call the backend at `CMAT_API_BASE_URL` (the older `PYTHON_API_URL` still works) and add `CMAT_API_KEY` on the server, so the backend URL and key never reach the browser. For local debugging you can save a direct parser URL (for example `http://127.0.0.1:8000/extract-profile`) in the top-right **Workspace Settings** drawer, which also shows live health and **Live data sources**; that override affects only the browser's own calls, not agent turns.

The frontend layout follows the Nexus OS reference branch (`develop_1201`): plain `.js`, `app/<agent>/page.js` + `app/api/<agent>/route.js` per agent, server helpers in `lib/`. It runs on Next.js 15.5 + React 18.

## Automated Tests

```powershell
# Frontend unit, regression, agent-route and API-proxy tests (68 tests)
npm.cmd test

# Backend parser, attachment/SharePoint, Word export, scoring, auth, roster, live reference data & reasoning-stream tests (55 passed, 1 skipped)
.\.venv\Scripts\python.exe -m pytest -q
```

## Live data (production)

The bundled consultant roster, routing rules (market → capsule) and Book of Business are **development samples**. In production the Intake agent uses live copies held by the backend:

| Source | How it gets live | Stored in `CMAT_DATA_DIR` |
| --- | --- | --- |
| Consultant roster & PTO | SharePoint sync or **Settings → Live data sources → Upload .xlsx** | `roster_override.json` |
| Routing rules | SharePoint sync or upload | `routing_rules.json` |
| Book of Business | SharePoint sync or upload | `bob_assignments.json` |

**SharePoint sync** (backend `.env`, uses the `MS_GRAPH_*` app credentials, which need the `Files.Read.All` or `Sites.Read.All` application permission):
- `CMAT_SHAREPOINT_WORKBOOK_URL`: one workbook holding the roster sheets, a routing sheet and a Book of Business sheet. Or set `CMAT_SHAREPOINT_ROSTER_URL`, `CMAT_SHAREPOINT_ROUTING_URL` and `CMAT_SHAREPOINT_BOB_URL` separately.
- `CMAT_SHAREPOINT_SYNC_MINUTES=15`: how often to re-check (`0` = once at startup). Unchanged files are skipped; **Sync now** in Settings forces a check. Open browsers pick up changes within about 30 seconds.

**Workbook layout**:
- Sheet names containing `Routing`, `Routes` or `Rules` are read as routing rules. Columns: `Market`, `Capsule` (`I`–`V`, `1`–`5`, or `Auto`), optional `Team Lead`, `Preferred PCs`, `Handling` (`standard`, `huddle`, `BoB`), `Director Review`, `Aliases` (other names for the market, e.g. `Las Vegas`), `Notes`. Live routing replaces the sample routing completely, and the team lead is taken from the roster when blank.
- Sheet names containing `BoB`, `Book of Business` or `Projects` are read as the Book of Business. Columns: `Client` / `Display Name`, `Proposal Name`, `Request Type`, `Opportunity Type`, `Business Line`, `Region`, `Lead PC`, `Support PCs`, `QA Reviewer` (plus optional `Complexity`, `In Scope`, `Secondary Support`, `Regional Support`, `PCT Lead`).
- All other sheets are read as the roster, as before.

**Production gate**: set `CMAT_REQUIRE_LIVE_DATA=true` on the backend (or `NEXT_PUBLIC_CMAT_REQUIRE_LIVE_DATA=true` at build time). Until every source is live, Intake still reads files and scores complexity but will not recommend people. Without the gate, recommendations made from sample data carry a "development sample data" note. Rules set in the in-app **Rules** panel still override the routing workbook.

## Production Containers

The app ships as two services:

| Service | Build | Port | Key settings |
| --- | --- | --- | --- |
| Backend (FastAPI API) | `Dockerfile` | 8000 | `parser_server/.env` (Azure OpenAI, `CMAT_API_KEY`, live data …) |
| Frontend (Next.js UI + agent routes + `/api` proxy) | `Dockerfile.web` | 3000 | `CMAT_API_BASE_URL` (backend base URL), `CMAT_API_KEY` (same value as the backend) |

```powershell
docker build -t cmat-api:latest .
docker run --rm -p 8000:8000 --env-file parser_server/.env -v cmat-data:/app/data cmat-api:latest

docker build -f Dockerfile.web -t cmat-web:latest .
docker run --rm -p 3000:3000 -e CMAT_API_BASE_URL=http://host.docker.internal:8000 -e CMAT_API_KEY=<same as backend> cmat-web:latest
```

On Nexus OS the Next.js app is deployed with the platform's standard Next.js build (`npm run build` / `npm start`); set `CMAT_API_BASE_URL` to the backend App Service URL and `CMAT_API_KEY` as server-side settings. The `cmat-data` volume keeps QA sessions and roster changes when the backend container is replaced. These are JSON files with an in-process lock, so run a single backend replica until they move to a shared database.

Optional production environment controls in `parser_server/.env`:
- `CMAT_API_KEY=<secret>`: Enforces `Authorization: Bearer <secret>` (or `X-API-Key`) on all API routes while keeping `/health` open for liveness probes.
- `CMAT_MAX_UPLOAD_MB=50` / `CMAT_MAX_BATCH_MB=120`: Rejects oversized uploads with HTTP `413`. Requests whose declared size is too large are refused before reading; Word/Excel/PowerPoint files that would expand past 200 MB when unzipped are also refused.
- `CMAT_SERVE_DIST=true`: Legacy single-container mode that serves a static `dist/` SPA from FastAPI. Not used with the Next.js frontend.
- `CMAT_DATA_DIR`: Folder for `qa_sessions.json`, `roster_override.json`, `routing_rules.json`, `bob_assignments.json` and scoring caches/examples (Docker image: `/app/data`).
- `PORT`: Port the Docker image listens on (default `8000`; set automatically by Azure App Service).
- `CMAT_CORS_ORIGINS`: Extra exact browser origins allowed to call the API (comma-separated). Only localhost, VS Code webviews and the configured App Service origin are allowed by default.
- `CMAT_AI_RATE_LIMIT_PER_MIN=120`: AI requests per client per minute (HTTP `429` when exceeded; `0` disables). All browser traffic reaches the backend from the Next.js server, so set `CMAT_TRUST_FORWARDED_FOR=true` when the web app sits behind a load balancer that appends the client IP (Azure App Service, Nexus OS ingress) so the limit applies per user.
- `CMAT_ENABLE_GRAPH_LINK_FETCH=false`: Server-side SharePoint link download. Keep off until per-user sign-in exists (see below).
- `CMAT_LOG_LEVEL=INFO`: Parser server log level (`DEBUG` adds proposal snippets to scoring logs).
- `CMAT_ENABLE_DEBUG_ENDPOINTS=false`: Developer-only routes such as `/debug-docx` return `404` unless set to `true`.

## Architecture Highlights

- **Frontend (`src/`)**:
  - `app/` — Next.js App Router: `layout.js` renders the workspace once (so sessions survive page changes); `page.js` per agent (`/intake`, `/qa`, `/scoring`); `api/<intake|qa|scoring|shared>/[...path]/route.js` proxy to FastAPI using the allowlist in `lib/backendRoutes.js`.
  - `AgentDesk.js` + `styles/agentDesk.css` — unified, chat-first multi-agent workspace shell that follows the URL. Answers render as interactive result cards (`components/ChatResultCards.js`) with Copy / Regenerate / Download actions; the composer supports `/` slash commands; capability cards ask for a file and then run automatically.
  - `components/StudioWorkbench.js` — `QaManuscriptWorkbench`, the QA-only full-width manuscript review opened from the chat header or QA result card ("Back to chat" returns).
  - `components/chatInteractions.js` — pure helpers for answer cleanup/export, QA snapshot parsing, and slash-command matching.
  - `intake/` — Assignment Agent (`rulesEngine.js`, `IntakeRuleManager.js`, dynamic PC/QA roster & BOB preassignment).
  - `qa/` — QA Reviewer & lazy-loaded `QaReaderPane.js` (side-by-side style review, Pre-QA comparison, Excel & Word revision/highlight exports).
  - `scoring/` — RFP Scoring Agent (`scoringEngine.js`, `ScoringPanels.js`, `QuestionGapModal.js`, `WeakQuestionModal.js`).
- **Backend (`parser_server/`)**:
  - `parse_file.py` — FastAPI orchestration, deterministic checklist & candidate-verified rubric scoring, criteria-aware long-RFP chunk selection.
  - `doc_parsers.py` — PDF, DOCX, XLSX/XLSM, PPTX, CSV, OCR, and password-protected Office decryption.
  - `attachment_resolver.py` — recursive `.zip`, `.msg`, `.eml`, and embedded Office object unpacking, hidden hyperlink discovery, companion-file matching, and optional SharePoint Graph download.
  - `word_exporter.py` — DOCX XML comment injection + bold/yellow-highlighted `finalAnswer` replacement.
  - `roster_store.py` — live consultant roster & PTO override API (`/roster`, `/roster/upload-xlsx`).
  - `reference_data.py` — live routing rules and Book of Business (`/routing`, `/bob`, `/bob/match`) plus scheduled SharePoint sync (`/reference-data/status`, `/reference-data/sync`).
  - `llm_gateway.py` — Azure OpenAI & Azure Anthropic sync/SSE streaming gateway with JSON auto-repair.

## Backend secrets

Copy `parser_server/env.example` to `parser_server/.env` and keep credentials in backend environment only:

```env
AZURE_OPENAI_ENDPOINT=<azure-openai-endpoint>
AZURE_OPENAI_DEPLOYMENT=<gpt-deployment-name>
AZURE_OPENAI_API_KEY=<secret>
AZURE_OPENAI_API_VERSION=<api-version>
```

Optional live thinking: with a GPT reasoning deployment (for example GPT-5.1), set `AZURE_OPENAI_REASONING_SUMMARY=auto` (and optionally `AZURE_OPENAI_REASONING_EFFORT=low|medium|high`). Chat answers then stream through the Azure OpenAI Responses API and the model's reasoning summary appears live while it answers. Summaries are not returned for every reply. If the deployment does not support this, the server logs a warning and falls back to normal streaming.

Optional Microsoft Graph credentials (`MS_GRAPH_TENANT_ID`, `MS_GRAPH_CLIENT_ID`, `MS_GRAPH_CLIENT_SECRET`, or `MS_GRAPH_ACCESS_TOKEN`) plus `CMAT_ENABLE_GRAPH_LINK_FETCH=true` enable automatic server-side fetching of `*.sharepoint.com` links found inside RFP files. This uses the app's own permissions, not the uploader's, so leave it off until Entra SSO with on-behalf-of tokens (or `Sites.Selected` for specific sites) is in place. When it is off, unresolved SharePoint links are surfaced in the UI banner so users can attach the companion file directly.

Do not put LLM or Graph keys in frontend `.env` files. The frontend's only secret is `CMAT_API_KEY`, which is server-only (no `NEXT_PUBLIC_` prefix) and is read by the proxy route handlers.

## Open item: login & security (before real users)

The API is protected by a single shared key (`CMAT_API_KEY`). The Next.js proxy now adds that key on the server, so it is no longer visible in the browser, but there is still no user login: anyone who can reach the web app can use it, and there is no per-user access, permission-based agent visibility, or audit trail.

Before production, add sign-in, preferably **SSO with Microsoft Entra ID** (or the Nexus OS platform's identity): users sign in with KP accounts, the proxy route handlers check the session, and agents can be limited by role or group.

Also run `npm audit` and the Sonatype scan on the KP VDI before release.
