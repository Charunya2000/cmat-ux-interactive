/**
 * callAgentApi.js
 * Browser side of the agent routes: posts one agent turn to /api/<intake|qa|scoring> (see
 * lib/agentRunRoute.js for the request/response format) and reads the server-sent events.
 */

import { HOME_ROUTE, routeForAgent } from "./agentRoutes.js";

/** "/api/intake", "/api/qa" or "/api/scoring" for an agent key. */
export function agentApiPath(agentKey) {
  const route = routeForAgent(agentKey);
  if (route === HOME_ROUTE) throw new Error(`Unknown agent "${agentKey}"`);
  return `/api${route}`;
}

function agentError(message, fields = {}) {
  const err = new Error(message || "The agent run failed");
  if (fields.status) err.status = fields.status;
  if (fields.allFilesFailed) err.allFilesFailed = true;
  if (fields.code) err.code = fields.code;
  return err;
}

async function responseError(response) {
  let detail = "";
  try {
    const text = (await response.text()).trim();
    try {
      const data = JSON.parse(text);
      detail = typeof data?.detail === "string" ? data.detail : data?.error || text;
    } catch {
      detail = text;
    }
  } catch { /* no body */ }
  return agentError(`Agent API ${response.status}: ${detail || response.statusText || "request failed"}`, { status: response.status });
}

/** Reads the agent SSE stream, calling the callbacks as events arrive. Resolves to the final reply. */
export async function readAgentStream(response, { onToken, onThinking, onProgress } = {}) {
  const reader = response.body?.getReader?.();
  if (!reader) throw agentError("The agent response could not be read");
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let reply = null;

  const handle = (event) => {
    if (event.error) throw agentError(String(event.error), event);
    if (typeof event.token === "string" && event.token) onToken?.(event.token);
    if (typeof event.thinking === "string" && event.thinking) onThinking?.(event.thinking);
    if (typeof event.progress === "string" && event.progress) onProgress?.(event.progress);
    if (event.done) reply = typeof event.reply === "string" ? event.reply : String(event.reply ?? "");
  };

  const consume = (chunk) => {
    const data = chunk
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    if (!data || data === "[DONE]") return;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    if (event && typeof event === "object") handle(event);
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split(/\r?\n\r?\n/);
      buffer = chunks.pop() || "";
      chunks.forEach(consume);
    }
    buffer += decoder.decode();
    if (buffer.trim()) consume(buffer);
  } catch (err) {
    reader.cancel?.().catch?.(() => {});
    throw err;
  }

  if (reply === null) throw agentError("The connection to the agent closed before a reply arrived. Please try again.");
  return reply;
}

/**
 * Posts files + a JSON payload to an agent route and returns the final reply.
 * Files may carry a `__cmatRole` tag (packet, companion, rubric, response, ...); it is sent in payload.files.
 */
export async function callAgentApi(apiPath, { files = [], payload = {}, onToken, onThinking, onProgress, signal, fetchImpl } = {}) {
  const fileList = Array.from(files || []);
  const form = new FormData();
  form.append("payload", JSON.stringify({
    ...payload,
    files: fileList.map((file) => ({ role: file?.__cmatRole || "", lastModified: file?.lastModified || 0 })),
  }));
  fileList.forEach((file) => form.append("files", file, file.name));

  const response = await (fetchImpl || fetch)(apiPath, {
    method: "POST",
    body: form,
    headers: { accept: "text/event-stream" },
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw await responseError(response);
  return readAgentStream(response, { onToken, onThinking, onProgress });
}
