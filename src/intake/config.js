import { DEFAULT_PYTHON_API_URL } from "../../lib/backendRoutes.js";

/**
 * Browser-side backend configuration.
 * All backend calls go through the Next.js proxy at <origin>/api (see lib/backendRoutes.js); the Python
 * URL and API key are server-only (PYTHON_API_URL, CMAT_API_KEY). Workspace settings can store a direct
 * FastAPI URL ending in /extract-profile for local debugging; that bypasses the proxy and sends no API key.
 */
export const BACKEND_URL_STORAGE_KEY = "cmat.backend-api-base";
export const DIRECT_BACKEND_EXAMPLE_URL = `${DEFAULT_PYTHON_API_URL}/extract-profile`;

function resolveProxyBaseUrl() {
  if (typeof window !== "undefined" && window.location?.origin && /^https?:$/i.test(window.location.protocol)) {
    return `${window.location.origin}/api`;
  }
  return "http://localhost:3000/api";
}

export const INGESTION_API_URL = resolveProxyBaseUrl();
export const DEFAULT_LOCAL_INGESTION_API_URL = INGESTION_API_URL;
// NEXT_PUBLIC_* values are inlined at build time, so each must be referenced literally.
export const INTAKE_MODE = process.env.NEXT_PUBLIC_INTAKE_MODE || "llm-extraction";
export const SUMMARY_API_URL = process.env.NEXT_PUBLIC_SUMMARY_API_URL || "";
export const SUMMARY_API_KEY = process.env.NEXT_PUBLIC_SUMMARY_API_KEY || "";
export const ENABLE_LLM_SUMMARY = process.env.NEXT_PUBLIC_ENABLE_LLM_SUMMARY === "true";

/** True for a stored direct FastAPI URL (…/extract-profile or …/extract) instead of the proxy base. */
export function isDirectBackendUrl(url) {
  return /\/extract(?:-profile)?\/?$/i.test(String(url || "").trim());
}

export function getIngestionApiUrl() {
  if (typeof window !== "undefined" && window.localStorage) {
    try {
      const stored = String(window.localStorage.getItem(BACKEND_URL_STORAGE_KEY) || "").trim();
      if (stored) return stored;
    } catch {
      // Ignore storage read errors.
    }
  }
  return INGESTION_API_URL;
}

export function setStoredIngestionApiUrl(url = "") {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    const clean = String(url || "").trim().replace(/\/+$/, "");
    if (!clean || clean === INGESTION_API_URL) {
      window.localStorage.removeItem(BACKEND_URL_STORAGE_KEY);
    } else {
      window.localStorage.setItem(BACKEND_URL_STORAGE_KEY, clean);
    }
  } catch {
    // Ignore storage write errors.
  }
}
