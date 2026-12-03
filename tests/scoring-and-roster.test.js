import test from "node:test";
import assert from "node:assert/strict";

import { detectRubricDocument, runScoringReview } from "../src/scoring/scoringEngine.js";
import { runScoringTask } from "../src/scoring/runScoringTask.js";
import {
  APPROVED_GUIDE_SCORE_PROMPT,
  buildScoringBasis,
  criterionGuideStatus,
  initialGuideSelection,
  isApprovedGuideScoreRequest,
  isRubricGuideReviewRequest,
  sessionHasGuideApproval,
  summarizeGuideSelection,
} from "../src/scoring/rubricGuide.js";
import {
  clearRuntimeRosterOverride,
  getActivePcRoster,
  setRuntimeRosterOverride,
} from "../src/intake/referenceData.js";
import { normalizeProfile, recommendPC, recommendQA, scoreComplexity } from "../src/intake/rulesEngine.js";

test("scoringEngine scores strong client-tailored responses higher than vague placeholder drafts", () => {
  const strongText = [
    "---",
    "Q1: Describe your provider network and member access in Spotsylvania County, Virginia.",
    "Response: Yes, confirmed. Kaiser Permanente serves Spotsylvania County and Northern Virginia with 3,500 physicians and 96.4% member retention in 2026. Specifically, this enables your employees to access primary care within 15 miles and reduces out-of-pocket costs.",
    "---",
    "Q2: What are your proposed administrative fees and stop-loss rates?",
    "Response: Administrative fee schedule and specific stop-loss rates are provided in the Pricing Exhibit.",
  ].join("\n");

  const weakText = [
    "---",
    "Q1: Describe your provider network and member access in Spotsylvania County, Virginia.",
    "Response: TBD. See attached policy as applicable. [INSERT NETWORK COUNT HERE]",
    "---",
    "Q2: Describe your member onboarding timeline.",
    "Response: We strive to support transition as appropriate.",
  ].join("\n");

  const strongReview = runScoringReview({ rawText: strongText, fileNames: ["Spotsylvania_KP_Response.docx"] });
  const weakReview = runScoringReview({ rawText: weakText, fileNames: ["Draft_Response.docx"] });

  assert.equal(strongReview.dimensions.length, 5);
  assert.ok(strongReview.overall > weakReview.overall, `Expected ${strongReview.overall} > ${weakReview.overall}`);

  // Q2 in strongText is financial and should be excluded from item scoring (score === null)
  const financialItem = strongReview.itemScores.find((it) => /administrative fees/i.test(it.question));
  assert.ok(financialItem, "Expected financial question item to be detected");
  assert.equal(financialItem.score, null);
});

test("detectRubricDocument distinguishes evaluation rubrics from standard questionnaires", () => {
  const rubricText = [
    "Evaluation Criteria & Scoring Rubric",
    "1. Provider Network & Access | 30 points",
    "2. Account Service Model | 25 points",
    "3. Reporting & Analytics | 20 points",
    "4. Financial Stability | 25 points",
    "Total: 100 points",
  ].join("\n");

  const nonRubricText = [
    "Q1: Please describe your member service hours.",
    "Response: Member services operate 24/7 across all regions.",
  ].join("\n");

  assert.equal(detectRubricDocument(rubricText), true);
  assert.equal(detectRubricDocument(nonRubricText), false);
});

test("runScoringTask produces clean UTF-8 scorecard locally when backend is offline", async () => {
  const sampleBytes = new TextEncoder().encode(
    [
      "Q1: How does Kaiser Permanente support member care coordination in Virginia?",
      "Response: Yes, our integrated care team coordinates primary and specialty visits across 42 Virginia medical offices in 2026, improving clinical outcomes by 14%.",
    ].join("\n"),
  );
  const fakeFile = {
    name: "VA_Proposal_Draft.txt",
    size: sampleBytes.byteLength,
    type: "text/plain",
    arrayBuffer: async () => sampleBytes.buffer,
    text: async () => new TextDecoder().decode(sampleBytes),
  };

  const output = await runScoringTask({
    files: [fakeFile],
    messages: [{ role: "user", content: "Score this proposal" }],
    sessionContext: { rubricMode: "default" },
  });

  assert.equal(typeof output, "string");
  assert.ok(output.includes("Completeness"), "Scorecard should include Completeness dimension");
  assert.ok(!output.includes("ΓÇ"), "Scorecard must not contain mojibake characters");
});

