import test from "node:test";
import assert from "node:assert/strict";

import { normalizeMarkets, normalizeProfile, recommendPC } from "../src/intake/rulesEngine.js";
import { recommendationContextLine, runIntakeTask } from "../src/intake/runIntakeTask.js";
import { findBobAssignment } from "../src/intake/bobData.js";
import { setLiveRoutes, getActiveRoutes } from "../src/intake/routingData.js";
import { pollLiveReferenceData, setLiveDataStatus } from "../src/intake/liveData.js";

test("product/funding text is not accepted as a market", () => {
  assert.deepEqual(normalizeMarkets("Fully Insured Medical"), []);
  assert.deepEqual(normalizeMarkets(["California", "Fully Insured Medical"]), ["California"]);
});

test("normalizeProfile moves invalid market text out of Markets/Regions display path", () => {
  const profile = normalizeProfile(
    {
      client: "AARP",
      requestType: "RFR / Renewal Request",
      markets: "Fully Insured Medical",
      businessLine: "Fully Insured Medical",
      opportunityType: "Renewal",
      product: "Not detected",
      questionVolume: 25,
    },
    {
      rawText: "AARP request for renewal for fully insured medical programs.",
      fileNames: ["AARP.xlsx"],
      parsedFiles: [],
    }
  );

  assert.deepEqual(profile.markets, ["Not detected"]);
  assert.equal(profile.product, "Fully insured medical");
  assert.equal(profile.businessLine, "Market-specific / Unknown");
});

test("recommendation asks for missing market before selecting a PC", async () => {
  const file = new File(
    ["Acme RFR renewal for fully insured medical programs. Please provide premium rates."],
    "acme-rfr.txt",
    { type: "text/plain" }
  );

  const response = await runIntakeTask({
    messages: [{ role: "user", content: "Recommend a Proposal Consultant for this RFP" }],
    files: [file],
    llmEnabled: false,
  });

  assert.match(response, /I need a little more classification detail/);
  assert.match(response, /Market \/ location/);
  assert.match(response, /Markets \/ Regions\*\*: Not detected/);
  assert.match(response, /Update market region to \[actual market\]/);
  assert.match(response, /Update business line to \[actual business type\]/);
  assert.match(response, /Proceed with available information/);
  assert.doesNotMatch(response, /Update opportunity type to Renewal/);
  assert.doesNotMatch(response, /Recommended Proposal Consultant:/);
});

test("summary suggestions do not ask for already detected market", async () => {
  const file = new File(
    ["Acme RFR renewal for California large group fully insured medical programs. Please provide premium rates."],
    "acme-rfr.txt",
    { type: "text/plain" }
  );

  const response = await runIntakeTask({
    messages: [{ role: "user", content: "Summarize the content" }],
    files: [file],
    llmEnabled: false,
  });

  assert.match(response, /Markets \/ Regions\*\*: California/);
  assert.doesNotMatch(response, /Update market region/);
});

test("recommendation includes plain-language rationale and scoring factors", async () => {
  const file = new File(
    ["Acme RFP renewal for California large group fully insured medical programs. Please provide premium rates."],
    "acme-rfp.txt",
    { type: "text/plain" }
  );

  const response = await runIntakeTask({
    messages: [{ role: "user", content: "Recommend a Proposal Consultant for this RFP" }],
    files: [file],
    llmEnabled: false,
  });

  assert.match(response, /Recommended Proposal Consultant:/);
  assert.match(response, /Rationale for choosing/);
  assert.match(response, /What factors went into this/);
  assert.match(response, /Alternate PCs/);
  assert.match(response, /Request fit/);
  assert.match(response, /Availability/);
  assert.match(response, /Using development sample data for the roster, routing rules and Book of Business/);
  assert.doesNotMatch(response, /Plain-English rationale/);
  assert.doesNotMatch(response, /Support rationale/);
  assert.doesNotMatch(response, /Demo date defaults/);
});

