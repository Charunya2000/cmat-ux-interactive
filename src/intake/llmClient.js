import { getIngestionApiUrl, isDirectBackendUrl } from "./config.js";
import { proxyPathFor } from "../../lib/backendRoutes.js";
import { getMarketMatchers } from "./routingData.js";

const STRING_FIELDS = [
  "client",
  "broker",
  "requestType",
  "planYear",
  "dueDate",
  "businessLine",
  "opportunityType",
  "product",
  "primaryWorkType",
  "networkAdequacyScope",
  "classificationConfidence",
  "questionCountRationale",
];
const LIST_FIELDS = ["responseAreas", "complianceTopics", "requiredAttachments", "missingInformation", "classificationEvidence", "evidence"];
const INT_FIELDS = ["literalQuestionMarks", "estimatedResponseItems", "questionVolume"];
const PRODUCT_PATTERN = /\b(fully insured|full insured|self[- ]funded|self[- ]insured|medical|dental|vision|hmo|ppo|aso|tpa|kpic|premium)\b/i;

function flattenStrings(value) {
  if (Array.isArray(value)) return value.flatMap(flattenStrings);
  if (value && typeof value === "object") return Object.values(value).flatMap(flattenStrings);
  return value == null ? [] : [String(value)];
}

function cleanList(value) {
  return flattenStrings(value)
    .flatMap((item) => item.split(/\s*(?:,|;|\||\/|\n|\r|\band\b)\s*/i))
    .map((item) => item.trim())
    .filter(Boolean);
}

function coerceString(value) {
  const parts = cleanList(value);
  return parts.length ? parts.join("; ") : "Not detected";
}

function normalizeExtractedMarkets(value) {
  return [...new Set(cleanList(value).flatMap((item) => {
    if (PRODUCT_PATTERN.test(item)) return [];
    const match = getMarketMatchers().find(([, pattern]) => pattern.test(item));
    return match ? [match[0]] : [];
  }))];
}

function normalizeExtractedProfile(profile = {}) {
  const normalized = { ...profile };
  const rawMarketValues = cleanList(profile.markets);
  const productFromMarket = rawMarketValues.find((item) => PRODUCT_PATTERN.test(item));
  normalized.markets = normalizeExtractedMarkets(profile.markets);
  STRING_FIELDS.forEach((field) => {
    normalized[field] = coerceString(normalized[field]);
  });
  if (productFromMarket && normalized.product === "Not detected") normalized.product = productFromMarket;
  LIST_FIELDS.forEach((field) => {
    normalized[field] = cleanList(normalized[field]);
  });
  INT_FIELDS.forEach((field) => {
    const value = Number(normalized[field]);
    normalized[field] = Number.isFinite(value) && value > 0 ? value : 0;
  });
  return normalized;
}
function requireIngestionUrl() {
  const base = getIngestionApiUrl();
  if (!base) throw new Error("CMAT backend URL is not configured");
  return base;
}

// Set only inside the Next.js server (agent routes): calls go straight to FastAPI with the server API key.
let serverBackend = null;

export function configureServerBackend(config = null) {
  const baseUrl = String(config?.baseUrl || "").trim().replace(/\/+$/, "");
  serverBackend = baseUrl ? { baseUrl, apiKey: String(config?.apiKey || "").trim() } : null;
}

/** Default: <origin>/api/<group>/<endpoint> via the Next.js proxy. A stored direct FastAPI URL is used as-is. */
function resolveApiEndpoint(endpointPath) {
  if (serverBackend) return `${serverBackend.baseUrl}${endpointPath}`;
  const base = requireIngestionUrl();
  if (isDirectBackendUrl(base)) {
    return base
      .replace(/\/extract-profile\/?$/, endpointPath)
      .replace(/\/extract\/?$/, endpointPath);
  }
  return `${base.replace(/\/+$/, "")}${proxyPathFor(endpointPath)}`;
}

