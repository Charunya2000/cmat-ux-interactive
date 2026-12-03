import test from "node:test";
import assert from "node:assert/strict";

import { runQaTask } from "../src/qa/runQaTask.js";
import {
  cleanAnswerText,
  exportFileName,
  matchSlashCommands,
  parseQaSnapshot,
} from "../src/components/chatInteractions.js";

const draft = () =>
  new File(
    [
      "Q1: Describe your customer service model.\nResponse: KP customer service provides and/or coordinates member support.",
    ],
    "draft-proposal.txt",
    { type: "text/plain" }
  );

test("QA summary card reads readiness and severity counts from a real full review", async () => {
  const output = await runQaTask({
    messages: [{ role: "user", content: "Run full QA review" }],
    files: [draft()],
    llmEnabled: false,
  });
  const snap = parseQaSnapshot(output);
  assert.ok(snap, "full review should produce a snapshot");
  assert.ok(snap.readiness >= 0 && snap.readiness <= 100);
  assert.equal(typeof snap.high, "number");
  assert.equal(snap.total, snap.high + snap.medium + snap.low);
});

test("QA summary card reads immediate / less-attention counts from a style overview", async () => {
  const output = await runQaTask({
    messages: [{ role: "user", content: "Run style guide quality check" }],
    files: [draft()],
    llmEnabled: false,
  });
  const snap = parseQaSnapshot(output);
  assert.ok(snap, "style overview should produce a snapshot");
  assert.equal(snap.high, undefined);
  assert.equal(snap.total, snap.immediate + snap.lessAttention);
});

test("free-form QA answers do not render a summary card", () => {
  assert.equal(parseQaSnapshot("Fix the KP brand name in Q3 first."), null);
});

test("copy/export text drops hidden data blocks, dropdown markers and suggested prompts", () => {
  const raw = [
    "**Score: 72%**",
    "<!-- scoring-deep-dive-data: {\"a\":1} -->",
    "[[dropdown:Details]]",
    "Body line",
    "[[/dropdown]]",
    "",
    "**Suggested next prompts**",
    "- Find critical gaps",
  ].join("\n");
  const clean = cleanAnswerText(raw);
  assert.equal(clean, "**Score: 72%**\nDetails\nBody line");
  assert.equal(exportFileName("AARP - 2027 RFR - Kaiser.xlsx", "intake"), "intake-AARP-2027-RFR-Kaiser.md");
  assert.equal(exportFileName("", "qa"), "qa-answer.md");
});

test("slash commands match by name prefix first, then by label, and only for a single /word", () => {
  const commands = [
    { name: "review", label: "Run full QA review" },
    { name: "style", label: "Run style guide quality check" },
    { name: "upload", label: "Attach files" },
  ];
  assert.deepEqual(matchSlashCommands(commands, "/").map((c) => c.name), ["review", "style", "upload"]);
  assert.deepEqual(matchSlashCommands(commands, "/st").map((c) => c.name), ["style"]);
  assert.deepEqual(matchSlashCommands(commands, "/review").map((c) => c.name), ["review"]);
  assert.deepEqual(matchSlashCommands(commands, "/run").map((c) => c.name), ["review", "style"]);
  assert.deepEqual(matchSlashCommands(commands, "/review now"), []);
  assert.deepEqual(matchSlashCommands(commands, "review"), []);
});
