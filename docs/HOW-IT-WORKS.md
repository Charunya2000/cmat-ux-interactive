# CMAT Studio — How It Works

How each part of CMAT Studio makes its decisions: the pipelines, formulas, weights and thresholds. To find which file to edit for a given change, use the "Where to change what" tables in [AGENTS.md §5](../AGENTS.md#5-where-to-change-what). For hosting and configuration, see [DEPLOYMENT.md](DEPLOYMENT.md).

> Names in `code font` are functions or constants. Search for them; line numbers drift.

**Contents**

1. [Design principles](#1-design-principles)
2. [The shared shell (all agents)](#2-the-shared-shell-all-agents)
3. [Intake & Assignment agent](#3-intake--assignment-agent)
4. [QA Style Review agent](#4-qa-style-review-agent)
5. [RFP Scoring agent](#5-rfp-scoring-agent)
6. [Browser storage](#6-browser-storage)
7. [Tests map](#7-tests-map)

---

## 1. Design principles

1. **AI reads and writes; code decides.** GPT extracts facts from documents and writes explanations and rewrites. Deterministic code makes the decisions, so the same input always gives the same answer and every number can be explained. The one exception is default-dimension scoring ([§5](#5-rfp-scoring-agent)).
2. **Always show the reason.** Every recommendation or score comes with the factors behind it (fit breakdown, complexity basis, evidence quotes).
3. **Ask before guessing.** Missing market or scope triggers a classification question; a Book of Business match asks whether to use the preassignment.
4. **Degrade gracefully.** If the AI is unavailable, each agent falls back to its rule-based result and says so.
5. **Agents are isolated.** Each agent has its own chats, files and logic folder.

---

## 2. The shared shell (all agents)

### Pages, URLs and the server routes

The frontend is a Next.js App Router app (plain `.js`). [app/layout.js](../app/layout.js) renders `StudioShell` (the whole workspace, loaded client-side only) once, and each agent has its own `page.js`: `/` (homepage), `/intake`, `/qa`, `/scoring` (map in [lib/agentRoutes.js](../lib/agentRoutes.js)). The pages render nothing; AgentDesk reads the URL to choose the agent and updates the URL when the user switches agents, so chats and files survive page changes, browser back/forward works, and agent links can be shared.

The browser never calls FastAPI directly. There are two kinds of server route:

- **Agent routes** `app/api/intake|qa|scoring/route.js` (one per agent, the same shape as the Nexus OS reference branch). Each chat turn is a multipart `POST` with a `payload` JSON field (`messages`, `modelProvider`, `sessionId`, `ruleConfig`, `filePassword`, file roles) and the session's `files`. [lib/agentRunRoute.js](../lib/agentRunRoute.js) validates and caps the request (200 messages, 25 files, safe file roles), runs the agent on the server through [src/agentRunners.js](../src/agentRunners.js), and streams server-sent events: `{"token"}`, `{"thinking"}`, `{"progress"}`, then `{"done": true, "reply"}` or `{"error", "status"}`, then `[DONE]` (with a keep-alive comment every 15 s). On the server, [llmClient.js](../src/intake/llmClient.js) calls FastAPI directly at `CMAT_API_BASE_URL` (or the older `PYTHON_API_URL`) with `CMAT_API_KEY`. The browser side is [lib/callAgentApi.js](../lib/callAgentApi.js).
- **Proxy routes** `app/api/<group>/[...path]/route.js` for calls the browser still makes itself (health, live-data status and uploads, the QA manuscript reader, exports, session titles). `resolveApiEndpoint` turns a backend path such as `/qa-sessions` into `/api/qa/qa-sessions`; the proxy forwards it to the same backend URL, adds `CMAT_API_KEY` and streams the response back. Only paths listed in `BACKEND_ROUTE_GROUPS` ([lib/backendRoutes.js](../lib/backendRoutes.js)) are forwarded.

The backend URL saved in Workspace Settings (debug only) changes the browser's own calls, not agent turns.
### Registry

[src/agents.js](../src/agents.js) lists the agents (`AGENTS = [intakeAgent, qaAgent, scoringAgent]`) and derives `AGENT_CONFIG` (by key) and `AGENT_KEYS` (display order). `runAgentTask(key, history, files, options)` posts the turn to that agent's `/api/<agent>` route; the matching runner in `RUNNERS` ([src/agentRunners.js](../src/agentRunners.js)) lazy-loads its `run*Task.js` on the server.

Each agent definition (`src/<agent>/<agent>Agent.js`) is a plain object:

| Field | Used for |
| --- | --- |
| `key`, `step`, `name`, `shortName`, `subtitle`, `desc` | Identity and labels (homepage, sidebar, header) |
| `Icon`, `color`, `accentDark`, `accentSoft`, `accentBorder`, `gradient` | Agent colour theme |
| `uploadTitle`, `uploadHint`, `placeholder` | Upload area and composer text |
| `greeting { badge, headline, body, headlineWithFile, bodyWithFile, capabilities[] }` | Empty-chat welcome and capability cards |
| `suggestions[] { Icon, text, command }` | Suggestion chips; `command` also becomes a `/slash` command |
| `defaultFileRole`, `roleBadge` | File roles in the session packet (e.g. RFP Packet / Attachment, Response / Rubric) |
| `smartTitle`, `followUpPrompts`, `renderResultCard` | Session titles, follow-up chips, rich result card |

### Adding an agent

1. Create `src/<name>/<name>Agent.js` with the fields above, plus its task runner (`run<Name>Task.js`).
2. Add it to `AGENTS` in [src/agents.js](../src/agents.js), and add its runner to `RUNNERS` in [src/agentRunners.js](../src/agentRunners.js).
3. Add its key to the initial `sessions` state (`{ intake: [], qa: [], score: [] }`) in [src/AgentDesk.js](../src/AgentDesk.js).
4. The homepage card, sidebar entry and slash commands then appear automatically. Anything agent-specific in the shell (the Rules button, rubric prompt, Pre-QA dialog, manuscript view, scoring model switch) is an `agentKey === "…"` check in AgentDesk; add your own the same way if needed.
5. If the agent needs new backend calls, add them to [parse_file.py](../parser_server/parse_file.py) and [llmClient.js](../src/intake/llmClient.js), add the paths the browser calls directly to `BACKEND_ROUTE_GROUPS` in [lib/backendRoutes.js](../lib/backendRoutes.js), and add AI routes to `AI_RATE_LIMITED_PREFIXES`. A new agent with its own URL also needs an `app/<route>/page.js`, an entry in `AGENT_ROUTES`, an `app/api/<route>/route.js` (`export const POST = createAgentRunHandler("<key>")`) and (for its own proxy group) an `app/api/<group>/[...path]/route.js`.

### A chat turn, step by step

1. The user types or clicks a capability card, suggestion or `/command`. Slash commands come from each agent's `suggestions[].command`, plus `/upload` and `/new` for every agent, `/rules` for Intake, and `/manuscript` for QA once files exist.
2. AgentDesk calls `runAgentTask` with the chat history, the session's files and options (`onToken`, `onThinking`, `onProgress`, password, Intake rule config, scoring provider). It posts them to `/api/<agent>`, and the steps below run on the Next.js server.
3. The agent's runner parses the files and runs its deterministic engine. For a fixed action (recommend, score, review) it returns formatted markdown. For a free-form question it calls the backend's streaming chat endpoint with the engine's results as context.
4. **Streaming:** the server relays `{"token"}`, `{"thinking"}` and `{"progress"}` events to the browser. Tokens are appended to the reply as they arrive. `{"thinking"}` events (GPT reasoning summaries, when enabled) feed [reasoningStream.js](../src/components/reasoningStream.js), which coalesces updates every 80 ms and keeps at most 8,000 characters. The text shows live while the model works and is kept afterwards as a collapsible "Thought process". Replies that weren't streamed are revealed with a short typing animation.
5. The reply is rendered with the agent's `renderResultCard` (if it recognises the content), action buttons (Copy / Regenerate / Download) and follow-up chips.

### Sessions and files

- `sessions = { intake: [], qa: [], score: [] }` lives in React state only. Chats are lost when the page reloads.
- Each session has its own file packet. Files get a role (`packet`/`companion`, `response`/`rubric`, …) that the user can toggle on the file badge.
- Password-protected Office files trigger a password prompt; the password is kept only for that run.

### Health, AI status and live data

- On load and every 30 s the shell calls `/health` (4 s timeout). The status pill shows `AI & Parser Ready`, `Parser Ready · Local Rules`, `Local Rules Mode` or `Checking system…`.
- When the backend is online the shell also calls `refreshLiveReferenceData` on load and `pollLiveReferenceData` every 30 s. These only re-download the roster or routing when `/reference-data/status` reports a change.
- **Workspace Settings** (`WorkspaceSettingsModal` in [DeskModals.js](../src/components/DeskModals.js)) shows the connection and endpoint, and has **Live data sources** with per-dataset status, **Sync now** and Excel upload.

---

## 3. Intake & Assignment agent

Files: [runIntakeTask.js](../src/intake/runIntakeTask.js) (orchestration and wording), [rulesEngine.js](../src/intake/rulesEngine.js) (decisions), [ruleConfig.js](../src/intake/ruleConfig.js) (tunable numbers), [routingData.js](../src/intake/routingData.js), [referenceData.js](../src/intake/referenceData.js), [liveData.js](../src/intake/liveData.js), [bobData.js](../src/intake/bobData.js).

### Pipeline (`runIntake`)

```text
files ─► parse (Next.js server for xlsx/csv/text; backend for PDF/Word/.xls/ZIP/MSG)
      ─► buildProfile: LLM extraction (/extract-profile) ─► fallback: local rules (extractWithLocalRules)
      ─► apply user overrides from chat ("market is California", "complexity 4 because …")
      ─► scoreComplexity ─► resolveBobAssignment ─► detectRisks
      ─► recommendPC (lead + support + 3 alternates) ─► recommendQA
      ─► pick reply: classification question / live-data gate / BoB choice / recommendation / complexity / risks / AI chat answer
```

### 1. Profile extraction

- **LLM path** (default, `NEXT_PUBLIC_INTAKE_MODE` unset or `llm-extraction`): the backend's `extract_intake_profile_with_azure` returns client, request type, markets, business line, opportunity type, dates, question volume, compliance topics, products and `networkAdequacyScope`. `enrich_intake_profile` fills gaps, and `validate_intake_extraction_contract` enforces field types. Missing values are `"Not detected"`.
- **Fallback** (`extractWithLocalRules`): keyword and regex rules. It guesses the client from the first file name, so Book of Business matching is weaker without the AI.
- `normalizeProfile` maps synonyms to canonical values (markets via the routing aliases, business line, request type, opportunity type) and estimates the number of response items.
- **Network-adequacy guardrail:** network adequacy counts as the primary work type only when the text says it is the request itself (`networkPrimary` / `networkAdequacyScope: "primary-assignment"`). Passing mentions in renewal questionnaires are `mentioned-only` and don't block normal assignment.

### 2. Complexity (`scoreComplexity`)

Four factor scores (1–5) are combined with weights from the Rules panel (defaults below; weights are normalized to sum to 1). **Level = round(weighted sum), clamped to 1–5.**

| Factor | Weight | Score rules (first match wins) |
| --- | --- | --- |
| **Content** | 0.4 | Rates/benefits only → 1 · extensive SME / multi-part / essay / medical-data charts / new language / custom analysis → 5 · SME engagement / performance guarantees / underwriting / rate development → 4 · ≥ 3 compliance hits or > 50 items → 3 · 0 items → 1 · otherwise 2 |
| **Volume** (response items) | 0.3 | ≤ 25 → 1 · ≤ 50 → 2 · ≤ 100 → 3 · ≤ 200 → 4 · > 200 → 5 (thresholds editable) |
| **Opportunity** | 0.2 | At-risk / public sector / National Accounts new / new business / prospect → 5 · expansion / multi-state → 3 · renewal → 1 · otherwise 3 |
| **Additional** | 0.1 | ≥ 6 markets, or binder / hardcopy / accelerated / urgent / expedited / compressed schedule / unique complex / strategic → 5 · otherwise 1 |

A user can override the level in chat ("set complexity to 4 because …"). Overrides are logged for the `show override analytics` report: in the Next.js server's memory (last 200, shared by all users, cleared on restart), since agent turns run on the server.

### 3. Routing: which capsule (`sourceAssignmentRoute`)

The routing table is the **live** routing workbook when loaded, otherwise the sample `DEFAULT_MARKET_ROUTES`. Market names are matched exactly or through aliases (`BUILTIN_MARKET_ALIASES` plus the sheet's `Aliases` column). The first rule that applies wins:

1. **Rules-panel overrides** (`marketCapsuleOverrides`; `auto` = no override). If the overrides send markets to different capsules → cross-capsule huddle.
2. **BoB-reference routes** (`Handling = BoB`): refer to the Book of Business.
3. **Huddle routes** (`Handling = huddle`).
4. **Standard routes**: each detected market's capsule. If the markets map to **more than one capsule**, the result is "Cross-capsule huddle recommended" (validate in huddle) instead of one capsule.

### 4. Special handling and risks (`specialHandling`, `detectRisks`)

**Blocking notes** (shown under "Blocking / special handling notes"):
- a medium/high BoB match
- network adequacy as the primary work
- National Accounts renewals (preassigned through BoB/CWMT)
- BoB or huddle routes
- complexity ≥ `seniorReviewMinLevel` (4) in a `Director Review` market → Consult Director

**Risks:**

| Severity | Risks |
| --- | --- |
| High | Missing deadline; unparsed files; any special handling |
| Medium | Multi-market; compliance-heavy (≥ `complianceHitsMedium` 8 hits or ≥ 3 topics); rate/fee/underwriting content; complexity ≥ 4 (senior review) |

### 5. Choosing the lead and support PC (`recommendPC`)

**Narrow the pool** (each step is skipped, with a warning, if it would leave nobody):
1. Level-aligned PCs (`requiredPcLevels`): complexity ≤ 2 → levels 2–3; ≤ 4 → 3–4; 5 → 4–5.
2. The routed capsule's PCs.
3. The route's `Preferred PCs`, if any.
4. PCs whose skills include a detected market tag.

**Score each candidate** (`scoreCandidate`):

| Factor | Points | Rule |
| --- | --- | --- |
| Level fit | 25 | Level is in the eligible range, else 0 |
| Skills | 25 | 6 per matched skill tag (max 25); 12 if the request has no tags |
| Capacity | 20 | `round((1 − capacityScore / 37) × 20)`; 8 if unknown. Lower capacity score = less loaded |
| PTO | 15 | 15 if no PTO overlaps the assignment window, else 0 |
| Workload | 5 | `5 − active projects` (min 0); 2 if unknown |
| History | 10 | `min(10, past lead-or-support count / 2)` for that role |

- **Fit % = points ÷ 100** (or ÷ 85 when there's no assignment window, because PTO is then not scored).
- PCs listed on a matched BoB record get **+6** (`applyBobAffinity`).
- **Assignment window** = intake date → due date; if there's no due date, intake + 21 days.
- **Lead** = highest score among candidates with at least one matched skill (or the top score when the request has no tags).
- **Support** is needed when complexity ≥ 3, **or** the request is multi-market, **or** it has > 50 response items (all editable in the Rules panel). Support is the best-scoring other PC.
- **Alternates** = the next 3 by score. Ties keep roster order.

### 6. Book of Business (BoB) preassignment

- `resolveBobAssignment` ([liveData.js](../src/intake/liveData.js)) calls `POST /bob/match` when the live BoB is loaded. Otherwise it uses the sample `findBobAssignment`, but only when live data isn't required. Results are cached (50 entries); requests where the client is "Not detected" skip the lookup.
- Matching (`match_bob` in [reference_data.py](../parser_server/reference_data.py), mirrored in `findBobAssignment`) scores client name similarity plus request type, opportunity, business line and region. **< 45 = no match · ≥ 55 = medium · ≥ 70 = high** (anything else is low).
- With a medium/high match and no decision yet, the agent asks: **Use BOB preassignment / Run normal matching / Compare both** (`formatBobChoicePrompt`). If the user chooses BoB, the BoB lead (and support) are used if they can be found on the roster; otherwise the agent flags "needs manual confirmation".

### 7. QA reviewer (`recommendQA`)

QA reviewers are scored the same way as PCs (`scoreQaCandidate`). Eligible levels are one above the PC levels (max 5). BoB QA reviewers get the same affinity bonus.

### 8. Live data and the production gate

- `liveDataGate`: when live data is required (`CMAT_REQUIRE_LIVE_DATA` / `NEXT_PUBLIC_CMAT_REQUIRE_LIVE_DATA`) and the roster, routing or BoB is still the sample, recommendations are replaced by `formatLiveDataBlocked` ("Live data isn't connected yet"). Complexity, risks and summaries still work.
- Without the gate, people-recommendations built on sample data get a `sampleDataNote`.
- The roster counts as live only when the server reports it live **and** the app has loaded it (the Next.js server re-checks `/reference-data/status` before each Intake turn).

### 9. The reply

`formatRecommendation` builds: a context line (which capsule's team and why), the recommended PC, capsule, short "why", fit vs runner-up, inputs, support, exclusions, dates, BoB reference, blocking notes, the plain-language rationale (`plainPcRationale`), "What factors went into this" (`recommendationFactorsText`), alternates and follow-up prompts. The Intake result card (`IntakeResultCard.js`) reads the same text to draw the fit ring, detected inputs and the Approve button.

### Rules panel (`/rules`)

[IntakeRuleManager.js](../src/intake/IntakeRuleManager.js) edits `DEFAULT_INTAKE_RULE_CONFIG` values per browser (`cmat_intake_rule_config_v1`; sent with every Intake turn as `ruleConfig`): complexity weights and volume thresholds, support triggers, risk thresholds, and per-market capsule overrides. `normalizeIntakeRuleConfig` validates the values.

---

## 4. QA Style Review agent

Files: [runQaTask.js](../src/qa/runQaTask.js), [qaEngine.js](../src/qa/qaEngine.js) (deterministic checks), [qaReaderUtils.js](../src/qa/qaReaderUtils.js) (per-question AI prompts), [QaReaderPane.js](../src/qa/QaReaderPane.js) (manuscript reader), [word_exporter.py](../parser_server/word_exporter.py).

### Pipeline

1. Parse the draft (on the Next.js server first; the backend for PDF/Word or anything the server-side reader can't read).
2. `runQaReview` runs the rule checks below and computes a readiness score.
3. Fixed actions (full review, style guide, brand, compliance) return a formatted review filtered by `filterQaIssues`. Free-form questions go to `/qa-chat-stream` with the review as context. If the AI fails, the deterministic review is returned with a notice.

### Rule checks (`runQaReview`)

| Severity | Category | Check |
| --- | --- | --- |
| High | Readiness | Unresolved SharePoint/external links; placeholders (`TBD`, `TODO`, `INSERT`, `XXX`, `[insert …]` …) |
| High | Confidentiality | Internal notes ("internal use only", "do not send" …) |
| High | Parsing | Files that couldn't be parsed |
| Medium | Formatting | Encoding artifacts / long blanks |
| Low | Formatting | Double spaces after punctuation; mixed straight/smart apostrophes |
| Medium | Style guide terminology | `STYLE_GUIDE_TERMS` (today: `KP` usage, "customer service", "and/or") |
| Low | Voice and tone | Passive voice |
| Medium | Citations | Facts/statistics that may need a source |
| Medium | Compliance/legal | Absolute or compliance-sensitive wording |
| Low / Medium | Completeness | Non-answer language; responses too brief for the question count |
| Low | Consistency | Several different years mentioned |
| Low | Brand terminology | Possibly incomplete "Kaiser Permanente" references |
| Low | Initial QA | "No major issues" when nothing else fires |

There's no rule-based grammar check; grammar is covered only by the per-question AI review prompts.

**Readiness score** = `100 − min(36, 15 × high) − min(36, 6 × medium) − min(12, 2 × max(0, low − 1))`.

**Review modes** (`filterQaIssues`): *style* = Style guide terminology, Brand, Voice and tone, Formatting, Citations · *brand* = the same minus Citations · *compliance* = Compliance/legal + Confidentiality · *full* = everything.

### Manuscript reader

- The reader splits the document into question/answer items (`extractQaItems`, with backend `/extract-qa-items` for hard layouts).
- Each item gets an AI review and an optional rewrite (`buildQaItemReviewRequest`, rewrite prompts in [qaReaderUtils.js](../src/qa/qaReaderUtils.js)). The review has six sections: QA Summary, Style Findings (terminology, voice/tone, punctuation), **Grammar** (spelling and grammar errors with the corrected wording), Completeness, Suggested revision, Final action. Reviews saved before this change may still show the older "Compliance & Risk" section until re-run.
- Sessions are saved on the backend (`/qa-sessions`, `qa_sessions.json`).
- **Pre-QA comparison** (`/compare`, `compareQaReviews`) compares, per question, the Pre-QA review/response with the current one.
- **Exports:** Excel runs in the browser (`exportToExcel` → `buildXlsx`; columns Question #, Question, Final Answer, User Comment). Word goes through `/add-word-comments`, which needs the original `.docx`; it replaces answers in bold and yellow highlight and adds Word comments.

---

## 5. RFP Scoring agent

Files: [runScoringTask.js](../src/scoring/runScoringTask.js), [scoringEngine.js](../src/scoring/scoringEngine.js), [ScoringPanels.js](../src/scoring/ScoringPanels.js), scoring functions in [parse_file.py](../parser_server/parse_file.py).

### Pipeline

1. Parse the files and decide which one is the client **rubric** (`detectRubricDocument`: rubric wording plus at least 2 "criterion … points" lines, or the file's role badge).
2. If the upload looks like the client's **solicitation** rather than a KP response, scoring actions are refused with a warning (`detectDocumentType`).
3. Extract question/answer items with the rule-based parser (`extractQuestionItemsForScoring`). By design, the AI is never used to find questions; the leftover `questionExtractionMode` option has no effect.
4. `runScoringReview` always computes the rule-based default scores as a baseline.
5. Then one of two modes:
   - **Client rubric uploaded** → rubric mode (below). If no rubric is uploaded, the agent asks once whether to upload one or use the default dimensions.
   - **No rubric** → default-dimension mode (below).
6. Free-form questions go to `/score-chat-stream` with a compact scoring summary as context.

### Rubric mode (client's own criteria)

- Before scoring, the backend prepares a guide from the exact rubric text (`POST /rubric-guide`). An explicit look-for is kept only if its source quote appears in the rubric. Its text must itself be rubric wording: either a verbatim fragment such as "stop loss", or else the whole quote (the AI's paraphrase is discarded). Duplicates within a criterion are dropped, so a rubric sentence listing several items becomes one look-for per item, never the same sentence repeated. AI-proposed look-fors are suggestions, not requirements.
- A reviewer can select or edit suggestions in the guide card. Scoring is blocked until the guide is approved (`POST /rubric-guide/approve`); the backend requires the approval to match the exact rubric and current guide hash (otherwise `409`).
- The card ([RubricGuideCard.js](../src/scoring/RubricGuideCard.js), pure helpers in [rubricGuide.js](../src/scoring/rubricGuide.js)) shows a live status per criterion: **From rubric**, **Approved**, **Provisional** or **Assessed after submission** (interviews, oral/finalist presentations, site visits, demonstrations; these carry no proposal score). Wording can be edited; empty wording blocks approval.
- **Scoring basis summary:** "Review what will be scored" shows a confirmation step (`buildScoringBasis` in [rubricGuide.js](../src/scoring/rubricGuide.js)). It lists, per criterion, the points, the rubric items and the suggestions the reviewer approved. Title-only criteria are marked provisional, and interview/presentation criteria are shown as excluded. The total shows the points actually scored. "Confirm and score" saves the approval and starts scoring; "Back to edit" returns to the ticks. After scoring, the card keeps this summary as the record of what the proposal was measured against.
- To change an approved guide, type **edit scoring guide** (also "review/update/show … scoring guide" or "rubric guide") in the Scoring chat. The card reopens with the current approvals pre-selected; approving again rescores.
- **Confirmation on every run:** a saved approval is not enough on its own. Every new score request ("Score this proposal", the action buttons) shows the card pre-ticked with the last approval, and scoring starts only from the card's approval prompt (`APPROVED_GUIDE_SCORE_PROMPT` in [rubricGuide.js](../src/scoring/rubricGuide.js): "Score this proposal with the approved guide"). Follow-ups in the same session (gaps, follow-up questions, explanations) reuse that session's confirmation. Re-approving an unchanged selection keeps the same approval hash, so the cached score comes back instantly.
- Consistency on re-approval: each criterion's extracted evidence is pinned (`_criterion_evidence_pin_key`, stored in the evidence cache) to the response, rubric, provider, cache version and **that criterion's** approved look-fors. Changing one criterion's approvals re-extracts only that criterion; unchanged criteria keep their previous evidence and score instead of drifting with model run-to-run variance. Pins are first-run-wins; clearing `evidence_extraction_cache.json` or bumping `RUBRIC_SCORING_CACHE_VERSION` resets them.
- While scoring, a strength (`evidenceQuote`) or gap (`missingItem`) counts toward the score only if it cites an **approved** look-for ID **and** shares key terms with that look-for's text/quote (at least 2, or 1 if the look-for has only one key term; words/numbers of 4+ characters, compared on their first 5 characters, stopwords ignored). Mislabelled or unchecked items are dropped. This is a term-overlap check, not full semantic proof — the reviewer remains the final check.
- Network/access reasoning in the scoring prompt applies only to criteria whose rubric text or approved look-fors mention network, access or service area.
- A criterion with no approved look-fors is still assessed broadly (only untagged evidence counts) and marked **provisional** for human review.
- Changing guide or filter logic: bump `RUBRIC_GUIDE_VERSION` and the rubric cache versions (`RUBRIC_SCORING_CACHE_VERSION` in parse_file.py, `RUBRIC_SCORE_CACHE_VERSION` in runScoringTask.js). A guide version bump invalidates existing approvals, so reviewers must approve again.
- Display-only lists (strengths/weaknesses text) are still model wording; only the score calculation is filtered.
- The guide and its approval are saved in `CMAT_DATA_DIR/rubric_guides.json`. The file contains rubric-derived criteria/look-fors and approval state; protect and back it up with the other persistent app data. The current API has no reviewer identity or role enforcement, so an API key alone does not establish who approved a guide.
- The backend `score_with_rubric_llm` reads the rubric's criteria and weights. For each criterion, GPT proposes **candidate evidence quotes** (temperature 0.0). Python keeps a quote only if it appears **verbatim** in the response (`_normalize_for_verbatim_match`, `_pick_top_strength_from_candidates`, `_pick_top_gap_from_candidates`, `_evidence_has_specific_thing`). `_compute_score_from_candidates` then computes each criterion's score.
- Financial and post-submission criteria are excluded from the scoreable weight. A wrong-client mention costs 10 points on the affected criterion (3 on others).
- **Overall % = weighted points ÷ scoreable weight.** Grade: **A ≥ 90, B ≥ 80, C ≥ 70, D ≥ 60, else F** (labels via `gradeLabel`: Excellent, Good, Needs work, Weak, Not ready).
- Criterion labels (`fitLabel`): Excellent ≥ 90, Mostly Met ≥ 80, Partially Met ≥ 65, At Risk ≥ 50, else Not Met.
- Criteria below 80 % get gap suggestions (`_generate_criterion_gaps`, up to 4 in parallel).
- Results are cached on the server (`rubric_result_cache.json`, `evidence_extraction_cache.json`). The frontend's localStorage cache in `runScoringTask.js` only applies when the runner executes in a browser, which it no longer does (agent turns run on the Next.js server). **Change scoring logic → bump `RUBRIC_SCORING_CACHE_VERSION` (backend) and `RUBRIC_SCORE_CACHE_VERSION` (frontend).**
- `USE_EVIDENCE_BASED_RUBRIC_SCORING=false` switches to the simpler fallback scorer `_score_with_evidence_extraction` (same grade bands).

### Default-dimension mode (no rubric)

Five dimensions, 20 points each: **Completeness, Specificity, Relevance, Persuasiveness, Compliance** (`SCORING_DIMENSIONS`).

- **When the AI is available (default):** `/score-dimensions` → `score_dimensions_with_llm` asks GPT for a 0–100 score, rationale and gaps per dimension (financial questions excluded). **GPT sets these numbers**, and they replace the rule-based ones (`scoredBy: "llm"`). This is the one place the AI decides a number.
- **With `USE_CHECKLIST_SCORING=true`:** GPT only answers yes/no with evidence for fixed signals; Python computes the score (`score_dimensions_with_checklist_llm`). Recommended if repeatable numbers matter.
- **Without the AI (rule-based baseline, `scoreDimension`):**

| Part | Rule |
| --- | --- |
| Core signals (60 %) | Share of the dimension's core regex signals found |
| Depth signals (40 %) | Share of depth signals found |
| Completeness | Averaged with the share of non-financial questions that have a real answer (≥ 5 words, not N/A/TBD) |
| Specificity | Up to −25 for vague language density |
| Compliance | Starts at 100; −30 per critical issue (placeholders, internal notes), −15 per high issue |

- `weightedScore = internalScore × 20 / 100`; **overall = sum (max 100)**.
- Letter grade A ≥ 90 … D ≥ 60. Summary bands: ≥ 85 strong, ≥ 70 solid, ≥ 55 needs improvement, else significant work (or "critical issues" if placeholders or internal notes exist).
- **Attention items** are dimensions with gaps or a score < 60: Critical < 30, High < 60, else Medium. Financial topics are flagged for Sales/Underwriting, not scored.

---

## 6. Browser storage

There is no sessionStorage or IndexedDB, and chats are never stored. localStorage holds only:

| Key | Holds | Set by |
| --- | --- | --- |
| `cmat.backend-api-base` | Custom backend endpoint (Workspace Settings); empty = use the `/api` proxy. The Vite-era key `cmat.backend-api-url` is ignored. | [config.js](../src/intake/config.js) |
| `cmat.score-model-provider` | Scoring model choice (GPT / Claude) | AgentDesk |
| `cmat_intake_rule_config_v1` | Rules-panel settings | [ruleConfig.js](../src/intake/ruleConfig.js) |
| `cmat-roster-override-v1` | Copy of the live roster from the server (cleared when the server has none) | [referenceData.js](../src/intake/referenceData.js) |

The complexity-override log (`cmat.intake.complexity-overrides`) and the rubric score cache (`rubric-score-v…`) used to live here; agent runners now execute on the Next.js server, so the override log is kept in server memory and rubric results are cached by the backend.

To reset a user's browser state, clear the site's data in the browser.

---

## 7. Tests map

Frontend (`npm.cmd test`, Node's built-in `node --test`, 68 tests in [tests/](../tests/)):

| File | Covers |
| --- | --- |
| `backend-proxy.test.js` | Next.js `/api/<group>` proxy: allowlist, path safety, server-side API key, `CMAT_API_BASE_URL` / `PYTHON_API_URL` precedence, streaming, backend-down errors |
| `agent-routes.test.js` | `/api/<agent>` routes: multipart payload parsing and limits, SSE events, error mapping, browser client round trip |
| `intake-regression.test.js` | Classification prompts, PC/QA recommendations, overrides, BoB choice, live routing and production gate |
| `qa-and-attachments.test.js` | QA rules and filters, attachments, password handling, reasoning stream |
| `spreadsheet.test.js` | In-browser xlsx/csv reading and xlsx export (fixture `tests/fixtures/openpyxl-sample.xlsx`) |
| `chatInteractions.test.js` | Answer cleanup/export, QA card parsing, slash commands |
| `scoring-and-roster.test.js` | Default scoring, rubric detection, roster override |

Backend (`pytest`, 55 passed + 1 skipped live-LLM test; set `RUN_LIVE_LLM_TESTS=1` to run it), in [parser_server/](../parser_server/):

| File | Covers |
| --- | --- |
| `test_parse_contract.py` | Parsing, extraction contract, auth, limits, CORS, streaming |
| `test_attachments_and_word_export.py` | ZIP/MSG/EML unpacking, limits, SharePoint links, Word export |
| `test_reference_data.py` | Routing/BoB import, `match_bob`, SharePoint sync, status |
| `test_scoring_and_roster.py`, `test_evidence_scoring.py`, `test_e2e_evidence_scoring.py` | Rubric/evidence scoring, roster store |