function endpointCandidates(url) {
  const candidates = [url];
  try {
    const parsed = new URL(url);
    const portPart = parsed.port ? `:${parsed.port}` : "";
    if (parsed.hostname === "127.0.0.1") {
      candidates.push(`${parsed.protocol}//localhost${portPart}${parsed.pathname}${parsed.search}`);
    } else if (parsed.hostname === "localhost") {
      candidates.push(`${parsed.protocol}//127.0.0.1${portPart}${parsed.pathname}${parsed.search}`);
    }
  } catch {
    // Keep original URL only.
  }
  return [...new Set(candidates)];
}

function withServerAuth(url, options = {}) {
  if (!serverBackend?.apiKey || !String(url).startsWith(`${serverBackend.baseUrl}/`)) return options;
  const headers = new Headers(options.headers || {});
  headers.set("authorization", `Bearer ${serverBackend.apiKey}`);
  return { ...options, headers };
}

async function fetchWithFallback(url, options) {
  const requestOptions = withServerAuth(url, options);
  let lastError = null;
  for (const candidate of endpointCandidates(url)) {
    try {
      const response = await fetch(candidate, requestOptions);
      return response;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("Backend request failed (server unreachable)");
}

export async function checkBackendHealth() {
  if (!getIngestionApiUrl()) return { online: false, reason: "No backend URL configured", url: "" };
  const healthUrl = resolveApiEndpoint("/health");
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  // 10 s covers the first on-demand compile of the /api route under `next dev`; an unreachable backend still fails fast (502).
  const timer = controller ? setTimeout(() => controller.abort(), 10000) : null;
  try {
    const response = await fetchWithFallback(healthUrl, {
      method: "GET",
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response.ok) {
      return { online: false, reason: `${response.status} ${response.statusText}`, url: healthUrl };
    }
    const data = await response.json();
    return {
      online: data?.status === "ok",
      url: healthUrl,
      gptConfigured: Boolean(data?.gptConfigured),
      azureAnthropicConfigured: Boolean(data?.azureAnthropicConfigured),
      ocrConfigured: Boolean(data?.ocrConfigured),
      sharepointGraphConfigured: Boolean(data?.sharepointGraphConfigured),
      authRequired: Boolean(data?.authRequired),
      defaultProvider: data?.defaultProvider || "gpt",
    };
  } catch (err) {
    return {
      online: false,
      reason: err?.name === "AbortError" ? "Health check timed out" : String(err?.message || err || "Offline"),
      url: healthUrl,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 413/429 details are already user-facing ("Too many AI requests..."), so show them as-is.
const PLAIN_DETAIL_STATUSES = new Set([413, 429]);

async function buildResponseError(response, label) {
  let detail = "";
  try {
    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      const data = await response.json();
      detail = data?.detail || data?.error || "";
    } else {
      detail = (await response.text()).trim();
    }
  } catch {
    detail = "";
  }
  if (detail && typeof detail !== "string") detail = JSON.stringify(detail);
  const message = detail && PLAIN_DETAIL_STATUSES.has(response.status)
    ? detail
    : `${label} failed: ${detail || `${response.status} ${response.statusText}`}`;
  const err = new Error(message);
  err.status = response.status;
  err.detail = detail || "";
  return err;
}

// Client errors (auth, size, password, rate limit) would fail the same way on the non-stream endpoint.
function shouldRetryWithoutStream(err) {
  const status = Number(err?.status) || 0;
  return !(status >= 400 && status < 500);
}

export function isRateLimitError(err) {
  return Number(err?.status) === 429;
}

// Errors that must reach the user instead of silently falling back to local parsing.
export function isParserFatalError(err) {
  const status = Number(err?.status) || 0;
  return isParserPasswordError(err) || status === 413 || status === 429 || Boolean(err?.allFilesFailed);
}

function assertSomeFileParsed(data) {
  const errors = Array.isArray(data?.errors) ? data.errors.filter(Boolean) : [];
  if (!errors.length || String(data?.rawText || "").trim()) return;
  const first = errors[0];
  const err = new Error(typeof first === "string" ? first : String(first?.error || first?.message || "The file could not be read."));
  err.allFilesFailed = true;
  throw err;
}

export async function readSseAnswer(response, { errorLabel = "Stream API", onToken, onThinking } = {}) {
  if (!response.ok) throw await buildResponseError(response, errorLabel);

  const reader = response.body?.getReader?.();
  if (!reader) {
    const data = await response.json();
    return data.answer || data.text || "";
  }

  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let answer = "";
  let done = false;

  while (!done) {
    const { value, done: streamDone } = await reader.read();
    if (streamDone) break;
    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop() || "";

    for (const eventText of events) {
      const lines = eventText.split(/\r?\n/);
      const dataLines = lines
        .map((line) => line.trim())
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .filter(Boolean);
      if (!dataLines.length) continue;
      const dataText = dataLines.join("\n");
      if (dataText === "[DONE]") {
        done = true;
        break;
      }
      let payload;
      try {
        payload = JSON.parse(dataText);
      } catch {
        continue;
      }
      if (payload?.error) {
        throw new Error(String(payload.error));
      }
      if (typeof payload?.thinking === "string" && payload.thinking) {
        if (typeof onThinking === "function") onThinking(payload.thinking);
      }
      const token = String(payload?.token || "");
      if (token) {
        answer += token;
        if (typeof onToken === "function") onToken(token);
      }
      if (payload?.done) {
        done = true;
        break;
      }
    }
  }

  return answer;
}

export function isParserPasswordError(err) {
  return /\bPASSWORD_(?:REQUIRED|INVALID)\b/i.test(String(err?.message || err));
}

async function checkParserResponse(response, label) {
  if (!response.ok) throw await buildResponseError(response, label);
}

export async function extractWithIngestionApi({ rawText, fileNames, files, provider = "gpt", filePassword = "" }) {
  const ingestionUrl = resolveApiEndpoint("/extract-profile");
  const headers = {};
  let body;
  if (files?.length) {
    body = new FormData();
    files.forEach((file) => body.append("files", file, file.name));
    body.append("provider", provider);
    if (filePassword) body.append("password", filePassword);
  } else {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify({ rawText, fileNames, provider });
  }
  const response = await fetchWithFallback(ingestionUrl, { method: "POST", headers, body });
  if (!response.ok) {
    const err = await buildResponseError(response, "Ingestion API");
    // 422 on an upload means no file could be read; show the parse error instead of guessing from placeholder text.
    if (err.status === 422 && files?.length && !isParserPasswordError(err)) {
      err.message = err.detail || "The uploaded files could not be read.";
      err.allFilesFailed = true;
    }
    throw err;
  }
  const data = await response.json();
  if (files?.length) assertSomeFileParsed(data);
  const profile = normalizeExtractedProfile(data.profile || data);
  return {
    ...profile,
    rawText: data.rawText || rawText,
    fileNames: data.fileNames || fileNames,
    parserErrors: data.errors || [],
    parserWarnings: data.warnings || [],
    attachments: data.attachments || [],
    unresolvedLinks: data.unresolvedLinks || [],
  };
}

export async function answerCustomIntakeQuestion({ question, profile, complexity, risks, recommendation, messages = [], provider = "gpt", onToken = null, onThinking = null }) {
  const chatUrl = resolveApiEndpoint("/chat");
  const streamUrl = resolveApiEndpoint("/chat-stream");
  const payload = {
    question,
    profile,
    complexity,
    risks,
    recommendation,
    conversationHistory: messages.slice(-8).map((m) => ({ role: m.role, content: m.content })),
    rawText: profile.rawText || "",
    provider,
  };

  if (typeof onToken === "function") {
    try {
      const streamResponse = await fetchWithFallback(streamUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "text/event-stream",
        },
        body: JSON.stringify(payload),
      });
      const streamed = await readSseAnswer(streamResponse, { errorLabel: "Intake stream API", onToken, onThinking });
      if (streamed) return streamed;
    } catch (err) {
      if (!shouldRetryWithoutStream(err)) throw err;
      console.warn("Intake streaming unavailable; using non-stream response", err);
    }
  }

  const response = await fetchWithFallback(chatUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  await checkParserResponse(response, "Chat API");
  const data = await response.json();
  return data.answer || data.text || "";
}

export async function parseFilesWithBackend({ files, filePassword = "" }) {
  const extractUrl = resolveApiEndpoint("/extract");
  const body = new FormData();
  files.forEach((file) => body.append("files", file, file.name));
  if (String(filePassword || "")) {
    body.append("password", String(filePassword));
  }
  const response = await fetchWithFallback(extractUrl, {
    method: "POST",
    body,
  });
  await checkParserResponse(response, "Parser API");
  const data = await response.json();
  assertSomeFileParsed(data);
  return data;
}

export async function answerCustomQaQuestion({
  question,
  qaReview,
  rawText,
  provider = "gpt",
  conversationHistory = [],
  onToken = null,
  onThinking = null,
}) {
  const qaUrl = resolveApiEndpoint("/qa-chat");
  const qaStreamUrl = resolveApiEndpoint("/qa-chat-stream");
  const payload = {
    question,
    qaReview: qaReview ?? {},
    rawText: rawText ?? "",
    provider,
    conversationHistory: Array.isArray(conversationHistory) ? conversationHistory : [],
  };

  if (typeof onToken === "function") {
    try {
      const streamResponse = await fetchWithFallback(qaStreamUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "text/event-stream",
        },
        body: JSON.stringify(payload),
      });
      const streamed = await readSseAnswer(streamResponse, { errorLabel: "QA stream API", onToken, onThinking });
      if (streamed) return streamed;
    } catch (err) {
      if (!shouldRetryWithoutStream(err)) throw err;
      console.warn("QA streaming unavailable; using non-stream response", err);
    }
  }

  const response = await fetchWithFallback(qaUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  await checkParserResponse(response, "QA chat API");
  const data = await response.json();
  return data.answer || data.text || "";
}

export async function compareQaReviews({
  question,
  preQaReview = "",
  currentReview = "",
  preQaResponse = "",
  currentResponse = "",
}) {
  const url = resolveApiEndpoint("/compare");
  const response = await fetchWithFallback(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      question,
      preQaReview: preQaReview || "",
      currentReview: currentReview || "",
      preQaResponse: preQaResponse || "",
      currentResponse: currentResponse || "",
    }),
  });
  await checkParserResponse(response, "Compare API");
  return response.json();
}

