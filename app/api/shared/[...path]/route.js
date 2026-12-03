// Proxies /api/shared/<endpoint> to the Python backend for shared endpoints (generic extract/chat, titles, health).
// Allowed endpoints: lib/backendRoutes.js. Backend URL and API key: CMAT_API_BASE_URL (or PYTHON_API_URL), CMAT_API_KEY.
import { createBackendProxy } from "../../../../lib/backendProxy.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const proxy = createBackendProxy("shared");

export const GET = proxy.GET;
export const POST = proxy.POST;
export const PUT = proxy.PUT;
export const PATCH = proxy.PATCH;
export const DELETE = proxy.DELETE;
