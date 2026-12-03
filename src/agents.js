/**
 * agents.js
 * Registry of CMAT agents. Each agent lives in its own folder and exports one definition
 * (see src/intake/intakeAgent.js for the shape). To add an agent, create its folder and
 * definition, then add it to AGENTS below — order here is the order shown in the UI.
 * Agent turns run on the Next.js server: runAgentTask posts to /api/<agent> (lib/callAgentApi.js),
 * whose route.js runs the agent's task runner from src/agentRunners.js.
 */

import { agentApiPath, callAgentApi } from "../lib/callAgentApi.js";
import { intakeAgent } from "./intake/intakeAgent.js";
import { qaAgent } from "./qa/qaAgent.js";
import { scoringAgent } from "./scoring/scoringAgent.js";

export const AGENTS = [intakeAgent, qaAgent, scoringAgent];

export const AGENT_CONFIG = Object.fromEntries(AGENTS.map((agent) => [agent.key, agent]));

export const AGENT_KEYS = AGENTS.map((agent) => agent.key);

export function runAgentTask(agentKey, history, files, options = {}) {
  if (!AGENT_CONFIG[agentKey]) return Promise.resolve("Demo response placeholder.");
  return callAgentApi(agentApiPath(agentKey), {
    files,
    payload: {
      messages: (history || []).map((message) => ({
        role: message.role,
        content: String(message.content ?? ""),
        ...(message.hidden ? { hidden: true } : {}),
      })),
      modelProvider: agentKey === "score" ? options.scoreModelProvider || "gpt" : "gpt",
      sessionId: options.scoreSessionId || "",
      ruleConfig: agentKey === "intake" ? options.intakeRuleConfig || null : null,
      filePassword: options.filePassword || "",
    },
    onToken: options.onToken,
    onThinking: options.onThinking,
    onProgress: options.onProgress,
  });
}
