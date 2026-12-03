/**
 * agentRoutes.js
 * URL path for each agent page (app/<route>/page.js). Keys match AGENT_CONFIG in src/agents.js.
 */

export const HOME_ROUTE = "/";

export const AGENT_ROUTES = Object.freeze({
  intake: "/intake",
  qa: "/qa",
  score: "/scoring",
});

export function routeForAgent(agentKey) {
  return AGENT_ROUTES[agentKey] || HOME_ROUTE;
}

/** Returns the agent key for a pathname, or null for home/unknown paths. */
export function agentKeyFromPath(pathname) {
  const clean = String(pathname || "").replace(/\/+$/, "").toLowerCase() || HOME_ROUTE;
  const match = Object.entries(AGENT_ROUTES).find(([, route]) => clean === route || clean.startsWith(`${route}/`));
  return match ? match[0] : null;
}
