# CMAT Studio — Deployment & Operations Guide

For whoever builds, deploys, configures or supports CMAT Studio. Start at [AGENTS.md](../AGENTS.md) for the overall map; for how the agents make decisions, see [HOW-IT-WORKS.md](HOW-IT-WORKS.md).

**Contents**

1. [Architecture](#1-architecture)
2. [Prerequisites](#2-prerequisites)
3. [Build and deploy](#3-build-and-deploy)
4. [Configuration reference](#4-configuration-reference)
5. [Live data (roster, routing, Book of Business)](#5-live-data-roster-routing-book-of-business)
6. [Security](#6-security)
7. [Persistence and backups](#7-persistence-and-backups)
8. [Health and monitoring](#8-health-and-monitoring)
9. [API endpoint reference](#9-api-endpoint-reference)
10. [Release checklist](#10-release-checklist)
11. [Troubleshooting](#11-troubleshooting)
12. [Rollback](#12-rollback)

---

## 1. Architecture

```text
 Browser
   │  https://<web-host>/  /intake  /qa  /scoring   (+ /api/<agent> and /api/<group>/<endpoint>)
   ▼
 Next.js web app  (app/, App Router, port 3000 — Nexus OS or Dockerfile.web)
   ├─ page.js per agent; layout.js keeps one workspace shell mounted
   ├─ agent routes: POST /api/intake|qa|scoring → runs the agent on the server, streams SSE
   │    (lib/agentRunRoute.js → src/agentRunners.js; calls CMAT_API_BASE_URL directly)
   └─ route.js proxies: /api/intake|qa|scoring|shared/* → CMAT_API_BASE_URL
        (allowlist in lib/backendRoutes.js; both add Authorization: Bearer CMAT_API_KEY)
   │
   ▼
 FastAPI backend  (parser_server/parse_file.py, uvicorn, port 8000 — App Service / Dockerfile)
   ├─ parses uploads (PDF/DOCX/XLSX/PPTX/CSV/ZIP/MSG/EML, OCR via Tesseract)
   ├─ calls Azure OpenAI (GPT)  ── optional Azure Anthropic
   ├─ stores app data as JSON files in CMAT_DATA_DIR (/app/data in Docker)
   └─ syncs roster / routing / Book of Business from SharePoint via Microsoft Graph
```

- **Two services, one browser origin.** The Next.js app ([Dockerfile.web](../Dockerfile.web), or the Nexus OS Next.js build) serves the UI, the per-agent server routes and the `/api/*` proxy. The FastAPI backend ([Dockerfile](../Dockerfile), Python 3.12) serves only the API. The browser only talks to the web app, so CORS isn't needed. There is no database.
- **The browser holds no secrets.** AI and Graph credentials live in backend environment variables; the shared `CMAT_API_KEY` is added by the Next.js server and never sent to the browser.
- **Agents run on the web server.** Each chat turn is posted (files + history) to `/api/<agent>`; the Next.js server parses spreadsheets, runs the deterministic engines and calls FastAPI directly, then streams the reply. Browser-side calls that remain (health, live data, QA manuscript reader, exports) use the proxy below.
- **Only allow-listed endpoints are proxied.** Each group's `[...path]/route.js` forwards only the paths listed for it in [lib/backendRoutes.js](../lib/backendRoutes.js) (`/debug-docx` is never exposed). Add endpoints the browser calls directly there.
- **Deterministic decisions.** The LLM extracts facts and writes text; code makes assignments and rubric scores (one exception, default-dimension scoring, is explained in [HOW-IT-WORKS.md §5](HOW-IT-WORKS.md#5-rfp-scoring-agent)).
- **Single replica only.** Data is stored in JSON files guarded by an in-process lock. Running two instances would let them overwrite each other.

---

## 2. Prerequisites

| Need | Why | Notes |
| --- | --- | --- |
| Azure OpenAI resource + GPT deployment | Extraction, chat answers, QA rewrites, rubric evidence | Endpoint, deployment name, key, API version. A reasoning model (e.g. GPT-5.1) enables the live "thinking" stream. |
| Container host | Runs the image | Azure App Service for Containers, Azure Container Apps, or any Docker host. Must allow **one** replica with a persistent volume. |
| Persistent storage mounted at `/app/data` | Keeps QA sessions, live roster/routing/BoB and caches across restarts | Azure Files mount, or a Docker volume. |
| Entra ID app registration (for live data) | SharePoint sync via Microsoft Graph | Application permission `Sites.Read.All` or `Files.Read.All`, **or** `Sites.Selected` with read access to the one site. Admin consent required. |
| SharePoint Excel workbook(s) | Live roster, routing rules and Book of Business | Layout in [§5](#5-live-data-roster-routing-book-of-business). |
| Outbound network | `*.openai.azure.com`, `login.microsoftonline.com`, `graph.microsoft.com` | Plus Azure Anthropic if used. |

For local development: Windows with Python 3.12, Node 22, and (optionally) Tesseract OCR.

---

## 3. Build and deploy

### 3a. Docker (production shape)

```powershell
# Backend API
docker build -t cmat-api:<version> .
docker run -d --name cmat-api -p 8000:8000 `
  --env-file parser_server/.env `
  -v cmat-data:/app/data `
  cmat-api:<version>

# Next.js web app (UI + agent routes + /api proxy)
docker build -f Dockerfile.web -t cmat-web:<version> .
docker run -d --name cmat-web -p 3000:3000 `
  -e CMAT_API_BASE_URL=http://host.docker.internal:8000 `
  -e CMAT_API_KEY=<same value as the backend> `
  cmat-web:<version>
```

- Values passed with `-e` override `--env-file`. `CMAT_DATA_DIR` is already set in the backend image; leave it commented out in `.env`.
- Both images run as the non-root user `cmat` and have a built-in `HEALTHCHECK` (backend: `/health` on `${PORT:-8000}`; web: `/` on `${PORT:-3000}`).
- The backend image contains only `parser_server/*.py`. Local `.env` files, caches, `source_files/`, tests and docs are excluded by [.dockerignore](../.dockerignore) and the Dockerfile's `COPY` lines.
- `CMAT_API_BASE_URL` (or the older `PYTHON_API_URL`) and `CMAT_API_KEY` are read by the web app **at runtime**. `NEXT_PUBLIC_*` values are compiled in **at build time** (`--build-arg NEXT_PUBLIC_INTAKE_MODE=...`); the defaults (LLM extraction, no build-time live-data gate) are the recommended production setup. Enable the production gate with the **backend** variable `CMAT_REQUIRE_LIVE_DATA=true` (the UI reads it from `/reference-data/status`).

### 3a-2. Nexus OS (Next.js frontend)

The frontend follows the Nexus OS reference layout (branch `develop_1201`): plain `.js`, `app/<agent>/page.js` and `app/api/<agent>/route.js` per agent, helpers in `lib/` and `components/`. It uses Next.js 15.5 + React 18 (the reference branch is on 14.2, which has unpatched security advisories; `package.json` also overrides `postcss` for the same reason). Deploy it with the platform's default `npm run build` / `npm start`.

1. Set server-side settings `CMAT_API_BASE_URL` (backend base URL, e.g. the App Service URL without a trailing path; `PYTHON_API_URL` is accepted as a fallback) and `CMAT_API_KEY`.
2. Set any `NEXT_PUBLIC_*` values before the build.
3. The route handlers run on the Node.js runtime (`export const runtime = "nodejs"`) and stream responses, which the live "thinking" (SSE) views need. Make sure the platform doesn't buffer `/api/*` responses. Agent routes send a keep-alive comment every 15 s while they work.
4. Agent turns (e.g. client-rubric scoring on a large proposal) can take minutes. The agent routes declare `maxDuration = 300`, and the Node.js `fetch` used by the proxy waits about 5 minutes for response headers; keep platform/ingress timeouts at least that long.

### 3b. Azure App Service (Linux, custom container)

1. Push the image to Azure Container Registry: `docker tag` → `docker push`.
2. Create or update the Web App to use that image. Keep **instance count = 1** (scale up, not out).
3. **App settings** (Configuration → Application settings): add every backend variable from [§4](#4-configuration-reference) you need. Secrets can be Key Vault references.
   - `CMAT_TRUST_FORWARDED_FOR=true` (App Service is a trusted proxy). Note that browser requests now arrive from the Next.js server. The proxy forwards the incoming `X-Forwarded-For`, but agent turns (`/api/<agent>`) call the backend from the web server itself, so AI calls made during agent turns all share the web server's rate-limit bucket. Raise `CMAT_AI_RATE_LIMIT_PER_MIN` to cover all concurrent users.
   - If the platform doesn't pick up the port, add `WEBSITES_PORT=8000`.
4. **Storage:** mount an Azure Files share at `/app/data` (Configuration → Path mappings). Without it, QA sessions and live data are lost on every restart. After the first deploy, upload a roster in Settings, restart the app, and confirm `/reference-data/status` still shows it as live.
5. **Health check:** set the path to `/health`.
6. CORS isn't needed: the browser calls the Next.js app, which calls the backend server-to-server. Only add `CMAT_CORS_ORIGINS` if someone points the browser directly at the API (the Settings drawer's direct-URL debug option).
7. Deploy the web app (Nexus OS, or `Dockerfile.web` on another Web App) with `CMAT_API_BASE_URL` set to this backend's URL.

### 3c. Local (development)

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r parser_server\requirements-dev.txt
npm.cmd install
Copy-Item parser_server\env.example parser_server\.env      # fill in Azure OpenAI values
Copy-Item .env.example .env.local                            # CMAT_API_BASE_URL / CMAT_API_KEY for the server routes
.\start-local.ps1                                            # backend :8000 + Next.js :3000
```

Open `http://127.0.0.1:3000` (agents at `/intake`, `/qa`, `/scoring`). `VITE_*` variables from the old Vite build are ignored; use the names in [.env.example](../.env.example).

The backend must be started from inside `parser_server/` (`python -m uvicorn parse_file:app`) because its modules import each other by file name.

To test the production shape locally without Docker: start the backend, then `npm.cmd run build` and `npm.cmd start` and open `http://127.0.0.1:3000`.

### 3d. CI

[.github/workflows/ci.yml](../.github/workflows/ci.yml) runs on pushes to `main`, `master`, `Intake-only-changes-*` and on every pull request:

- **frontend:** `npm ci` → `npm test` → `npm run build`
- **backend:** install `requirements-dev.txt` → `py_compile` the main modules → `pytest -q`

CI does not build or push the Docker image; that's a manual or release-pipeline step. Known gap: the `py_compile` list doesn't include `reference_data.py` or `storage.py`, but pytest imports and tests both.

---

## 4. Configuration reference

### Backend (`parser_server/.env` locally, App Settings in Azure)

Template: [parser_server/env.example](../parser_server/env.example). A variable left blank means "off" or "use the default".

**AI providers**

| Variable | Default | Purpose |
| --- | --- | --- |
| `AZURE_OPENAI_ENDPOINT` | — (required) | Azure OpenAI resource URL. |
| `AZURE_OPENAI_DEPLOYMENT` | — (required) | GPT deployment name. |
| `AZURE_OPENAI_API_KEY` | — (required) | Key. Secret. |
| `AZURE_OPENAI_API_VERSION` | — (required) | API version string. |
| `AZURE_OPENAI_REASONING_SUMMARY` | off | `auto` / `concise` / `detailed` streams the model's reasoning summary ("thinking") through the Responses API. If the deployment doesn't support it, the server logs a warning and falls back to normal streaming until restart. |
| `AZURE_OPENAI_REASONING_EFFORT` | `low` | `low` / `medium` / `high` when reasoning summaries are on. |
| `CMAT_LLM_PROVIDER` | `gpt` | Default provider (`gpt` or `anthropic`). |
| `AZURE_ANTHROPIC_ENDPOINT` / `_DEPLOYMENT` / `_API_KEY` | blank | Optional secondary provider (Claude), selectable in the Scoring agent. |
| `AZURE_ANTHROPIC_VERSION` | `2023-06-01` | Anthropic API version header. |

LLM calls time out after 90 s and aren't retried automatically.

**Scoring behaviour**

| Variable | Default | Purpose |
| --- | --- | --- |
| `USE_EVIDENCE_BASED_RUBRIC_SCORING` | `true` | Client-rubric scoring uses the candidate-based scorer (`score_with_rubric_llm`): the LLM proposes verbatim evidence and Python verifies it and computes the score. `false` switches to the simpler fallback scorer `_score_with_evidence_extraction`. |
| `USE_CHECKLIST_SCORING` | off | `1` / `true` / `yes` / `on`: default-dimension scoring (`/score-dimensions`) asks the LLM only yes/no + evidence per fixed signal and computes the number in Python. Each run is appended to `scoring_examples.json` (max 500). |

**Live reference data (SharePoint)** — details in [§5](#5-live-data-roster-routing-book-of-business)

| Variable | Default | Purpose |
| --- | --- | --- |
| `CMAT_SHAREPOINT_WORKBOOK_URL` | blank | One workbook containing roster, routing and BoB sheets. |
| `CMAT_SHAREPOINT_ROSTER_URL` / `_ROUTING_URL` / `_BOB_URL` | blank | Per-dataset workbook; overrides the shared workbook for that dataset. |
| `CMAT_SHAREPOINT_SYNC_MINUTES` | `15` | Minutes between background syncs (0 = startup and manual only; max 1440). |
| `CMAT_REQUIRE_LIVE_DATA` | `false` | Production gate: Intake won't recommend people until roster, routing and BoB are all live. |
| `MS_GRAPH_TENANT_ID` / `_CLIENT_ID` / `_CLIENT_SECRET` | blank | App (client-credentials) sign-in for Graph. Secret. |
| `MS_GRAPH_ACCESS_TOKEN` | blank | Static token alternative (testing only; tokens expire). |

**SharePoint links inside uploaded files**

| Variable | Default | Purpose |
| --- | --- | --- |
| `CMAT_ENABLE_GRAPH_LINK_FETCH` | `false` | Download `*.sharepoint.com` links found inside RFP files using the app's Graph identity. **Keep off** until per-user sign-in exists, because the app may read files the uploader can't. |
| `SHAREPOINT_ALLOWED_HOSTS` | blank | Extra hosts treated as SharePoint for link fetching (comma-separated). |

**Security, limits, hosting** — details in [§6](#6-security)

| Variable | Default | Purpose |
| --- | --- | --- |
| `CMAT_API_KEY` | blank (open) | Shared key required on every API route except `/health` (`Authorization: Bearer …` or `X-API-Key`). |
| `CMAT_MAX_UPLOAD_MB` | `50` | Max size of one file (also caps SharePoint workbook downloads). |
| `CMAT_MAX_BATCH_MB` | `120` | Max total request size. |
| `CMAT_AI_RATE_LIMIT_PER_MIN` | `120` | AI requests per client per minute; `0` disables. |
| `CMAT_TRUST_FORWARDED_FOR` | `false` | Use the proxy-appended `X-Forwarded-For` hop as the client IP. `true` only behind a trusted proxy such as App Service. |
| `CMAT_CORS_ORIGINS` | blank | Extra exact browser origins (comma-separated `https://host`). |
| `CMAT_ALLOW_PRIVATE_NETWORK` | `false` | Answer Private Network Access preflights. Keep `false`. |
| `CMAT_SERVE_DIST` | `false` | Legacy: serve a static `dist/` SPA from FastAPI. Not used with the Next.js frontend. |
| `CMAT_DATA_DIR` | `/app/data` in Docker; `parser_server/` locally | Where JSON data and caches are written. |
| `PORT` | `8000` | Listen port in Docker (App Service injects it). |
| `CMAT_LOG_LEVEL` | `INFO` | `DEBUG` adds proposal snippets to scoring logs; don't use it in production. |
| `CMAT_ENABLE_DEBUG_ENDPOINTS` | `false` | Enables `/debug-docx`. Keep `false`. |
| `TESSERACT_CMD` | auto-detect | Path to the Tesseract binary for OCR (already installed in Docker). |

**Optional storage integrations** (not required; the app works without them)

| Variable(s) | Purpose |
| --- | --- |
| `MONGODB_CONNECTION_STRING` (aliases `COSMOS_MONGO_CONNECTION_STRING`, `AZURE_COSMOS_MONGODB_CONNECTION_STRING`), `MONGODB_DATABASE`, `MONGODB_COLLECTION` (default `cmat_documents`), `MONGODB_TIMEOUT_MS` (3000) | Stores parsed documents in Cosmos DB for MongoDB. |
| `AZURE_SEARCH_ENDPOINT`, `AZURE_SEARCH_KEY`, `AZURE_SEARCH_INDEX_NAME`, `AZURE_SEARCH_TIMEOUT_SECONDS` (5) — aliases without the `AZURE_` prefix | Indexes document chunks in Azure AI Search. |

These do **not** replace the JSON files in [§7](#7-persistence-and-backups).

### Frontend (Next.js: `.env.local` locally, platform settings in production)

Template: [.env.example](../.env.example).

**Server-only (runtime, read by the `app/api/*` route handlers; never sent to the browser)**

| Variable | Default | Purpose |
| --- | --- | --- |
| `CMAT_API_BASE_URL` | `http://127.0.0.1:8000` | FastAPI backend base URL (same name as the Nexus OS reference branch). A trailing `/` is ignored. |
| `PYTHON_API_URL` | — | Older name for the backend URL; used only when `CMAT_API_BASE_URL` is unset. |
| `CMAT_API_KEY` | blank | Must equal the backend's `CMAT_API_KEY` when that is set. Sent upstream as `Authorization: Bearer …`. Secret. |

**Public, build-time (`NEXT_PUBLIC_*` is compiled into the browser bundle: never put a secret here)**

| Variable | Default | Purpose |
| --- | --- | --- |
| `NEXT_PUBLIC_INTAKE_MODE` | `llm-extraction` | **Leave unset or `llm-extraction` in production.** `demo-aarp` uses a hard-coded AARP demo parser; any other value means local rules only. |
| `NEXT_PUBLIC_CMAT_REQUIRE_LIVE_DATA` | `false` | Build-time version of the production gate (the backend flag is preferred). |
| `NEXT_PUBLIC_ENABLE_LLM_SUMMARY`, `NEXT_PUBLIC_SUMMARY_API_URL`, `NEXT_PUBLIC_SUMMARY_API_KEY` | off | Legacy external summary service for Intake. Not used in the standard deployment. |

The browser always calls the same-origin `/api/...` routes. A user can save a direct backend URL (ending in `/extract-profile`) in Workspace Settings for debugging; that bypasses the proxy, so it won't work when the backend requires `CMAT_API_KEY`.

---

## 5. Live data (roster, routing, Book of Business)

The roster, routing rules and Book of Business in the code are **development samples**. Production must use live data.

### How data gets in

| Dataset | Live source | Stored as (`CMAT_DATA_DIR`) | Sample fallback (dev only) |
| --- | --- | --- | --- |
| PC & QA roster, PTO | SharePoint sync **or** Settings → Live data sources → Upload .xlsx | `roster_override.json` | [src/intake/referenceData.js](../src/intake/referenceData.js) |
| Routing rules (market → capsule) | SharePoint sync or upload | `routing_rules.json` | `DEFAULT_MARKET_ROUTES` in [src/intake/routingData.js](../src/intake/routingData.js) |
| Book of Business (BoB) | SharePoint sync or upload | `bob_assignments.json` | [src/intake/bobData.js](../src/intake/bobData.js) |

Live data always replaces the sample. Uploads and syncs write the same files, and the most recent write wins. A sync skips a workbook whose SharePoint `eTag` hasn't changed. Open browsers check `/reference-data/status` every 30 s and reload changed data automatically.

### SharePoint setup

1. Register an Entra ID app and grant it Graph **application** permission `Sites.Read.All` or `Files.Read.All`, or `Sites.Selected` plus a read grant on the site. Get admin consent.
2. Set `MS_GRAPH_TENANT_ID`, `MS_GRAPH_CLIENT_ID` and `MS_GRAPH_CLIENT_SECRET` on the backend.
3. Copy the workbook's sharing link (Share → Copy link) into `CMAT_SHAREPOINT_WORKBOOK_URL`, or use the three per-dataset URLs.
4. Restart. The backend syncs at startup, then every `CMAT_SHAREPOINT_SYNC_MINUTES`. **Settings → Live data sources → Sync now** (or `POST /reference-data/sync`) forces a sync.

If a sync fails, the previous data is kept and the error is shown per dataset in `/reference-data/status` and in Settings.

### Workbook layout

The **sheet name** decides how each sheet is read (case and spaces are ignored). Headers can be anywhere in the first 10 rows.

| Sheet name contains | Read as |
| --- | --- |
| `routing`, `routes` or `rules` | Routing rules |
| `bob`, `book of business` or `projects` | Book of Business |
| anything else | Roster; a name containing `qa` makes it the **QA** roster |

In a shared workbook, routing and BoB are read **only** from sheets named as above.

**Roster sheet** (one row per person; only `Name` is required):

| Column (any of these headers) | Meaning |
| --- | --- |
| `Name` / `Consultant` / `PC Name` / `Proposal Consultant` | Person's name |
| `Level` / `PC Level` / `QA Level` / `Tier` | 1–5 (default 3 for PCs, 4 for QA) |
| `Capsule` | e.g. `Capsule II` (default `Capsule I`) |
| `Team Lead` / `Director` / `Manager` / `Lead` | Capsule lead |
| header containing `cap` (e.g. `Capacity Score`) | Workload score; **lower = less loaded** (scale 0–37) |
| `Active` / `Active Projects` / `Projects` | Number of active projects |
| header containing `avg` | Average complexity of current work |
| header containing `skill`, `market` or `tag` | Comma/semicolon list, e.g. `medicare, ca-large-strategic, washington` |
| header containing `pto`, `leave` or `out of office` | `2026-12-01 to 2026-12-05; 2027-01-02` (ISO dates, ranges with `to`, `..` or `-`) |
| `Lead History` / `Leads`, `Support History` / `Supports` | Past assignment counts |

If only a PC roster is provided, the QA roster is derived from it (level + 1, max 5).

**Routing sheet**: `Market`, `Capsule` (`I`–`V`, `1`–`5`, or `Auto`), plus optional `Team Lead`, `Preferred PCs`, `Handling` (`standard`, `huddle`, `BoB`), `Director Review` (yes/no), `Aliases` (other names for the market, e.g. `Las Vegas`), `Notes`. If `Team Lead` is blank, it's taken from the roster.

**Book of Business sheet**: `Client` / `Display Name`, `Proposal Name`, `Request Type`, `Opportunity Type`, `Business Line`, `Region`, `Lead PC`, `Support PCs`, `QA Reviewer`, plus optional `Complexity`, `In Scope`, `Secondary Support`, `Regional Support`, `PCT Lead`.

### Production gate

Set `CMAT_REQUIRE_LIVE_DATA=true`. Until roster, routing and BoB are **all** live, Intake still reads the file and scores complexity, but replies "Live data isn't connected yet" instead of naming people. Without the gate, recommendations made from sample data carry a "development sample data" note.

### Verify

```powershell
Invoke-RestMethod https://<host>/reference-data/status -Headers @{ Authorization = "Bearer <CMAT_API_KEY>" }
```

Check that `roster.live`, `routing.live` and `bob.live` are `true`, that the counts look right, and that each `sharepoint.datasets.<name>.ok` is `true` with no `error`. In the app, **Settings → Live data sources** shows the same information.

---

## 6. Security

| Control | How it works | Where |
| --- | --- | --- |
| API key | If `CMAT_API_KEY` is set, every route except `/health` and CORS preflights needs `Authorization: Bearer <key>` or `X-API-Key: <key>` (constant-time compare). The Next.js proxy adds it server-side (and so do agent turns run on the server); browser cookies and auth headers are not forwarded. | auth middleware in [parse_file.py](../parser_server/parse_file.py) (search `_configured_api_key`); [lib/backendProxy.js](../lib/backendProxy.js); `withServerAuth` in [llmClient.js](../src/intake/llmClient.js) |
| Proxy allowlist | `/api/<group>/<path>` forwards only paths listed for that group; path traversal and unknown paths return 404. | [lib/backendRoutes.js](../lib/backendRoutes.js) |
| Agent route limits | `/api/<agent>` accepts at most 200 messages (200,000 characters each) and 25 files; file roles must be short lowercase names; malformed payloads return 400. The backend's upload limits still apply. | [lib/agentRunRoute.js](../lib/agentRunRoute.js) |
| CORS | Not used by the normal (proxied) flow. Allowed for direct calls: `localhost`/`127.0.0.1` on 5173/5174, VS Code webviews, the original App Service host, and `CMAT_CORS_ORIGINS`. Credentials are not allowed. | `app.add_middleware(CORSMiddleware…)` in parse_file.py |
| Upload limits | Single file `CMAT_MAX_UPLOAD_MB`; request `CMAT_MAX_BATCH_MB` (HTTP 413). Uploads without a `Content-Length` get 411. | upload-limit middleware |
| Archive / zip-bomb limits | Nesting depth 3, 25 attachments, 25 MiB per extracted child, 200 MiB uncompressed per Office/ZIP file, compression ratio 100, 300 MiB expanded batch. | constants at the top of [attachment_resolver.py](../parser_server/attachment_resolver.py) |
| AI rate limit | `CMAT_AI_RATE_LIMIT_PER_MIN` per client IP on `AI_RATE_LIMITED_PREFIXES` (extract, chat, QA, compare, scoring). HTTP 429 with `Retry-After`. Counters are kept in memory per instance. | rate-limit middleware |
| Error hygiene | Streaming and AI errors return a generic message; details go to server logs only. SharePoint URLs are never sent to the browser. | |
| Debug routes | `/debug-docx` returns 404 unless `CMAT_ENABLE_DEBUG_ENDPOINTS=true`. | |

**Open item (must be decided before real users):** there is no user login. The shared key now stays on the Next.js server, but anyone who can reach the web app can use every agent: there is no per-user access control, no "see only the agents you're permitted to use", and no audit trail. Recommended: **Microsoft Entra ID SSO** (or the Nexus OS platform identity), checked in the `route.js` proxy handlers, with group-based agent access. Keep `CMAT_ENABLE_GRAPH_LINK_FETCH=false` until per-user (on-behalf-of) tokens exist. Also restrict backend ingress to the web app where possible, and run `npm audit` and the Sonatype scan on the KP VDI before release.

**Rubric approval control:** the scoring guide approval is currently an API operation, not a role-protected reviewer workflow. The guide stores approval state but not the reviewer's identity. Before production use, enforce approval through authenticated reviewer authorization and record an auditable reviewer identity; do not treat possession of the shared API key as reviewer authorization.

**Rubric scoring safeguards:** scoring evidence counts only when it cites an approved look-for and shares key terms with it; explicit look-fors use the verbatim rubric quote; network/access guidance applies only to criteria that mention it; each criterion's evidence is pinned to its own approved look-fors so re-approving one criterion does not change the others' scores. These are covered by backend unit and API tests (`parser_server/test_scoring_and_roster.py`). The term-overlap check is heuristic, so keep human review of results. After an upgrade that bumps `RUBRIC_GUIDE_VERSION`, previously approved guides must be approved again.

---

## 7. Persistence and backups

All files live in `CMAT_DATA_DIR`. None of them are in git or the image.

| File | Contents | Safe to delete? |
| --- | --- | --- |
| `qa_sessions.json` | Saved QA manuscript-review sessions | No: users lose saved QA work |
| `roster_override.json` | Live PC/QA roster & PTO | Resets to sample until the next sync or upload |
| `routing_rules.json` | Live market → capsule routing | Same as above |
| `bob_assignments.json` | Live Book of Business | Same as above |
| `scoring_examples.json` | Labelled scoring examples (`/scoring-examples/label`) | Yes, but labels are lost |
| `rubric_guides.json` | Rubric-derived look-fors and reviewer approval state | No: guides and approvals must be reviewed again if deleted |
| `rubric_result_cache.json`, `evidence_extraction_cache.json` | Scoring caches (200 entries each) | **Yes**: rebuilt on demand |

- Back up the `/app/data` share (for example with Azure Files snapshots). Live data can be re-synced from SharePoint; `qa_sessions.json` and approved rubric guides can't.
- Chat conversations are **not** stored anywhere; they're lost on page reload. Some settings are kept in the browser's localStorage ([HOW-IT-WORKS.md §6](HOW-IT-WORKS.md#6-browser-storage)).
- Run **one replica**. Moving these files to Cosmos DB, Postgres or Blob storage is a prerequisite for scaling out.

---

## 8. Health and monitoring

- **`GET /health`** (no auth) returns `status: "ok"` plus configuration flags: `defaultProvider`, `gptConfigured`, `azureAnthropicConfigured`, `ocrConfigured`, `tesseractCmd`, `sharepointGraphConfigured`, `authRequired`, `maxUploadMb`, storage flags. It shows the app is **up and configured**; it does **not** call Azure OpenAI or Graph.
- **`GET /reference-data/status`** shows whether live data is loaded and the last SharePoint sync result per dataset.
- **In the UI** the top-right pill shows `Checking system…`, `AI & Parser Ready`, `Parser Ready · Local Rules` (backend up, AI not configured) or `Local Rules Mode` (backend unreachable). The browser re-checks every 30 s.
- **Logs** go to stdout (App Service Log stream / `docker logs`). Useful things to search for: `[sharepoint-sync]` (live-data sync), `[v20-candidate-scoring]` / `[v20-cache-hit]` (rubric scoring), `[qa-sessions]`, `Azure OpenAI HTTP` (AI call failures), and `Reasoning summaries unavailable` (thinking stream fell back).

---

## 9. API endpoint reference

All endpoints are defined in [parser_server/parse_file.py](../parser_server/parse_file.py). With `CMAT_API_KEY` set, all of them except `/health` need the key. ⚡ = AI rate-limited.

Agent turns call these endpoints from the Next.js server (inside `POST /api/intake|qa|scoring`). Calls the browser makes itself go through the Next.js proxy as `/api/<group><path>`, e.g. `/api/shared/health`, `/api/qa/qa-sessions/<file>`, `/api/intake/reference-data/status`. The groups are: **intake** (extract-profile, roster, routing, bob and reference-data routes), **qa** (QA chat, compare, extract-qa-items, Word comments, qa-sessions), **scoring** (scoring, rubric-guide and scoring-examples routes), **shared** (health, extract, chat, chat-stream, generate-title). The exact list is `BACKEND_ROUTE_GROUPS` in [lib/backendRoutes.js](../lib/backendRoutes.js).

| Area | Method & path | Purpose |
| --- | --- | --- |
| Health | `GET /health` | Liveness + configuration flags (open) |
| Intake | `POST /extract` | Parse files to text (no AI) |
| | `POST /extract-profile` ⚡ | Parse files + LLM extraction of the intake profile (multipart: `files`, `provider`, `password`) |
| | `POST /chat`, `POST /chat-stream` ⚡ | Intake follow-up Q&A (stream = Server-Sent Events) |
| | `POST /generate-title` ⚡ | Short session title |
| QA | `POST /qa-chat`, `POST /qa-chat-stream` ⚡ | QA follow-up Q&A |
| | `POST /compare` ⚡ | Pre-QA comparison of two documents |
| | `POST /extract-qa-items` ⚡ | Split a questionnaire into question/answer items |
| | `GET /qa-sessions`, `POST /qa-sessions`, `DELETE /qa-sessions/{filename}` | Saved manuscript sessions |
| | `POST /add-word-comments` | Return the DOCX with answers replaced (bold + yellow) and Word comments; headers `X-Replaced-Count`, `X-Added-Comments` |
| Scoring | `POST /score-chat`, `POST /score-chat-stream` ⚡ | Scoring follow-up Q&A |
| | `POST /score-dimensions` ⚡ | AI scoring of the 5 default dimensions (checklist mode when `USE_CHECKLIST_SCORING` is on) |
| | `POST /rubric-guide` | Prepare or retrieve a review guide for the exact rubric |
| | `POST /rubric-guide/approve` | Save reviewer-selected/edited suggestions as approved look-fors |
| | `POST /score-with-rubric` ⚡ | Client-rubric scoring; requires an approved guide for the exact rubric (409 if missing or stale, 422 if the rubric can't be read) |
| | `GET /scoring-examples`, `POST /scoring-examples/label` | Labelled examples for calibration |
| Live data | `GET /roster`, `POST /roster`, `DELETE /roster`, `POST /roster/upload-xlsx` | Roster override |
| | `GET /routing`, `POST /routing`, `DELETE /routing`, `POST /routing/upload-xlsx` | Routing rules |
| | `GET /bob`, `POST /bob/match`, `POST /bob/upload-xlsx`, `DELETE /bob` | Book of Business + matching |
| | `GET /reference-data/status`, `POST /reference-data/sync` | Live-data status; force a SharePoint sync (400 if not configured) |
| Debug | `POST /debug-docx` | 404 unless `CMAT_ENABLE_DEBUG_ENDPOINTS=true`; never exposed through the proxy |
| SPA (legacy) | `GET /`, `/assets/*`, other paths | Static `dist/` frontend (only when `CMAT_SERVE_DIST=true`; unused with Next.js) |

**Streaming format:** `*-stream` endpoints send `text/event-stream` lines of `data: {...}` JSON. Events are `{"thinking": "…"}` (reasoning-summary text), `{"token": "…"}` (answer text), `{"error": "…"}` (generic public message) and finally `{"done": true}`. The response has `X-Accel-Buffering: no`, which the Next.js proxy passes through, so proxies don't buffer it. If a proxy in front of the app buffers anyway, answers will appear all at once instead of streaming.

---

## 10. Release checklist

- [ ] `npm.cmd test`, `npm.cmd run build` and the backend `pytest` all pass (CI is green).
- [ ] Both images (`Dockerfile`, `Dockerfile.web`) build, or the Nexus OS build succeeds, and are tagged with a version (not only `latest`).
- [ ] Web app has `CMAT_API_BASE_URL` pointing at the backend and `CMAT_API_KEY` matching it; `/api/shared/health` on the web host returns `status: "ok"`.
- [ ] Azure OpenAI settings are present; `/health` shows `gptConfigured: true`.
- [ ] `/app/data` is on persistent storage and backed up; **instance count = 1**.
- [ ] Live data: SharePoint variables set, `/reference-data/status` shows all three datasets live, and `CMAT_REQUIRE_LIVE_DATA=true`.
- [ ] Security: `CMAT_API_KEY` or SSO in place; `CMAT_TRUST_FORWARDED_FOR=true` on App Service; `CMAT_ENABLE_DEBUG_ENDPOINTS=false`; `CMAT_ENABLE_GRAPH_LINK_FETCH=false`; `CMAT_LOG_LEVEL=INFO`.
- [ ] No `NEXT_PUBLIC_INTAKE_MODE=demo-aarp` in the build.
- [ ] `npm audit` and the Sonatype scan reviewed.
- [ ] Smoke test: open the app → Intake: upload an RFP and get a recommendation from live data → QA: upload a draft and open the manuscript → Scoring: score a draft with a rubric → check that streaming and "thinking" appear.

---

## 11. Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Pill says **Local Rules Mode** | Web app can't reach the backend | Open `/api/shared/health` on the web host: a 502 mentioning `CMAT_API_BASE_URL` means the web app's backend URL is wrong or the backend is down. Also check Workspace Settings → Backend API URL (a saved direct URL overrides the proxy for the browser's own calls; click **Use Default Proxy**). |
| Pill says **Parser Ready · Local Rules** | Azure OpenAI not configured | Set the four `AZURE_OPENAI_*` variables; restart. |
| Every request returns 401 | Web app's `CMAT_API_KEY` missing or different from the backend's | Set the same `CMAT_API_KEY` on both services and restart the web app. |
| 413 / 411 on upload | File or batch over the limit, or no `Content-Length` | Raise `CMAT_MAX_UPLOAD_MB` / `CMAT_MAX_BATCH_MB`, or split the upload. |
| 429 "Too many AI requests" | Rate limit, or every user shares the web server's IP | Set `CMAT_TRUST_FORWARDED_FOR=true` when the web app's ingress appends the client IP; otherwise raise or disable the limit. |
| CORS error in the browser console | A direct backend URL is saved in Workspace Settings | Click **Use Default Proxy**, or add the exact origin to `CMAT_CORS_ORIGINS`. |
| 404 from `/api/<group>/…` | Backend endpoint not in the proxy allowlist | Add the path to `BACKEND_ROUTE_GROUPS` in `lib/backendRoutes.js`. |
| "Live data isn't connected yet" | Gate on and a dataset isn't live | Check `/reference-data/status`; fix the sync error or upload the workbook in Settings. |
| Sync error "HTTP 403" / "404" | Graph app lacks permission, or the link isn't shared with it | Grant `Sites.Read.All` / `Files.Read.All` / `Sites.Selected` and admin consent; re-copy the sharing link. |
| Sync error "points to a folder" / "not a SharePoint URL" | Wrong link type | Use the link to the `.xlsx` file itself. |
| Wrong capsule for a market | Routing sheet, a Rules-panel override, or a market alias | Check the routing sheet row and `Aliases`; check the in-app Rules panel (overrides beat the workbook); see [HOW-IT-WORKS.md §3](HOW-IT-WORKS.md#3-intake--assignment-agent). |
| Scores don't change after a scoring fix | Cached results | Bump both scoring cache versions ([AGENTS.md §5](../AGENTS.md#rfp-scoring)), or delete the `*_cache.json` files. |
| No "thinking" text while answering | Reasoning summaries off or unsupported, or a proxy buffers SSE | Set `AZURE_OPENAI_REASONING_SUMMARY=auto` with a reasoning deployment; check logs for the fallback warning; disable proxy buffering. Summaries are not produced for every reply. |
| Scanned PDF returns no text | OCR missing | Docker includes Tesseract; locally install it or set `TESSERACT_CMD`. |
| Password-protected Office file fails | Wrong or missing password | The app asks for the password; legacy `.xls` needs the parser backend. |

---

## 12. Rollback

1. Redeploy the previous image tags (App Service: Deployment Center → image tag, or swap a staging slot back). Roll back the web app and the backend together when a release changed the proxy allowlist or API shape.
2. Data files are plain JSON with no schema migrations, so an older image reads them as-is. If a bad SharePoint sync loaded wrong data, fix the workbook and click **Sync now**, or restore `/app/data` from a snapshot.
3. If a scoring change produced bad cached results, delete `rubric_result_cache.json` and `evidence_extraction_cache.json`.
