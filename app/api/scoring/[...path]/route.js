// Proxies /api/scoring/<endpoint> to the Python backend for RFP Scoring (score chat, rubric guide, scoring examples).
// Allowed endpoints: lib/backendRoutes.js. Backend URL and API key: CMAT_API_BASE_URL (or PYTHON_API_URL), CMAT_API_KEY.
import { createBackendProxy } from "../../../../lib/backendProxy.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const proxy = createBackendProxy("scoring");

export const GET = proxy.GET;
export const POST = proxy.POST;
export const PUT = proxy.PUT;
export const PATCH = proxy.PATCH;
export const DELETE = proxy.DELETE;