test("renewal with network adequacy mention is not routed as network adequacy", () => {
  const profile = normalizeProfile(
    {
      client: "AARP",
      requestType: "Network Adequacy",
      primaryWorkType: "Network Adequacy",
      networkAdequacyScope: "mentioned-only",
      markets: ["California", "Mid-Atlantic"],
      businessLine: "Multi-market",
      opportunityType: "Renewal",
      product: "Fully insured medical",
      questionVolume: 95,
    },
    {
      rawText: "AARP 2027 RFR renewal questionnaire. Please answer one network adequacy question.",
      fileNames: ["AARP.xlsx"],
      parsedFiles: [],
    }
  );

  assert.equal(profile.requestType, "RFR / Renewal Request");
  assert.equal(profile.primaryWorkType, "Renewal");
  assert.equal(profile.networkAdequacyScope, "mentioned-only");
});

test("AARP demo PTO conflict prevents Jemalle lead recommendation", () => {
  const profile = normalizeProfile(
    {
      client: "AARP",
      requestType: "RFR / Renewal Request",
      markets: ["Mid-Atlantic", "California"],
      businessLine: "Multi-market",
      opportunityType: "Renewal",
      product: "Fully insured medical",
      questionVolume: 95,
      estimatedResponseItems: 95,
      intakeDate: "2026-06-17",
      dueDate: "2026-07-08",
    },
    {
      rawText: "AARP 2027 RFR renewal Mid-Atlantic California fully insured medical premium rates Medicare compliance",
      fileNames: ["AARP.xlsx"],
      parsedFiles: [],
    }
  );
  const rec = recommendPC(profile, { level: 3 });

  assert.equal(rec.ptoWindowUsed, true);
  assert.notEqual(rec.recommended?.name, "Jemalle Hebron");
  assert.notEqual(rec.support?.name, "Jemalle Hebron");
});

test("explicit proceed can recommend with available information", async () => {
  const file = new File(
    ["Acme RFR renewal for fully insured medical programs. Please provide premium rates."],
    "acme-rfr.txt",
    { type: "text/plain" }
  );

  const response = await runIntakeTask({
    messages: [{ role: "user", content: "Proceed with available information" }],
    files: [file],
    llmEnabled: false,
  });

  assert.match(response, /Recommended Proposal Consultant:/);
  assert.match(response, /Not detected; .*Renewal/);
});

test("complexity override analytics work without browser storage (server-side runs)", async () => {
  const file = new File(["Acme RFR renewal for fully insured medical programs."], "acme-rfr.txt", { type: "text/plain" });
  await runIntakeTask({
    messages: [{ role: "user", content: "Set complexity to level 4 because executive sponsor" }],
    files: [file],
    llmEnabled: false,
  });

  const report = await runIntakeTask({
    messages: [{ role: "user", content: "Show override analytics" }],
    files: [file],
    llmEnabled: false,
  });

  assert.match(report, /Total override events/);
  assert.match(report, /executive sponsor/);
});

test("Colorado recommendation excludes non-Colorado Capsule I lead", () => {
  const profile = normalizeProfile(
    {
      client: "Acme",
      requestType: "RFP",
      markets: ["Colorado"],
      businessLine: "Large Group / Strategic",
      opportunityType: "Renewal",
      product: "Fully insured medical",
      questionVolume: 25,
    },
    { rawText: "Colorado large group renewal fully insured medical", fileNames: ["acme.txt"], parsedFiles: [] }
  );
  const rec = recommendPC(profile, { level: 3 });

  assert.notEqual(rec.recommended?.name, "Jemalle Hebron");
  assert.equal(rec.recommended?.capsule, "Capsule II");
});

test("AARP BOB match asks the user to choose assignment handling", async () => {
  const file = new File(
    ["AARP 2027 RFR renewal for California and Mid-Atlantic fully insured medical programs. Please provide premium rates."],
    "AARP-2027-RFR.txt",
    { type: "text/plain" }
  );
  const response = await runIntakeTask({
    messages: [{ role: "user", content: "Recommend a Proposal Consultant for this RFP" }],
    files: [file],
    llmEnabled: false,
  });
  assert.match(response, /Possible Book of Business preassignment found/);
  assert.match(response, /Use BOB preassignment/);
  assert.match(response, /Run normal matching/);
  assert.match(response, /Compare both/);
  assert.doesNotMatch(response, /Recommended Proposal Consultant:/);
});

