// Tracks whether the assignment reference data (roster, routing rules, Book of
// Business) is live production data or the bundled development sample, and
// enforces the "live data required" gate in production.
import { loadBackendRoster, loadBackendRouting, loadReferenceDataStatus, matchBobAssignment } from "./llmClient.js";
import { clearRuntimeRosterOverride, getRuntimeRosterOverride, setRuntimeRosterOverride } from "./referenceData.js";
import { getActiveRoutes, getLiveRouting, routesAreLive, setLiveRoutes } from "./routingData.js";

const BOB_CACHE_LIMIT = 50;

let status = null;
let reachable = false;
let lastError = "";
const listeners = new Set();
const bobCache = new Map();

export function liveDataRequired() {
  return process.env.NEXT_PUBLIC_CMAT_REQUIRE_LIVE_DATA === "true" || Boolean(status?.requireLiveData);
}

export function setLiveDataStatus(next = null, { online = Boolean(next), error = "" } = {}) {
  status = next && typeof next === "object" ? next : null;
  reachable = online;
  lastError = error;
  bobCache.clear();
  emit();
}

export function getLiveDataStatus() {
  return status;
}

export function subscribeLiveData(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit() {
  const snapshot = getLiveDataSnapshot();
  listeners.forEach((listener) => {
    try {
      listener(snapshot);
    } catch { /* ignore listener errors */ }
  });
}

// Live only when the server reports a live roster and this browser has it loaded.
function rosterIsLive() {
  return Boolean(status?.roster?.live && getRuntimeRosterOverride());
}

export function getLiveDataSnapshot() {
  const rosterOverride = getRuntimeRosterOverride();
  const routing = getLiveRouting();
  const rosterLive = rosterIsLive();
  const bobLive = Boolean(status?.bob?.live);
  return {
    required: liveDataRequired(),
    reachable,
    error: lastError,
    roster: {
      live: rosterLive,
      source: rosterLive ? status.roster.source || rosterOverride?.source || "custom" : "sample",
      updatedAt: rosterLive ? status.roster.updatedAt || rosterOverride?.updatedAt || null : null,
      pcCount: status?.roster?.pcCount ?? null,
      qaCount: status?.roster?.qaCount ?? null,
    },
    routing: {
      live: routesAreLive(),
      source: routing?.source || "sample",
      updatedAt: routing?.updatedAt || null,
      count: getActiveRoutes().length,
    },
    bob: {
      live: bobLive,
      source: bobLive ? status.bob.source || "custom" : "sample",
      updatedAt: bobLive ? status.bob.updatedAt || null : null,
      count: status?.bob?.count ?? null,
    },
    sharepoint: status?.sharepoint || null,
    gate: liveDataGate(),
  };
}

export function sampleDataSources() {
  const sample = [];
  if (!rosterIsLive()) sample.push("roster");
  if (!routesAreLive()) sample.push("routing rules");
  if (!status?.bob?.live) sample.push("Book of Business");
  return sample;
}

function joinList(items) {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

export function liveDataGate() {
  const required = liveDataRequired();
  const sample = sampleDataSources();
  if (!required || !sample.length) return { required, blocked: false, sample, message: "" };
  const message = !reachable
    ? "I can't reach the CMAT server to confirm the live roster, routing rules and Book of Business, so I won't recommend people from development sample data."
    : `This workspace requires live data before recommending people, but the ${joinList(sample)} ${sample.length > 1 ? "are" : "is"} still using development sample data.`;
  return { required, blocked: true, sample, message };
}

export function formatLiveDataBlocked(gate = liveDataGate()) {
  return [
    "**Live data isn't connected yet**",
    "",
    gate.message,
    "",
    "**What still works**",
    "- File reading, classification, complexity and risk checks.",
    "",
    "**How to fix it**",
    "- An admin can open **Settings → Live data sources** and run **Sync now** (SharePoint) or upload the current workbook.",
    "- Once the sources show **Live**, ask again and I'll make the recommendation.",
  ].join("\n");
}

export function sampleDataNote() {
  const sample = sampleDataSources();
  if (!sample.length) return "";
  return `Using development sample data for the ${joinList(sample)}, not live production data. Connect live data in Settings before relying on this assignment.`;
}

function bobCacheKey(profile) {
  const markets = Array.isArray(profile.markets) ? profile.markets.join("|") : String(profile.markets || "");
  return [profile.client, profile.requestType, profile.opportunityType, profile.businessLine, markets].map((v) => String(v || "").toLowerCase()).join("::");
}

// Live: ask the backend to match the live Book of Business.
// Not live: use the bundled sample only when live data isn't required.
export async function resolveBobAssignment(profile = {}) {
  const client = String(profile?.client || "").trim();
  if (!client || /^not detected$/i.test(client)) return { assignment: null, source: "none", error: "" };
  if (status?.bob?.live) {
    const key = bobCacheKey(profile);
    if (bobCache.has(key)) return bobCache.get(key);
    try {
      const result = await matchBobAssignment(profile);
      const resolved = { assignment: result?.match || null, source: "live", error: "" };
      if (bobCache.size >= BOB_CACHE_LIMIT) bobCache.delete(bobCache.keys().next().value);
      bobCache.set(key, resolved);
      return resolved;
    } catch (err) {
      return { assignment: null, source: "live", error: err?.message || "Book of Business lookup failed" };
    }
  }
  if (liveDataRequired()) return { assignment: null, source: "none", error: "" };
  const { findBobAssignment } = await import("./bobData.js");
  return { assignment: findBobAssignment(profile), source: "sample", error: "" };
}

// Pulls status, roster and routing from the backend and applies them. The backend
// is the source of truth: a roster cached in this browser is cleared when the
// server reports no live roster.
export async function refreshLiveReferenceData() {
  let nextStatus = null;
  let error = "";
  try {
    nextStatus = await loadReferenceDataStatus();
  } catch (err) {
    error = err?.message || "Reference data status unavailable";
  }
  const [roster, routing] = await Promise.all([
    loadBackendRoster().catch(() => null),
    loadBackendRouting().catch(() => null),
  ]);
  if (roster?.custom && (roster.pcRoster?.length || roster.qaRoster?.length)) {
    setRuntimeRosterOverride(roster);
  } else if (nextStatus && !nextStatus.roster?.live) {
    clearRuntimeRosterOverride();
  }
  if (routing) setLiveRoutes(routing);
  else if (nextStatus && !nextStatus.routing?.live) setLiveRoutes(null);
  setLiveDataStatus(nextStatus, { online: Boolean(nextStatus || roster?.custom || routing), error });
  return getLiveDataSnapshot();
}

function datasetVersion(source, key) {
  const dataset = source?.[key];
  return dataset ? JSON.stringify([dataset.live, dataset.source, dataset.updatedAt]) : "";
}

// Cheap periodic check: reads only the status and re-downloads the roster or
// routing when the server's copy changed (for example after a SharePoint sync).
// A failed check keeps the current data; the health check reports outages.
export async function pollLiveReferenceData() {
  let nextStatus;
  try {
    nextStatus = await loadReferenceDataStatus();
  } catch {
    return getLiveDataSnapshot();
  }
  if (!status || ["roster", "routing"].some((key) => datasetVersion(nextStatus, key) !== datasetVersion(status, key))) {
    return refreshLiveReferenceData();
  }
  if (JSON.stringify(nextStatus) !== JSON.stringify(status) || !reachable) {
    setLiveDataStatus(nextStatus, { online: true });
  }
  return getLiveDataSnapshot();
}
