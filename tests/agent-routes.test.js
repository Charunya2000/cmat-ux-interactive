import assert from "node:assert/strict";
import test from "node:test";

import { createAgentRunHandler } from "../lib/agentRunRoute.js";
import { agentApiPath, callAgentApi } from "../lib/callAgentApi.js";
import { checkBackendHealth, configureServerBackend } from "../src/intake/llmClient.js";

const ENV = { CMAT_API_BASE_URL: "http://backend.test:8000/", CMAT_API_KEY: "server-secret" };

// Sends the client request straight into the route handler, so FormData and SSE go through a real Request/Response.
function routeFetch(handler) {
  return (url, init) => handler(new Request(new URL(url, "http://app.test"), init));
}

function taggedFile(text, name, role) {
  const file = new File([text], name, { type: "text/plain", lastModified: 1700000000000 });
  file.__cmatRole = role;
  return file;
}

test("agent routes map to /api/<route>", () => {
  assert.equal(agentApiPath("intake"), "/api/intake");
  assert.equal(agentApiPath("qa"), "/api/qa");
  assert.equal(agentApiPath("score"), "/api/scoring");
  assert.throws(() => agentApiPath("nope"), /Unknown agent/);
});

test("an agent turn runs on the server with file roles and streams callbacks and the reply back", async () => {
  let received = null;
  const handler = createAgentRunHandler("score", {
    env: ENV,
    runAgent: async (agentKey, task) => {
      received = { agentKey, task, texts: await Promise.all(task.files.map((file) => file.text())) };
      task.onThinking("reading rubric");
      task.onProgress("Scoring section 1");
      task.onToken("Hello ");
      task.onToken("world");
      return "## Final reply";
    },
  });
  const events = { tokens: [], thinking: [], progress: [] };
  const reply = await callAgentApi("/api/scoring", {
    files: [taggedFile("response text", "Response.docx", "response"), taggedFile("rubric text", "Rubric.xlsx", "rubric")],
    payload: {
      messages: [
        { role: "user", content: "score it", id: "m1", time: "now" },
        { role: "assistant", content: "<!-- scoring-deep-dive-data: {} -->", hidden: true },
        { role: "system", content: "dropped" },
      ],
      modelProvider: "claude",
      sessionId: "s-1",
      filePassword: "pw",
    },
    onToken: (t) => events.tokens.push(t),
    onThinking: (t) => events.thinking.push(t),
    onProgress: (t) => events.progress.push(t),
    fetchImpl: routeFetch(handler),
  });

  assert.equal(reply, "## Final reply");
  assert.deepEqual(events, { tokens: ["Hello ", "world"], thinking: ["reading rubric"], progress: ["Scoring section 1"] });
  assert.equal(received.agentKey, "score");
  assert.deepEqual(received.task.messages, [
    { role: "user", content: "score it" },
    { role: "assistant", content: "<!-- scoring-deep-dive-data: {} -->", hidden: true },
  ]);
  assert.deepEqual(received.task.files.map((file) => [file.name, file.__cmatRole, file.lastModified]), [
    ["Response.docx", "response", 1700000000000],
    ["Rubric.xlsx", "rubric", 1700000000000],
  ]);
  assert.deepEqual(received.texts, ["response text", "rubric text"]);
  assert.equal(received.task.modelProvider, "claude");
  assert.equal(received.task.sessionId, "s-1");
  assert.equal(received.task.filePassword, "pw");
});

test("agent errors keep the status and file-failure flags the UI relies on", async () => {
  const handler = createAgentRunHandler("intake", {
    env: ENV,
    runAgent: async () => {
      const err = new Error("PASSWORD_REQUIRED: file is encrypted");
      err.status = 422;
      err.allFilesFailed = true;
      throw err;
    },
  });
  await assert.rejects(
    callAgentApi("/api/intake", { payload: { messages: [] }, fetchImpl: routeFetch(handler) }),
    (err) => err.message === "PASSWORD_REQUIRED: file is encrypted" && err.status === 422 && err.allFilesFailed === true
  );
});

test("agent route rejects malformed requests and a stream that ends without a reply", async () => {
  const handler = createAgentRunHandler("qa", { env: ENV, runAgent: async () => "unused" });
  const form = new FormData();
  form.append("payload", "{not json");
  const bad = await handler(new Request("http://app.test/api/qa", { method: "POST", body: form }));
  assert.equal(bad.status, 400);

  const truncated = async () => new Response("data: {\"token\":\"partial\"}\n\n", { headers: { "content-type": "text/event-stream" } });
  await assert.rejects(callAgentApi("/api/qa", { fetchImpl: truncated }), /closed before a reply/);
});

test("server-side runs call FastAPI directly at CMAT_API_BASE_URL with the server API key", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), auth: new Headers(init.headers).get("authorization") });
    return new Response(JSON.stringify({ status: "ok" }), { headers: { "content-type": "application/json" } });
  };
  try {
    const handler = createAgentRunHandler("intake", {
      env: ENV,
      runAgent: async () => String((await checkBackendHealth()).online),
    });
    const reply = await callAgentApi("/api/intake", { payload: { messages: [] }, fetchImpl: routeFetch(handler) });
    assert.equal(reply, "true");
    assert.deepEqual(calls, [{ url: "http://backend.test:8000/health", auth: "Bearer server-secret" }]);
  } finally {
    globalThis.fetch = originalFetch;
    configureServerBackend(null);
  }
});
