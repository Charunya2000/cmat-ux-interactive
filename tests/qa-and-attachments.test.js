import test from "node:test";
import assert from "node:assert/strict";

import { parseUploadedFiles } from "../src/intake/fileParser.js";
import { answerCustomQaQuestion, isParserPasswordError, readSseAnswer, saveQaSession } from "../src/intake/llmClient.js";
import { createReasoningTracker, finalizeReasoning } from "../src/components/reasoningStream.js";
import { runIntakeTask } from "../src/intake/runIntakeTask.js";
import { runQaTask } from "../src/qa/runQaTask.js";
import {
  QA_STATUS,
  resolveQaRecord,
  buildQaItemReviewRequest,
  extractQaItems,
  extractSuggestedRevision,
  splitNumberedReviewSections,
  inferQaStatusFromReview,
  isFailedQaReviewText,
  normalizeQaItems,
  splitHighlightedSegments,
  withoutInFlightQaState,
} from "../src/qa/qaReaderUtils.js";

test("QA full review output has clean UTF-8 punctuation and no mojibake", async () => {
  const draft = new File(
    [
      "Q1: Describe your customer service model.\nResponse: KP customer service provides and/or coordinates member support.",
    ],
    "draft-proposal.txt",
    { type: "text/plain" }
  );

  const output = await runQaTask({
    messages: [{ role: "user", content: "Run full QA review" }],
    files: [draft],
    llmEnabled: false,
  });

  assert.doesNotMatch(output, /ΓÇ/);
  assert.match(output, /\*\*Mode\*\*: Full QA — Shows every detected category/);
});

test("SharePoint link in draft is flagged as unresolved until companion file is attached", async () => {
  const mainDraft = new File(
    [
      "Q14: Provide your GeoAccess network summary.\nResponse: Please refer to https://kp.sharepoint.com/:x:/r/sites/CMAT/Shared%20Documents/GeoAccess_Summary_2026.xlsx for full county coverage.",
    ],
    "Main_Proposal.txt",
    { type: "text/plain" }
  );

  const parsedAlone = await parseUploadedFiles([mainDraft]);
  assert.equal(parsedAlone.unresolvedLinks.length, 1);
  assert.equal(parsedAlone.unresolvedLinks[0].isSharePoint, true);
  assert.equal(parsedAlone.unresolvedLinks[0].displayName, "GeoAccess_Summary_2026.xlsx");

  const qaAlone = await runQaTask({
    messages: [{ role: "user", content: "Run full QA review" }],
    files: [mainDraft],
    llmEnabled: false,
  });
  assert.match(qaAlone, /Unresolved SharePoint or external attachment links detected/);

  const companion = new File(
    ["County,Providers,PCP_Within_10_Miles\nSpotsylvania,412,98.4%"],
    "GeoAccess_Summary_2026.csv",
    { type: "text/csv" }
  );

  const parsedWithCompanion = await parseUploadedFiles([mainDraft, companion]);
  assert.equal(parsedWithCompanion.unresolvedLinks.length, 0);
  assert.equal(parsedWithCompanion.attachments.length, 1);
  assert.equal(parsedWithCompanion.attachments[0].name, "GeoAccess_Summary_2026.csv");

  const qaWithCompanion = await runQaTask({
    messages: [{ role: "user", content: "Run full QA review" }],
    files: [mainDraft, companion],
    llmEnabled: false,
  });
  assert.doesNotMatch(qaWithCompanion, /Unresolved SharePoint or external attachment links detected/);
});

