/**
 * agentRunners.js
 * Server-side entry point for each agent's task runner. Called only by the Next.js agent routes
 * (app/api/<intake|qa|scoring>/route.js through lib/agentRunRoute.js); the browser posts to those
 * routes with lib/callAgentApi.js. No React or browser-only imports here.
 */

import { pollLiveReferenceData } from "./intake/liveData.js";

const RUNNERS = {
  async intake({ messages, files, modelProvider, ruleConfig, filePassword, onToken, onThinking }) {
    // Server copy of the roster/routing/BoB status; re-downloads only when the backend's copy changed.
    await pollLiveReferenceData();
    const { runIntakeTask } = await import("./intake/runIntakeTask.js");
    return runIntakeTask({
      messages,
      files,
      llmEnabled: true,
      modelProvider: modelProvider || "gpt",
      ruleConfig: ruleConfig || null,
      filePassword,
      onToken,
      onThinking,
    });
  },

  async qa({ messages, files, modelProvider, filePassword, onToken, onThinking }) {
    const { runQaTask } = await import("./qa/runQaTask.js");
    return runQaTask({
      messages,
      files,
      llmEnabled: true,
      modelProvider: modelProvider || "gpt",
      filePassword,
      onToken,
      onThinking,
    });
  },

  async score({ messages, files, modelProvider, sessionId, filePassword, onToken, onThinking, onProgress }) {
    const { runScoringTask } = await import("./scoring/runScoringTask.js");
    return runScoringTask({
      messages,
      files,
      llmEnabled: true,
      modelProvider: modelProvider || "gpt",
      sessionId: sessionId || "",
      questionExtractionMode: "llm",
      filePassword,
      onToken,
      onThinking,
      onProgress,
    });
  },
};

export const SERVER_AGENT_KEYS = Object.freeze(Object.keys(RUNNERS));

/** Runs one agent turn and resolves to the reply markdown. */
export async function runAgentOnServer(agentKey, task = {}) {
  const runner = RUNNERS[agentKey];
  if (!runner) throw new Error(`Unknown agent "${agentKey}"`);
  const reply = await runner({
    messages: task.messages || [],
    files: task.files || [],
    modelProvider: task.modelProvider || "gpt",
    sessionId: task.sessionId || "",
    ruleConfig: task.ruleConfig || null,
    filePassword: task.filePassword || "",
    onToken: task.onToken || null,
    onThinking: task.onThinking || null,
    onProgress: task.onProgress || null,
  });
  return typeof reply === "string" ? reply : String(reply ?? "");
}