export async function loadQaSessions({ requireSuccess = false } = {}) {
  if (!getIngestionApiUrl() && !requireSuccess) return {};
  const url = resolveApiEndpoint("/qa-sessions");
  try {
    const response = await fetchWithFallback(url, {
      method: "GET",
    });
    await checkParserResponse(response, "QA history");
    return await response.json();
  } catch (err) {
    if (requireSuccess) throw err;
    return {};
  }
}

export async function saveQaSession({ filename, sessionData }) {
  const url = resolveApiEndpoint("/qa-sessions");
  const response = await fetchWithFallback(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ [filename]: sessionData }),
  });
  await checkParserResponse(response, "QA save");
}

export async function deleteQaSession(filename) {
  if (!getIngestionApiUrl() || !filename) return false;
  const baseUrl = resolveApiEndpoint("/qa-sessions");
  const url = `${baseUrl}/${encodeURIComponent(filename)}`;
  try {
    const response = await fetchWithFallback(url, {
      method: "DELETE",
    });
    if (!response.ok) throw new Error(`Delete QA session API failed: ${response.status} ${response.statusText}`);
    const data = await response.json();
    return Boolean(data?.deleted);
  } catch (err) {
    console.warn("[deleteQaSession] failed:", err);
    throw err;
  }
}