test("normal assignment mode does not apply the AARP BOB override", () => {
  const profile = normalizeProfile(
    {
      client: "AARP",
      requestType: "RFR / Renewal Request",
      planYear: "2027",
      markets: ["Mid-Atlantic", "California"],
      businessLine: "Multi-market",
      opportunityType: "Renewal",
      product: "Fully insured medical",
      questionVolume: 95,
      estimatedResponseItems: 95,
      intakeDate: "2026-06-17",
      dueDate: "2026-07-08",
    },
    {
      rawText: "AARP 2027 RFR renewal Mid-Atlantic California fully insured medical premium rates Medicare compliance",
      fileNames: ["AARP.xlsx"],
      parsedFiles: [],
    }
  );
  const rec = recommendPC(profile, { level: 3 }, null, { assignmentMode: "normal" });
  assert.equal(rec.assignmentMode, "normal");
  assert.equal(rec.recommended?.preassignedByBob, undefined);
  assert.equal(rec.recommended?.name, "Eileen Hillman");
});

test("BOB assignment mode applies the AARP preassigned lead", () => {
  const profile = normalizeProfile(
    {
      client: "AARP",
      requestType: "RFR / Renewal Request",
      planYear: "2027",
      markets: ["Mid-Atlantic", "California"],
      businessLine: "Multi-market",
      opportunityType: "Renewal",
      product: "Fully insured medical",
      questionVolume: 95,
      estimatedResponseItems: 95,
      intakeDate: "2026-06-17",
      dueDate: "2026-07-08",
    },
    {
      rawText: "AARP 2027 RFR renewal Mid-Atlantic California fully insured medical premium rates Medicare compliance",
      fileNames: ["AARP.xlsx"],
      parsedFiles: [],
    }
  );
  const rec = recommendPC(profile, { level: 3 }, null, { assignmentMode: "bob", bobAssignment: findBobAssignment(profile) });
  assert.equal(rec.assignmentMode, "bob");
  assert.equal(rec.recommended?.name, "Celeste Polster");
  assert.equal(rec.recommended?.preassignedByBob, true);
});

test("compare both returns independent BOB and normal recommendations", async () => {
  const file = new File(
    ["AARP 2027 RFR renewal for California and Mid-Atlantic fully insured medical programs. Please provide premium rates."],
    "AARP-2027-RFR.txt",
    { type: "text/plain" }
  );
  const response = await runIntakeTask({
    messages: [
      { role: "user", content: "Recommend a Proposal Consultant for this RFP" },
      { role: "assistant", content: "Possible Book of Business preassignment found" },
      { role: "user", content: "Compare both" },
    ],
    files: [file],
    llmEnabled: false,
  });
  assert.match(response, /BOB vs Normal Assignment Comparison/);
  assert.match(response, /Book of Business option/);
  assert.match(response, /Normal roster matching option/);
  assert.match(response, /Celeste Polster/);
});

test("cross-capsule recommendation explains both capsules instead of claiming one team", () => {
  const profile = normalizeProfile(
    {
      client: "Acme",
      requestType: "RFP",
      markets: ["California", "Mid-Atlantic", "Washington"],
      businessLine: "Large Group / Strategic",
      opportunityType: "Renewal",
      product: "Fully insured medical",
      questionVolume: 40,
    },
    { rawText: "Acme renewal fully insured medical", fileNames: ["acme.txt"], parsedFiles: [] }
  );
  const rec = recommendPC(profile, { level: 3 }, null, { assignmentMode: "normal" });
  assert.equal(rec.sourceRoute?.type, "cross-capsule");
  const line = recommendationContextLine(profile, rec);
  assert.match(line, /spans both capsules \(California and Mid-Atlantic are Capsule I; Washington is Capsule II\)/);
  assert.match(line, new RegExp(`${rec.recommended.name} \\(${rec.recommended.capsule}\\) had the strongest fit`));
});

const californiaProfile = () => normalizeProfile(
  {
    client: "Acme",
    requestType: "RFP",
    markets: ["California"],
    businessLine: "Large Group / Strategic",
    opportunityType: "Renewal",
    product: "Fully insured medical",
    questionVolume: 40,
  },
  { rawText: "Acme California large group renewal fully insured medical", fileNames: ["acme.txt"], parsedFiles: [] }
);

