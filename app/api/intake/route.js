// POST /api/intake: runs one Intake & Assignment turn on the server and streams the reply as server-sent events.
// Request/response format: lib/agentRunRoute.js. Backend URL and API key: CMAT_API_BASE_URL (or PYTHON_API_URL), CMAT_API_KEY.
import { createAgentRunHandler } from "../../../lib/agentRunRoute.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const POST = createAgentRunHandler("intake");