export async function addWordComments({ file, comments }) {
  const url = resolveApiEndpoint("/add-word-comments");
  const body = new FormData();
  body.append("file", file, file.name);
  body.append("comments", JSON.stringify(comments));
  const response = await fetchWithFallback(url, {
    method: "POST",
    body,
  });
  if (!response.ok) throw new Error(`Add comments API failed: ${response.status} ${response.statusText}`);
  return response.blob();
}

export async function answerCustomScoringQuestion({
  question,
  scoringReview,
  rawText,
  provider = "gpt",
  sessionId = "",
  conversationHistory = [],
  contextSummary = "",
  onToken = null,
  onThinking = null,
}) {
  const scoreUrl = resolveApiEndpoint("/score-chat");
  const scoreStreamUrl = resolveApiEndpoint("/score-chat-stream");
  const payload = {
    question,
    scoringReview: scoringReview ?? {},
    rawText: rawText ?? "",
    provider,
    sessionId: sessionId || "",
    conversationHistory: Array.isArray(conversationHistory) ? conversationHistory : [],
    contextSummary: contextSummary || "",
  };

  if (typeof onToken === "function") {
    try {
      const streamResponse = await fetchWithFallback(scoreStreamUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "text/event-stream",
        },
        body: JSON.stringify(payload),
      });
      const streamed = await readSseAnswer(streamResponse, { errorLabel: "Score stream API", onToken, onThinking });
      if (streamed) return streamed;
    } catch (err) {
      if (!shouldRetryWithoutStream(err)) throw err;
      console.warn("Scoring streaming unavailable; using non-stream response", err);
    }
  }

  const response = await fetchWithFallback(scoreUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  await checkParserResponse(response, "Score chat API");
  const data = await response.json();
  return data.answer || data.text || "";
}