test("numbered bold lines inside a review section do not become new sections", () => {
  const review = [
    "1. **QA Summary** - Needs edits.",
    "2. **Style Findings** - None noted.",
    "3. **Grammar** - None noted.",
    "4. **Completeness** - None noted.",
    "5. **Suggested revision**",
    "Kaiser Permanente is highly rated. Sources:",
    "4. **NCQA's Private Health Insurance Plan Ratings 2025–2026**, National Committee for Quality Assurance, 2025.",
    "5. **NCQA's Medicare Plan Ratings 2025**, National Committee for Quality Assurance, 2025.",
    "6. **Final action** - Needs edits.",
  ].join("\n");
  const sections = splitNumberedReviewSections(review);
  assert.deepEqual(sections.map((s) => s.label), ["QA Summary", "Style Findings", "Grammar", "Completeness", "Suggested revision", "Final action"]);
  assert.match(sections[4].body, /Private Health Insurance Plan Ratings[\s\S]*Medicare Plan Ratings/);
  assert.match(extractSuggestedRevision(review), /NCQA's Medicare Plan Ratings 2025, National Committee/);
  // Reviews in an unexpected format still split on any numbered bold heading.
  assert.deepEqual(splitNumberedReviewSections("1. **Overview** - ok\n2. **Notes** - x").map((s) => s.label), ["Overview", "Notes"]);
});

test("qaReaderUtils extracts multi-market Q&A blocks and handles unanswered items safely", () => {
  const raw = [
    "## Questionnaire",
    "---",
    "Q1: Describe your virtual care capabilities.",
    "MA Response: Members can access 24/7 video visits via kp.org.",
    "GA Response: Georgia members have same-day virtual primary care.",
    "Comments: Verified with clinical ops.",
    "---",
    "Q2: Provide custom carve-out pricing.",
  ].join("\n");

  const items = normalizeQaItems(extractQaItems(raw));
  assert.equal(items.length, 2);
  assert.equal(items[0].responses.length, 2);
  assert.equal(items[0].responses[0].label, "MA Response");
  assert.equal(items[1].responses.length, 0);

  // Unanswered Q2 must not throw TypeError and must build structured KP style-guide review payload
  const req = buildQaItemReviewRequest({ item: items[1], items, issues: [] });
  assert.match(req.question, /QA Summary/);
  assert.match(req.question, /\*\*Grammar\*\*/);
  assert.doesNotMatch(req.question, /Compliance & Risk/);
  assert.match(req.question, /Completeness/);
  assert.equal(req.qaReview.selectedItem.question, "Provide custom carve-out pricing.");
  assert.equal(req.qaReview.selectedItem.responses[0].value, "No response provided.");

  const llmSample = [
    "### 1. **Style Guide Summary**",
    "Response needs minor terminology cleanup.",
    "### 2. **Suggested revision**",
    "**Kaiser Permanente** provides 24/7 virtual care across all service areas.",
    "### 3. **Final action**",
    "Needs edits",
  ].join("\n");
  assert.equal(
    extractSuggestedRevision(llmSample),
    "Kaiser Permanente provides 24/7 virtual care across all service areas."
  );

  // Inline numbered Suggested revision format (e.g. "3. **Suggested revision** - ...")
  const inlineSample = [
    "1. **Style Guide Summary** - Minor wording cleanup.",
    "2. **Style Findings** - Replace KP acronym.",
    "3. **Suggested revision** - Kaiser Permanente Washington members can access care 24/7.",
    "4. **Final action** - Needs edits.",
  ].join("\n");
  assert.equal(
    extractSuggestedRevision(inlineSample),
    "Kaiser Permanente Washington members can access care 24/7."
  );
  assert.equal(extractSuggestedRevision("3. **Suggested revision** - No rewrite needed.\n4. **Final action** - Ready for QA."), "");

  // Status inference & failed-review guardrails
  assert.equal(isFailedQaReviewText("Could not load review: QA chat API failed: 422 Unprocessable Content"), true);
  assert.equal(inferQaStatusFromReview("Could not load review: QA chat API failed: 422 Unprocessable Content", items[0], []), QA_STATUS.TODO);
  assert.equal(inferQaStatusFromReview(inlineSample, items[0], []), QA_STATUS.FLAGGED);
  assert.equal(inferQaStatusFromReview("1. **Style Guide Summary** - Clean.\n4. **Final action** - Ready for QA.", items[0], []), QA_STATUS.COMPLETED);
  // Section headings like "Compliance & Risk" must not flag a review the AI marked ready.
  const fullReview = "1. **QA Summary** - Ready.\n3. **Compliance & Risk** - None noted.\n4. **Completeness** - None missing.\n6. **Final action** - Ready for QA.";
  assert.equal(inferQaStatusFromReview(fullReview, items[0], []), QA_STATUS.COMPLETED);
  assert.equal(inferQaStatusFromReview(fullReview.replace("Ready for QA.", "Needs SME input."), items[0], []), QA_STATUS.FLAGGED);
  assert.equal(inferQaStatusFromReview(fullReview.replace("Ready for QA.", "Not Ready for QA; needs edits."), items[0], []), QA_STATUS.FLAGGED);
  // Only the real "Final action" heading counts, not earlier prose mentioning it.
  assert.equal(inferQaStatusFromReview(fullReview.replace("1. **QA Summary** - Ready.", "1. **QA Summary** - No blockers before final action."), items[0], []), QA_STATUS.COMPLETED);

  // Bulleted "no rewrite" sentinel and prose lines that start with a section word.
  assert.equal(extractSuggestedRevision("5. **Suggested revision**\n- No rewrite needed.\n6. **Final action** - Ready for QA"), "");
  assert.equal(
    extractSuggestedRevision("5. **Suggested revision**\nKP runs a governance program.\nCompliance with HIPAA is audited annually.\n6. **Final action** - Needs edits"),
    "KP runs a governance program.\nCompliance with HIPAA is audited annually."
  );
});

test("same-name QA packets never restore another packet's positional edits", () => {
  const name = "proposal.pdf";
  const old = { __contentHash: "old", __preQaTag: true, "qa-1": { finalAnswer: "other answer" } };
  const stored = { [name]: old };
  assert.equal(resolveQaRecord(name, "old", stored).entry, old);
  const { key, entry } = resolveQaRecord(name, "new", stored);
  assert.notEqual(key, name);
  assert.equal(entry, null);
  assert.equal(resolveQaRecord(name, "new", { [name]: { "qa-1": old["qa-1"] } }).entry, null);
  const revision = { __contentHash: "new", __preQaRef: name };
  assert.equal(resolveQaRecord(name, "new", { ...stored, [key]: revision }).entry, revision);
});

test("Intake and QA pass the password and surface FastAPI password errors instead of local results", async (t) => {
  const packets = [];
  t.mock.method(globalThis, "fetch", async (url, { body }) => {
    packets.push([new URL(url).pathname, body.get("password")]);
    return Response.json({ detail: "PASSWORD_INVALID" }, { status: 422 });
  });
  for (const run of [runIntakeTask, runQaTask]) {
    await assert.rejects(run({ files: [new File(["encrypted"], "packet.pdf")],
      messages: [{ role: "user", content: "Review this proposal" }], filePassword: "attempt" }), /PASSWORD_INVALID/);
  }
  assert.deepEqual(packets, [["/api/intake/extract-profile", "attempt"], ["/api/shared/extract", "attempt"]]);
});

test("QA save rejects a non-success response", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ detail: "Could not save QA sessions" }, { status: 500 }));
  await assert.rejects(saveQaSession({ filename: "proposal.pdf", sessionData: {} }), /Could not save QA sessions/);
});

