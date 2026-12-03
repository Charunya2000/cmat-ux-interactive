// Proxies /api/intake/<endpoint> to the Python backend for Intake (profile extraction, roster, routing, BoB, reference data).
// Allowed endpoints: lib/backendRoutes.js. Backend URL and API key: CMAT_API_BASE_URL (or PYTHON_API_URL), CMAT_API_KEY.
import { createBackendProxy } from "../../../../lib/backendProxy.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const proxy = createBackendProxy("intake");

export const GET = proxy.GET;
export const POST = proxy.POST;
export const PUT = proxy.PUT;
export const PATCH = proxy.PATCH;
export const DELETE = proxy.DELETE;