test("dynamic runtime roster override reroutes PC and QA assignments and respects PTO conflicts", () => {
  try {
    setRuntimeRosterOverride({
      source: "unit-test",
      pcRoster: [
        {
          n: "Alex OnPto",
          l: 3,
          c: "Capsule II",
          d: "Keva Peairs",
          cap: 10,
          a: 1,
          avg: 2.0,
          s: ["colorado", "consulting", "mid-large"],
          h: { lead: 18, support: 6 },
          p: [["2026-06-15", "2026-06-30", "Alex PTO"]],
        },
        {
          n: "Taylor Available",
          l: 3,
          c: "Capsule II",
          d: "Keva Peairs",
          cap: 14,
          a: 1,
          avg: 2.5,
          s: ["colorado", "consulting", "mid-large"],
          h: { lead: 14, support: 8 },
          p: [],
        },
      ],
      qaRoster: [
        {
          n: "Morgan QaLead",
          l: 4,
          c: "Capsule II",
          d: "Keva Peairs",
          cap: 15,
          a: 1,
          avg: 3.0,
          s: ["colorado", "consulting", "mid-large"],
          h: { lead: 16, support: 4 },
          p: [],
        },
      ],
    });

    assert.equal(getActivePcRoster().length, 2);

    const rawText = "Colorado RFP for Acme Manufacturing. Submission due date: June 25, 2026. Broker: Mercer.";
    const profile = normalizeProfile(
      {
        client: "Acme Manufacturing",
        markets: ["Colorado"],
        intakeDate: "2026-06-16",
        dueDate: "2026-06-25",
        requestType: "RFP",
        opportunityType: "New Business / Prospect",
      },
      { rawText, fileNames: ["Acme_CO_RFP.docx"], parsedFiles: [] },
    );
    const complexity = scoreComplexity(profile);
    const pcRec = recommendPC(profile, complexity, null, { assignmentMode: "normal" });
    const qaRec = recommendQA(profile, complexity, null, pcRec);

    assert.equal(pcRec.recommended.name, "Taylor Available", "Available consultant should beat consultant on PTO");
    assert.equal(qaRec.recommended.name, "Morgan QaLead", "Custom QA roster lead should be selected");
  } finally {
    clearRuntimeRosterOverride();
  }
});

const sampleGuide = {
  guideId: "g1",
  approved: true,
  criteria: [
    { id: "net", label: "Network", explicitLookFors: [{ id: "net-explicit-1", text: "Network access" }], suggestedLookFors: [] },
    {
      id: "svc",
      label: "Service",
      explicitLookFors: [],
      suggestedLookFors: [{ id: "svc-s1", text: "Named account team" }, { id: "svc-s2", text: "Escalation SLA" }],
      approvedLookFors: [{ id: "svc-s2", text: "Escalation within 24 hours" }],
    },
  ],
};

test("rubric guide re-review pre-fills the previous approval and edited wording", () => {
  const { selected, drafts } = initialGuideSelection(sampleGuide);
  assert.deepEqual(selected, { "svc-s1": false, "svc-s2": true });
  assert.equal(drafts["svc-s2"], "Escalation within 24 hours");
  assert.equal(drafts["svc-s1"], "Named account team");
});