export async function scoreDimensionsWithLLM({ rawText, fileNames = [], provider = "gpt", sessionId = "" }) {
  const url = resolveApiEndpoint("/score-dimensions");
  const response = await fetchWithFallback(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rawText: rawText ?? "", fileNames, provider, sessionId: sessionId || "" }),
  });
  await checkParserResponse(response, "Score dimensions API");
  return response.json();
}

export async function scoreWithRubricLLM({
  responseText,
  rubricText,
  fileNames = [],
  rubricFileName = "",
  provider = "gpt",
  sessionId = "",
  rubricGuideId = "",
  rubricGuideApprovalHash = "",
}) {
  const url = resolveApiEndpoint("/score-with-rubric");
  const response = await fetchWithFallback(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      responseText: responseText ?? "",
      rubricText: rubricText ?? "",
      fileNames,
      rubricFileName,
      provider,
      sessionId: sessionId || "",
      rubricGuideId,
      rubricGuideApprovalHash,
    }),
  });
  await checkParserResponse(response, "Score with rubric API");
  return response.json();
}

export async function getRubricGuide({ rubricText, provider = "gpt" }) {
  const response = await fetchWithFallback(resolveApiEndpoint("/rubric-guide"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ rubricText: rubricText || "", provider }),
  });
  await checkParserResponse(response, "Prepare rubric guide API");
  return response.json();
}

export async function approveRubricGuide({ guideId, selectedSuggestions = [] }) {
  const response = await fetchWithFallback(resolveApiEndpoint("/rubric-guide/approve"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ guideId, selectedSuggestions }),
  });
  await checkParserResponse(response, "Approve rubric guide API");
  return response.json();
}