test("Password errors are detected only from explicit backend codes", () => {
  assert.equal(isParserPasswordError(new Error("Ingestion API failed: PASSWORD_REQUIRED: File appears to be password protected.")), true);
  assert.equal(isParserPasswordError("PASSWORD_INVALID: Unable to open file with the provided password."), true);
  assert.equal(isParserPasswordError(new Error("'password protected budget.zip' expands to more than the allowed size and was not processed.")), false);
});

test("Intake and QA surface oversized and all-files-failed parser results instead of analysing placeholders", async (t) => {
  const failed = "'packet.pdf' expands to more than the allowed size and was not processed.";
  t.mock.method(globalThis, "fetch", async () => Response.json({ rawText: "", fileNames: ["packet.pdf"], errors: [failed] }));
  const run = (task) => task({ files: [new File(["pdf"], "packet.pdf")], messages: [{ role: "user", content: "Review this proposal" }] });
  await assert.rejects(run(runIntakeTask), (err) => err.message === failed);
  await assert.rejects(run(runQaTask), (err) => err.message === failed);

  t.mock.method(globalThis, "fetch", async () => Response.json({ detail: "Upload is too large." }, { status: 413 }));
  await assert.rejects(run(runQaTask), (err) => err.status === 413 && err.message === "Upload is too large.");
});

test("Intake never recommends from placeholder text when no file could be read", async (t) => {
  const run = (llmEnabled) => runIntakeTask({ files: [new File(["pdf"], "packet.pdf")], llmEnabled,
    messages: [{ role: "user", content: "Recommend a Proposal Consultant for this RFP" }] });
  await assert.rejects(run(false), (err) => err.allFilesFailed && /None of the uploaded files could be read \(packet\.pdf\)/.test(err.message));

  const detail = "'packet.pdf' could not be read: file is corrupt.";
  t.mock.method(globalThis, "fetch", async () => Response.json({ detail }, { status: 422 }));
  await assert.rejects(run(true), (err) => err.allFilesFailed && err.message === detail);
});