test("rubric guide status turns provisional when no rubric item or suggestion applies, and flags empty wording", () => {
  const service = sampleGuide.criteria[1];
  assert.equal(criterionGuideStatus(sampleGuide.criteria[0], {}).kind, "rubric");
  assert.equal(criterionGuideStatus(service, { "svc-s1": true }).kind, "approved");
  assert.equal(criterionGuideStatus(service, {}).kind, "provisional");

  const summary = summarizeGuideSelection(sampleGuide, { "svc-s1": true }, { "svc-s1": "   " });
  assert.equal(summary.chosen, 1);
  assert.equal(summary.provisional, 0);
  assert.deepEqual(summary.emptyDrafts, ["svc-s1"]);
  assert.equal(summarizeGuideSelection(sampleGuide, {}, {}).provisional, 1);

  const interviews = { id: "int", label: "Interviews", explicitLookFors: [], suggestedLookFors: [{ id: "int-s1", text: "Team clarity" }] };
  assert.equal(criterionGuideStatus(interviews, {}).kind, "post");
  assert.equal(summarizeGuideSelection({ criteria: [interviews] }, {}, {}).provisional, 0);
});

test("edit scoring guide requests are recognised without hijacking scoring requests", () => {
  assert.equal(isRubricGuideReviewRequest("Edit scoring guide"), true);
  assert.equal(isRubricGuideReviewRequest("can I change the rubric guide?"), true);
  assert.equal(isRubricGuideReviewRequest("Score this proposal"), false);
  assert.equal(isRubricGuideReviewRequest("Explain scoring weights"), false);
  assert.equal(isRubricGuideReviewRequest(APPROVED_GUIDE_SCORE_PROMPT), false);
});

test("scoring basis lists only rubric items and ticked suggestions, excluding post-submission criteria", () => {
  const guide = {
    criteria: [
      {
        id: "cost", label: "Cost", weight: 40,
        explicitLookFors: [{ id: "e1", text: "stop loss" }, { id: "e2", text: "stop loss" }, { id: "e3", text: "rebates" }],
        suggestedLookFors: [{ id: "s1", text: "Fee table" }, { id: "s2", text: "PBM terms" }],
      },
      { id: "svc", label: "Service", weight: 30, explicitLookFors: [], suggestedLookFors: [{ id: "s3", text: "SLAs" }] },
      { id: "net", label: "Network", weight: 25, explicitLookFors: [], suggestedLookFors: [] },
      { id: "int", label: "Interviews", weight: 5, explicitLookFors: [], suggestedLookFors: [] },
    ],
  };
  const basis = buildScoringBasis(guide, { s1: true, s3: true }, { s1: "Itemized fee table", s3: "SLAs" });
  assert.deepEqual(basis.criteria.map((c) => [c.kind, c.rubricItems, c.addedItems]), [
    ["rubric", ["stop loss", "rebates"], ["Itemized fee table"]],
    ["approved", [], ["SLAs"]],
    ["provisional", [], []],
    ["post", [], []],
  ]);
  assert.equal(basis.scoredPoints, 95);
  assert.equal(basis.scoredCount, 3);
  assert.equal(basis.addedCount, 2);
  assert.deepEqual(basis.excluded.map((c) => c.id), ["int"]);
});

test("only the card's approval prompt confirms the guide for a scoring run", () => {
  assert.equal(isApprovedGuideScoreRequest(APPROVED_GUIDE_SCORE_PROMPT), true);
  assert.equal(isApprovedGuideScoreRequest("score this proposal with the approved guide."), true);
  assert.equal(isApprovedGuideScoreRequest("Score this proposal"), false);
  assert.equal(sessionHasGuideApproval([{ role: "user", content: "Score this proposal" }]), false);
  assert.equal(sessionHasGuideApproval([
    { role: "user", content: "Score this proposal" },
    { role: "assistant", content: APPROVED_GUIDE_SCORE_PROMPT },
  ]), false);
  assert.equal(sessionHasGuideApproval([{ role: "user", content: APPROVED_GUIDE_SCORE_PROMPT }]), true);
});
