/**
 * backendProxy.js
 * Server-only pass-through from the Next.js route handlers (app/api/<group>/[...path]/route.js)
 * to the Python FastAPI backend. The backend URL and API key stay on the server:
 *   CMAT_API_BASE_URL  base URL of FastAPI (PYTHON_API_URL is accepted as a fallback; default http://127.0.0.1:8000)
 *   CMAT_API_KEY       sent as "Authorization: Bearer <key>" when set (must match the backend's CMAT_API_KEY)
 * Response bodies are streamed through unchanged, so SSE endpoints (/qa-chat-stream, ...) keep streaming.
 */

import { DEFAULT_PYTHON_API_URL, backendBaseUrlFromEnv, isAllowedBackendPath } from "./backendRoutes.js";

export { DEFAULT_PYTHON_API_URL };

const FORWARDED_REQUEST_HEADERS = ["content-type", "accept", "accept-language", "x-request-id"];
const FORWARDED_RESPONSE_HEADERS = ["content-type", "content-disposition", "cache-control", "x-request-id"];

function jsonError(status, detail) {
  return new Response(JSON.stringify({ detail }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function backendBaseUrl(env) {
  return backendBaseUrlFromEnv(env);
}

function buildUpstreamHeaders(request, env) {
  const headers = new Headers();
  FORWARDED_REQUEST_HEADERS.forEach((name) => {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  });
  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor) headers.set("x-forwarded-for", forwardedFor);
  const apiKey = String(env.CMAT_API_KEY || "").trim();
  if (apiKey) headers.set("authorization", `Bearer ${apiKey}`);
  return headers;
}

function buildResponseHeaders(upstream) {
  const headers = new Headers();
  FORWARDED_RESPONSE_HEADERS.forEach((name) => {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  });
  if (String(headers.get("content-type") || "").includes("text/event-stream")) {
    headers.set("cache-control", "no-cache, no-transform");
    headers.set("x-accel-buffering", "no");
  }
  return headers;
}

/** Returns the decoded backend path ("/qa-sessions/My File.docx") or null when the segments are unsafe. */
export function backendPathFromSegments(segments) {
  const parts = Array.isArray(segments) ? segments : [segments];
  if (!parts.length) return null;
  if (parts.some((part) => typeof part !== "string" || !part || part === "." || part === ".." || /[\\\0]/.test(part))) {
    return null;
  }
  return `/${parts.join("/")}`;
}

export async function proxyBackendRequest(group, request, segments, options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetch || fetch;
  const backendPath = backendPathFromSegments(segments);
  if (!backendPath || !isAllowedBackendPath(group, backendPath)) {
    return jsonError(404, "Not found");
  }

  const incoming = new URL(request.url);
  const encodedPath = backendPath.split("/").map((part) => encodeURIComponent(part)).join("/");
  const target = new URL(`${backendBaseUrl(env)}${encodedPath}${incoming.search}`);

  const method = request.method.toUpperCase();
  const init = {
    method,
    headers: buildUpstreamHeaders(request, env),
    cache: "no-store",
    redirect: "manual",
    signal: request.signal,
  };
  if (method !== "GET" && method !== "HEAD") {
    const body = await request.arrayBuffer();
    if (body.byteLength) init.body = body;
  }

  let upstream;
  try {
    upstream = await fetchImpl(target, init);
  } catch (err) {
    if (request.signal?.aborted) return new Response(null, { status: 499 });
    return jsonError(502, `CMAT backend is unreachable (${err?.message || "request failed"}). Check CMAT_API_BASE_URL.`);
  }

  return new Response(method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: buildResponseHeaders(upstream),
  });
}

/** Builds the GET/POST/PUT/PATCH/DELETE exports for one route.js file. */
export function createBackendProxy(group, options = {}) {
  const handler = async (request, context) => {
    const params = await context?.params;
    return proxyBackendRequest(group, request, params?.path || [], options);
  };
  return { GET: handler, POST: handler, PUT: handler, PATCH: handler, DELETE: handler };
}