export async function generateSmartSessionTitle({
  agentKey = "intake",
  userMessage = "",
  assistantReply = "",
  fileNames = [],
}) {
  if (!getIngestionApiUrl()) return "";
  const url = resolveApiEndpoint("/generate-title");
  try {
    const response = await fetchWithFallback(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        agentKey,
        userMessage: String(userMessage || "").slice(0, 400),
        assistantReply: String(assistantReply || "").slice(0, 900),
        fileNames: (fileNames || []).slice(0, 4),
      }),
    });
    if (!response.ok) return "";
    const data = await response.json();
    return String(data?.title || "").trim();
  } catch {
    return "";
  }
}

export async function loadBackendRoster() {
  const url = resolveApiEndpoint("/roster");
  try {
    const response = await fetchWithFallback(url, {
      method: "GET",
    });
    if (!response.ok) return { custom: false };
    return response.json();
  } catch {
    return { custom: false };
  }
}

export async function uploadRosterWorkbook(file) {
  const url = resolveApiEndpoint("/roster/upload-xlsx");
  const form = new FormData();
  form.append("file", file, file.name);
  const response = await fetchWithFallback(url, {
    method: "POST",
    body: form,
  });
  if (!response.ok) {
    let detail = "";
    try {
      const errBody = await response.json();
      detail = errBody?.detail || "";
    } catch { /* ignore */ }
    throw new Error(detail || `Roster upload failed: ${response.status}`);
  }
  return response.json();
}

export async function resetBackendRoster() {
  const url = resolveApiEndpoint("/roster");
  const response = await fetchWithFallback(url, {
    method: "DELETE",
  });
  if (!response.ok) throw new Error(`Roster reset failed: ${response.status}`);
  return response.json();
}

function authHeaders(extra = {}) {
  return { ...extra };
}

async function referenceDataRequest(path, { method = "GET", body, label, timeoutMs = 20000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const isForm = typeof FormData !== "undefined" && body instanceof FormData;
    const response = await fetchWithFallback(resolveApiEndpoint(path), {
      method,
      headers: authHeaders(body && !isForm ? { "Content-Type": "application/json" } : {}),
      body: body == null ? undefined : isForm ? body : JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      let detail = "";
      try {
        detail = (await response.json())?.detail || "";
      } catch { /* ignore */ }
      throw new Error(typeof detail === "string" && detail ? detail : `${label} failed: ${response.status}`);
    }
    return response.json();
  } catch (err) {
    if (err?.name === "AbortError") throw new Error(`${label} timed out`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function workbookForm(file) {
  const form = new FormData();
  form.append("file", file, file.name);
  return form;
}

export function loadReferenceDataStatus() {
  return referenceDataRequest("/reference-data/status", { label: "Reference data status" });
}

export function syncReferenceData() {
  return referenceDataRequest("/reference-data/sync", { method: "POST", label: "SharePoint sync", timeoutMs: 120000 });
}

export function loadBackendRouting() {
  return referenceDataRequest("/routing", { label: "Routing rules" });
}

export function uploadRoutingWorkbook(file) {
  return referenceDataRequest("/routing/upload-xlsx", { method: "POST", body: workbookForm(file), label: "Routing upload", timeoutMs: 60000 });
}

export function resetBackendRouting() {
  return referenceDataRequest("/routing", { method: "DELETE", label: "Routing reset" });
}

export function matchBobAssignment(profile = {}) {
  const markets = Array.isArray(profile.markets) ? profile.markets : [profile.markets].filter(Boolean);
  return referenceDataRequest("/bob/match", {
    method: "POST",
    label: "Book of Business match",
    timeoutMs: 15000,
    body: {
      client: String(profile.client || ""),
      requestType: String(profile.requestType || ""),
      opportunityType: String(profile.opportunityType || ""),
      businessLine: String(profile.businessLine || ""),
      markets: markets.map(String),
    },
  });
}

export function uploadBobWorkbook(file) {
  return referenceDataRequest("/bob/upload-xlsx", { method: "POST", body: workbookForm(file), label: "Book of Business upload", timeoutMs: 60000 });
}

export function resetBackendBob() {
  return referenceDataRequest("/bob", { method: "DELETE", label: "Book of Business reset" });
}