test("live routing rules replace the sample routing and derive the team lead from the roster", () => {
  assert.equal(recommendPC(californiaProfile(), { level: 3 }, null, { assignmentMode: "normal" }).sourceRoute?.capsule, "Capsule I");
  setLiveRoutes({
    custom: true,
    source: "sharepoint:CMAT Reference.xlsx",
    routes: [{ market: "California", capsule: "2", teamLead: "", handling: "standard", aliases: [], preferredNames: [] }],
  });
  try {
    const rec = recommendPC(californiaProfile(), { level: 3 }, null, { assignmentMode: "normal" });
    assert.equal(rec.sourceRoute?.capsule, "Capsule II");
    assert.equal(rec.sourceRoute?.teamLead, "Keva Peairs");
    assert.equal(rec.recommended?.capsule, "Capsule II");
  } finally {
    setLiveRoutes(null);
  }
});

test("live-only markets and aliases are detected without changing built-in matching", () => {
  assert.deepEqual(normalizeMarkets("Las Vegas"), []);
  setLiveRoutes({
    custom: true,
    routes: [
      { market: "Nevada", capsule: "Capsule I", aliases: ["Las Vegas"], handling: "standard" },
      { market: "Washington", capsule: "Capsule II", aliases: ["Washington DC"], handling: "standard" },
    ],
  });
  try {
    assert.deepEqual(normalizeMarkets("Las Vegas"), ["Nevada"]);
    assert.deepEqual(normalizeMarkets(["California", "Nevada"]), ["California", "Nevada"]);
  } finally {
    setLiveRoutes(null);
  }
  assert.deepEqual(normalizeMarkets("Las Vegas"), []);
});

test("production gate blocks people recommendations while only sample data is loaded", async () => {
  const file = new File(
    ["Acme RFP renewal for California large group fully insured medical programs. Please provide premium rates."],
    "acme-rfp.txt",
    { type: "text/plain" }
  );
  setLiveDataStatus(
    { requireLiveData: true, roster: { live: false }, routing: { live: false }, bob: { live: false } },
    { online: true }
  );
  try {
    const response = await runIntakeTask({
      messages: [{ role: "user", content: "Recommend a Proposal Consultant for this RFP" }],
      files: [file],
      llmEnabled: false,
    });
    assert.match(response, /Live data isn't connected yet/);
    assert.match(response, /roster, routing rules and Book of Business are still using development sample data/);
    assert.doesNotMatch(response, /Recommended Proposal Consultant:/);
  } finally {
    setLiveDataStatus(null, { online: false });
  }
});

test("status poll re-downloads routing only after the server copy changes", async () => {
  const originalFetch = globalThis.fetch;
  const routingStatus = { live: true, source: "sharepoint:CMAT.xlsx", updatedAt: "2026-01-01T00:00:00Z", count: 1 };
  let routingCapsule = "Capsule II";
  let routingCalls = 0;
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/intake/reference-data/status") {
      return json({ requireLiveData: false, roster: { live: false }, routing: { ...routingStatus }, bob: { live: false } });
    }
    if (path === "/api/intake/routing") {
      routingCalls += 1;
      return json({ custom: true, source: routingStatus.source, updatedAt: routingStatus.updatedAt, routes: [{ market: "California", capsule: routingCapsule, handling: "standard" }] });
    }
    if (path === "/api/intake/roster") return json({ custom: false });
    throw new Error(`Unexpected request ${path}`);
  };
  const californiaCapsule = () => getActiveRoutes().find((route) => route.market === "California")?.capsule;
  setLiveDataStatus(null, { online: false });
  try {
    await pollLiveReferenceData();
    assert.equal(routingCalls, 1);
    assert.equal(californiaCapsule(), "Capsule II");

    await pollLiveReferenceData();
    assert.equal(routingCalls, 1, "unchanged status must not re-download routing");

    routingStatus.updatedAt = "2026-01-02T00:00:00Z";
    routingCapsule = "Capsule III";
    await pollLiveReferenceData();
    assert.equal(routingCalls, 2);
    assert.equal(californiaCapsule(), "Capsule III");
  } finally {
    globalThis.fetch = originalFetch;
    setLiveRoutes(null);
    setLiveDataStatus(null, { online: false });
  }
});