test("Intake skips an unreadable legacy .xls with a note when other files were read", async (t) => {
  const failed = "'old.xls' could not be read.";
  t.mock.method(globalThis, "fetch", async (url) =>
    new URL(url).pathname === "/api/shared/extract"
      ? Response.json({ rawText: "", fileNames: ["old.xls"], errors: [failed] })
      : Response.json({ detail: "unavailable" }, { status: 503 }));
  const reply = await runIntakeTask({
    files: [new File(["Client,Market\nAcme Corp,Northern California"], "packet.csv"), new File([new Uint8Array([0xd0, 0xcf])], "old.xls")],
    messages: [{ role: "user", content: "Summarize the content" }],
  });
  assert.match(reply, /^> \*\*Note:\*\* Skipped old\.xls: 'old\.xls' could not be read\./);

  t.mock.method(globalThis, "fetch", async () => Response.json({ detail: "PASSWORD_REQUIRED" }, { status: 422 }));
  await assert.rejects(runIntakeTask({
    files: [new File(["Client\nAcme"], "packet.csv"), new File([new Uint8Array([0xd0, 0xcf])], "old.xls")],
    messages: [{ role: "user", content: "Summarize the content" }],
  }), /PASSWORD_REQUIRED/);
});

test("QA reader cache drops in-flight review and chat markers so items can be retried", () => {
  const state = { activeId: "q2", itemComments: { q1: "Looks good", q2: "loading" }, scopedLoadingById: { q2: true } };
  assert.deepEqual(withoutInFlightQaState(state), { activeId: "q2", itemComments: { q1: "Looks good" }, scopedLoadingById: {} });
});

test("Rate-limited streaming chat is not retried on the non-stream endpoint", async (t) => {
  const detail = "Too many AI requests. Please wait a moment and try again.";
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({ detail }, { status: 429, headers: { "Retry-After": "5" } }));
  await assert.rejects(
    answerCustomQaQuestion({ question: "Fix this", rawText: "Q1", onToken: () => {} }),
    (err) => err.status === 429 && err.message === detail
  );
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("splitHighlightedSegments highlights only matching chunks, not surrounding text", () => {
  const segments = splitHighlightedSegments(
    "KP coordinates and/or delivers care for KP members.",
    ["KP", "and/or"]
  );
  assert.deepEqual(segments, [
    { text: "KP", matched: true },
    { text: " coordinates ", matched: false },
    { text: "and/or", matched: true },
    { text: " delivers care for ", matched: false },
    { text: "KP", matched: true },
    { text: " members.", matched: false },
  ]);
  assert.equal(splitHighlightedSegments("Kaiser Permanente delivers care.", ["and/or"]), null);
  assert.equal(splitHighlightedSegments("Kaiser Permanente", []), null);
});

function sseResponse(chunks) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(encoder.encode(chunk)));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

test("readSseAnswer routes thinking deltas to onThinking and keeps them out of the answer", async () => {
  const thinking = [];
  const tokens = [];
  const answer = await readSseAnswer(
    sseResponse([
      'data: {"thinking": "**Reviewing draft**"}\n\n',
      'data: {"thinking": "\\n\\n"}\n\ndata: {"thin',
      'king": "Checking tone."}\n\n',
      'data: {"thinking": ""}\n\n',
      'data: {"token": "Looks "}\n\ndata: {"token": "good."}\n\n',
      'data: {"done": true}\n\n',
      'data: {"token": "ignored"}\n\n',
    ]),
    { onToken: (t) => tokens.push(t), onThinking: (t) => thinking.push(t) }
  );
  assert.equal(answer, "Looks good.");
  assert.deepEqual(tokens, ["Looks ", "good."]);
  assert.deepEqual(thinking, ["**Reviewing draft**", "\n\n", "Checking tone."]);
});

test("streamed QA answers pass thinking to onThinking and tolerate its absence", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    sseResponse(['data: {"thinking": "Plan"}\n\n', 'data: {"token": "Answer"}\n\n', 'data: {"done": true}\n\n'])
  );
  const thinking = [];
  const withThinking = await answerCustomQaQuestion({ question: "q", onToken: () => {}, onThinking: (d) => thinking.push(d) });
  assert.equal(withThinking, "Answer");
  assert.deepEqual(thinking, ["Plan"]);
  assert.equal(await answerCustomQaQuestion({ question: "q", onToken: () => {} }), "Answer");
});

test("reasoning tracker coalesces updates and stops after dispose", async () => {
  const updates = [];
  const tracker = createReasoningTracker((text) => updates.push(text), { intervalMs: 5 });
  tracker.push("A");
  tracker.push("B");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(updates, ["AB"]);
  tracker.push("C");
  tracker.dispose();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(updates, ["AB"]);
  assert.equal(tracker.text, "ABC");
  assert.equal(finalizeReasoning("  x  "), "x");
  assert.equal(finalizeReasoning("abcdef", 3), "abc…");
});