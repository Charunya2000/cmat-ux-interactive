/**
 * agentRunRoute.js
 * Server-only POST handler shared by app/api/<intake|qa|scoring>/route.js. The agent's task runner
 * (src/agentRunners.js) runs on the Next.js server and calls FastAPI directly at CMAT_API_BASE_URL
 * with CMAT_API_KEY, so neither reaches the browser.
 *
 * Request (multipart/form-data, sent by lib/callAgentApi.js):
 *   payload  JSON { messages, modelProvider, sessionId, ruleConfig, filePassword, files: [{ role, lastModified }] }
 *   files    the uploaded files, in the same order as payload.files
 * Response (text/event-stream), one JSON object per `data:` line, then `data: [DONE]`:
 *   { token } | { thinking } | { progress } | { done: true, reply } | { error, status?, allFilesFailed?, code? }
 */

import { backendBaseUrlFromEnv } from "./backendRoutes.js";
import { configureServerBackend } from "../src/intake/llmClient.js";
import { runAgentOnServer } from "../src/agentRunners.js";

const HEARTBEAT_MS = 15000;
const MAX_MESSAGES = 200;
const MAX_MESSAGE_CHARS = 200000;
const MAX_FILES = 25;
const FILE_ROLE_PATTERN = /^[a-z][a-z-]{0,19}$/;

function jsonError(status, detail) {
  return new Response(JSON.stringify({ detail }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function cleanString(value, maxLength) {
  return typeof value === "string" ? value.slice(0, maxLength) : "";
}

function sanitizeMessages(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((message) => message && typeof message === "object" && (message.role === "user" || message.role === "assistant"))
    .slice(-MAX_MESSAGES)
    .map((message) => ({
      role: message.role,
      content: typeof message.content === "string" ? message.content.slice(0, MAX_MESSAGE_CHARS) : "",
      ...(message.hidden ? { hidden: true } : {}),
    }));
}

function isUploadedFile(value) {
  return Boolean(value) && typeof value === "object" && typeof value.arrayBuffer === "function" && typeof value.name === "string";
}

function toRunnerFile(upload, meta = {}) {
  const lastModified = Number(meta?.lastModified);
  const file = new File([upload], upload.name, {
    type: upload.type || "",
    ...(Number.isFinite(lastModified) && lastModified > 0 ? { lastModified } : {}),
  });
  const role = cleanString(meta?.role, 20);
  if (FILE_ROLE_PATTERN.test(role)) file.__cmatRole = role;
  return file;
}

/** Parses and validates the multipart request. Returns { task } or { error: Response }. */
export async function readAgentRunRequest(request) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return { error: jsonError(400, "Expected multipart/form-data with a payload field") };
  }
  let payload;
  try {
    payload = JSON.parse(String(form.get("payload") || "{}"));
  } catch {
    return { error: jsonError(400, "payload must be JSON") };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { error: jsonError(400, "payload must be a JSON object") };
  }
  const uploads = form.getAll("files").filter(isUploadedFile);
  if (uploads.length > MAX_FILES) return { error: jsonError(413, `Too many files (max ${MAX_FILES})`) };
  const fileMeta = Array.isArray(payload.files) ? payload.files : [];
  const ruleConfig = payload.ruleConfig && typeof payload.ruleConfig === "object" && !Array.isArray(payload.ruleConfig)
    ? payload.ruleConfig
    : null;
  return {
    task: {
      messages: sanitizeMessages(payload.messages),
      files: uploads.map((upload, index) => toRunnerFile(upload, fileMeta[index])),
      modelProvider: cleanString(payload.modelProvider, 40) || "gpt",
      sessionId: cleanString(payload.sessionId, 200),
      ruleConfig,
      filePassword: cleanString(payload.filePassword, 512),
    },
  };
}

function errorEvent(err) {
  const event = { error: String(err?.message || err || "The agent run failed") };
  const status = Number(err?.status);
  if (Number.isInteger(status) && status > 0) event.status = status;
  if (err?.allFilesFailed) event.allFilesFailed = true;
  if (typeof err?.code === "string") event.code = err.code;
  return event;
}

/** Runs the agent and streams its callbacks and final reply as server-sent events. */
export function streamAgentRun(agentKey, task, { runAgent = runAgentOnServer, signal } = {}) {
  const encoder = new TextEncoder();
  let closed = false;
  let heartbeat = null;

  const stream = new ReadableStream({
    async start(controller) {
      const write = (text) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          closed = true;
        }
      };
      const send = (event) => write(`data: ${JSON.stringify(event)}\n\n`);
      const textCallback = (key) => (value) => {
        const text = String(value ?? "");
        if (text) send({ [key]: text });
      };
      signal?.addEventListener?.("abort", () => { closed = true; }, { once: true });
      // SSE comments keep idle proxies from closing the connection during long LLM calls.
      heartbeat = setInterval(() => write(": keep-alive\n\n"), HEARTBEAT_MS);

      try {
        const reply = await runAgent(agentKey, {
          ...task,
          onToken: textCallback("token"),
          onThinking: textCallback("thinking"),
          onProgress: textCallback("progress"),
        });
        send({ done: true, reply: typeof reply === "string" ? reply : String(reply ?? "") });
      } catch (err) {
        const event = errorEvent(err);
        if (!event.status || event.status >= 500) console.error(`[CMAT] ${agentKey} agent run failed:`, err);
        send(event);
      } finally {
        clearInterval(heartbeat);
        write("data: [DONE]\n\n");
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch { /* already closed */ }
        }
      }
    },
    cancel() {
      closed = true;
      clearInterval(heartbeat);
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  });
}

/** Builds the POST export for one agent's route.js. */
export function createAgentRunHandler(agentKey, options = {}) {
  return async function POST(request) {
    const env = options.env || process.env;
    const { task, error } = await readAgentRunRequest(request);
    if (error) return error;
    configureServerBackend({ baseUrl: backendBaseUrlFromEnv(env), apiKey: env.CMAT_API_KEY });
    return streamAgentRun(agentKey, task, { runAgent: options.runAgent, signal: request.signal });
  };
}
