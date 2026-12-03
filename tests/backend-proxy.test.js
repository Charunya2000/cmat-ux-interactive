import assert from "node:assert/strict";
import test from "node:test";

import { createBackendProxy, proxyBackendRequest } from "../lib/backendProxy.js";
import { backendBaseUrlFromEnv, backendGroupFor, proxyPathFor } from "../lib/backendRoutes.js";
import { agentKeyFromPath } from "../lib/agentRoutes.js";

const ENV = { CMAT_API_BASE_URL: "http://backend.test:8000/", CMAT_API_KEY: "server-secret" };

function recordingFetch(response = new Response("{}", { headers: { "content-type": "application/json" } })) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return typeof response === "function" ? response(url, init) : response;
  };
  return { calls, fetchImpl };
}

test("backend endpoints map to their agent proxy group", () => {
  assert.equal(proxyPathFor("/extract-profile"), "/intake/extract-profile");
  assert.equal(proxyPathFor("/qa-sessions/Draft%201.docx"), "/qa/qa-sessions/Draft%201.docx");
  assert.equal(proxyPathFor("/rubric-guide/approve"), "/scoring/rubric-guide/approve");
  assert.equal(proxyPathFor("/health?x=1"), "/shared/health?x=1");
  assert.equal(backendGroupFor("/debug-docx"), null);
  assert.throws(() => proxyPathFor("/debug-docx"), /not exposed/);
});

test("agent pages resolve from the URL", () => {
  assert.equal(agentKeyFromPath("/"), null);
  assert.equal(agentKeyFromPath("/intake"), "intake");
  assert.equal(agentKeyFromPath("/QA/"), "qa");
  assert.equal(agentKeyFromPath("/scoring"), "score");
  assert.equal(agentKeyFromPath("/scoringx"), null);
});

test("proxy rejects endpoints outside its group and unsafe paths without calling the backend", async () => {
  const { calls, fetchImpl } = recordingFetch();
  const options = { env: ENV, fetch: fetchImpl };
  for (const [group, segments] of [["qa", ["roster"]], ["intake", ["debug-docx"]], ["qa", ["qa-sessions", ".."]], ["shared", []]]) {
    const response = await proxyBackendRequest(group, new Request("http://app.test/api/x"), segments, options);
    assert.equal(response.status, 404, `${group}/${segments.join("/")}`);
  }
  assert.equal(calls.length, 0);
});

test("proxy forwards method, body and query, and swaps client auth for the server API key", async () => {
  const { calls, fetchImpl } = recordingFetch(new Response(null, { status: 204 }));
  const { DELETE, POST } = createBackendProxy("qa", { env: ENV, fetch: fetchImpl });

  const post = await POST(new Request("http://app.test/api/qa/qa-chat?trace=1", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer browser-value", cookie: "session=1" },
    body: JSON.stringify({ question: "hi" }),
  }), { params: Promise.resolve({ path: ["qa-chat"] }) });
  assert.equal(post.status, 204);

  await DELETE(new Request("http://app.test/api/qa/qa-sessions/My%20Draft.docx", { method: "DELETE" }), {
    params: Promise.resolve({ path: ["qa-sessions", "My Draft.docx"] }),
  });

  assert.equal(calls[0].url, "http://backend.test:8000/qa-chat?trace=1");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(new TextDecoder().decode(calls[0].init.body), '{"question":"hi"}');
  assert.equal(calls[0].init.headers.get("authorization"), "Bearer server-secret");
  assert.equal(calls[0].init.headers.get("content-type"), "application/json");
  assert.equal(calls[0].init.headers.get("cookie"), null);
  assert.equal(calls[1].url, "http://backend.test:8000/qa-sessions/My%20Draft.docx");
  assert.equal(calls[1].init.body, undefined);
});

test("proxy streams event-stream responses through and reports an unreachable backend", async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: one\n\n"));
      controller.enqueue(new TextEncoder().encode("data: two\n\n"));
      controller.close();
    },
  });
  const { fetchImpl } = recordingFetch(new Response(stream, { headers: { "content-type": "text/event-stream" } }));
  const streamed = await proxyBackendRequest("scoring", new Request("http://app.test/api/scoring/score-chat-stream", {
    method: "POST",
    body: "{}",
  }), ["score-chat-stream"], { env: ENV, fetch: fetchImpl });
  assert.equal(streamed.headers.get("content-type"), "text/event-stream");
  assert.equal(streamed.headers.get("x-accel-buffering"), "no");
  assert.equal(await streamed.text(), "data: one\n\ndata: two\n\n");

  const failing = async () => { throw new Error("ECONNREFUSED"); };
  const offline = await proxyBackendRequest("shared", new Request("http://app.test/api/shared/health"), ["health"], {
    env: {},
    fetch: failing,
  });
  assert.equal(offline.status, 502);
  assert.match((await offline.json()).detail, /ECONNREFUSED.*CMAT_API_BASE_URL/);
});

test("backend URL prefers CMAT_API_BASE_URL and still accepts PYTHON_API_URL", () => {
  assert.equal(backendBaseUrlFromEnv({ CMAT_API_BASE_URL: "https://new.test/", PYTHON_API_URL: "https://old.test" }), "https://new.test");
  assert.equal(backendBaseUrlFromEnv({ PYTHON_API_URL: " https://old.test// " }), "https://old.test");
  assert.equal(backendBaseUrlFromEnv({}), "http://127.0.0.1:8000");
});
