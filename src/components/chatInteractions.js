/**
 * chatInteractions.js
 * Pure helpers for the interactive chat: answer cleanup for copy/export,
 * QA reply parsing for the in-chat summary card, and slash-command matching.
 */

const SUGGESTED_PROMPTS_MARKER = "**Suggested next prompts**";

export function cleanAnswerText(text = "") {
  const withoutData = String(text || "")
    .replace(/<!--\s*criterion-gaps-data:\s*[\s\S]*?\s*-->\n?/g, "")
    .replace(/<!--\s*scoring-deep-dive-data:\s*[\s\S]*?\s*-->\n?/g, "");
  const idx = withoutData.indexOf(SUGGESTED_PROMPTS_MARKER);
  const body = idx >= 0 ? withoutData.slice(0, idx) : withoutData;
  return body
    .replace(/^\[\[dropdown:(.+)\]\]$/gim, "$1")
    .replace(/^\[\[\/dropdown\]\]$/gim, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function exportFileName(base = "", agentKey = "cmat") {
  const stem = String(base || "")
    .replace(/\.[a-z0-9]{2,5}$/i, "")
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${agentKey}-${stem || "answer"}.md`;
}

/**
 * Reads the QA agent's deterministic reply (see src/qa/runQaTask.js) and returns
 * the readiness score plus issue counts, or null for free-form answers.
 */
export function parseQaSnapshot(text = "") {
  const content = String(text || "");
  const readinessMatch = content.match(/\*\*Readiness signal:\s*(\d{1,3})\/100\*\*/i);
  if (!readinessMatch) return null;
  const readiness = Number(readinessMatch[1]);

  const heading = content.match(/^\*\*([^*\n]+)\*\*/)?.[1]?.trim() || "QA review";
  const counts = content.match(/\*\*Displayed issue counts\*\*:\s*(\d+)\s*high,\s*(\d+)\s*medium,\s*(\d+)\s*low/i);
  if (counts) {
    return {
      heading,
      readiness,
      high: Number(counts[1]),
      medium: Number(counts[2]),
      low: Number(counts[3]),
      total: Number(counts[1]) + Number(counts[2]) + Number(counts[3]),
    };
  }

  const immediate = content.match(/\*\*Immediate attention\*\*:\s*(\d+)/i);
  const less = content.match(/\*\*Less attention\*\*:\s*(\d+)/i);
  const total = content.match(/\*\*Total displayed issues\*\*:\s*(\d+)/i);
  if (immediate || total) {
    return {
      heading,
      readiness,
      immediate: Number(immediate?.[1] || 0),
      lessAttention: Number(less?.[1] || 0),
      total: Number(total?.[1] || 0),
    };
  }

  return { heading, readiness, total: null };
}

/**
 * Returns commands whose name starts with (or label contains) the typed query.
 * Only active while the composer text is a single "/word" with no spaces.
 */
export function matchSlashCommands(commands = [], text = "") {
  const value = String(text || "");
  if (!value.startsWith("/") || /\s/.test(value)) return [];
  const query = value.slice(1).toLowerCase();
  if (!query) return commands;
  const starts = commands.filter((c) => c.name.toLowerCase().startsWith(query));
  const contains = commands.filter(
    (c) => !starts.includes(c) && String(c.label || "").toLowerCase().includes(query)
  );
  return [...starts, ...contains];
}
