/**
 * backendRoutes.js
 * Allowlist of FastAPI endpoints exposed through the Next.js proxy, grouped by agent.
 * Browser calls go to /api/<group>/<endpoint> (app/api/<group>/[...path]/route.js), which forwards
 * them to CMAT_API_BASE_URL/<endpoint>. Anything not listed here is rejected by the proxy with 404.
 */

export const DEFAULT_PYTHON_API_URL = "http://127.0.0.1:8000";

/** Server-side FastAPI base URL: CMAT_API_BASE_URL, then the older PYTHON_API_URL name, then localhost. */
export function backendBaseUrlFromEnv(env = {}) {
  const raw = env.CMAT_API_BASE_URL || env.PYTHON_API_URL || DEFAULT_PYTHON_API_URL;
  return String(raw).trim().replace(/\/+$/, "");
}

export const BACKEND_ROUTE_GROUPS = Object.freeze({
  intake: Object.freeze([
    "/extract-profile",
    "/roster",
    "/roster/upload-xlsx",
    "/reference-data/status",
    "/reference-data/sync",
    "/routing",
    "/routing/upload-xlsx",
    "/bob",
    "/bob/match",
    "/bob/upload-xlsx",
  ]),
  qa: Object.freeze([
    "/qa-chat",
    "/qa-chat-stream",
    "/extract-qa-items",
    "/compare",
    "/add-word-comments",
    "/qa-sessions",
    "/qa-sessions/*",
  ]),
  scoring: Object.freeze([
    "/score-chat",
    "/score-chat-stream",
    "/score-dimensions",
    "/rubric-guide",
    "/rubric-guide/approve",
    "/score-with-rubric",
    "/scoring-examples",
    "/scoring-examples/label",
  ]),
  shared: Object.freeze([
    "/extract",
    "/chat",
    "/chat-stream",
    "/generate-title",
    "/health",
  ]),
});

function matchesPattern(pattern, path) {
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -1);
    return path.startsWith(prefix) && path.length > prefix.length;
  }
  return path === pattern;
}

function stripQuery(path) {
  return String(path || "").split(/[?#]/)[0];
}

/** True when `path` (e.g. "/roster") is an allowed endpoint for the given proxy group. */
export function isAllowedBackendPath(group, path) {
  const patterns = BACKEND_ROUTE_GROUPS[group];
  if (!patterns) return false;
  const clean = stripQuery(path);
  return patterns.some((pattern) => matchesPattern(pattern, clean));
}

/** Proxy group that serves a backend endpoint, or null when the endpoint is not exposed. */
export function backendGroupFor(path) {
  const clean = stripQuery(path);
  const entry = Object.keys(BACKEND_ROUTE_GROUPS).find((group) => isAllowedBackendPath(group, clean));
  return entry || null;
}

/** Maps a backend endpoint ("/roster?x=1") to its proxy path ("/intake/roster?x=1"), relative to /api. */
export function proxyPathFor(path) {
  const group = backendGroupFor(path);
  if (!group) throw new Error(`Backend endpoint ${stripQuery(path)} is not exposed through the CMAT API proxy`);
  return `/${group}${path}`;
}
