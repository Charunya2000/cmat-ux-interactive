/**
 * qaReaderUtils.js
 * Pure Q&A extraction, status, and AI review request builders for QaReaderPane.
 */

export const QA_STATUS = {
  TODO: "todo",
  FLAGGED: "flagged",
  COMPLETED: "completed",
};

export const QA_STATUS_LABELS = {
  [QA_STATUS.TODO]: "Not reviewed",
  [QA_STATUS.FLAGGED]: "Flagged",
  [QA_STATUS.COMPLETED]: "Completed",
};

const RESPONSE_LINE_RE = /^(\*+\s*)?(.*?response)\s*:\s*(.*)/i;

export function normalizeInlineLetteredList(text = "") {
  const source = String(text || "").replace(/\r\n/g, "\n");
  const markers = source.match(/\b[a-z]\)\s+/gi) || [];
  if (markers.length < 2) return source.trim();
  const splitByMarkers = source.replace(/\s+([a-z])\)\s+/gi, "\n$1) ");
  return splitByMarkers
    .replace(
      /(^|\n)([a-z]\)\s+[^.\n]{8,140}?)(\s+)([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2}\s+(?:is|are|was|were|uses|use|supports|provides|offers|will|can)\b)/gm,
      "$1$2\n$4"
    )
    .replace(/(^|\n)\s*([a-z]\))\s+/gi, "$1$2 ")
    .trim();
}

function normalizeParsedQaItems(items = []) {
  return items.map((item) => ({
    ...item,
    question: String(item.question || "").trim(),
    responses: (item.responses || []).map((response) => ({
      ...response,
      value: normalizeInlineLetteredList(response.value || ""),
    })),
    comments: normalizeInlineLetteredList(item.comments || ""),
  }));
}

export function extractQaItems(rawText = "") {
  const lines = String(rawText || "").split("\n");
  const items = [];

  if (lines.some((l) => /^Q\d+:/i.test(l.trim()))) {
    let current = null;
    let activeResponseIndex = -1;
    let readingComments = false;
    for (const line of lines) {
      const t = line.trim();
      if (t === "---") {
        if (current) {
          items.push(current);
          current = null;
        }
        activeResponseIndex = -1;
        readingComments = false;
        continue;
      }
      if (!t || t.startsWith("##")) continue;

      const qMatch = t.match(/^Q(\d+):\s*(.*)/i);
      const cMatch = t.match(/^Comments:\s*(.*)/i);
      const rMatch = t.match(RESPONSE_LINE_RE);

      if (qMatch) {
        if (current) items.push(current);
        current = { id: Number(qMatch[1]), question: qMatch[2].trim(), responses: [], comments: "" };
        activeResponseIndex = -1;
        readingComments = false;
      } else if (cMatch && current) {
        current.comments = cMatch[1].trim();
        activeResponseIndex = -1;
        readingComments = true;
      } else if (rMatch && current) {
        const label = rMatch[2].trim();
        const value = rMatch[3].trim();
        current.responses.push({ label, value });
        activeResponseIndex = current.responses.length - 1;
        readingComments = false;
      } else if (current) {
        if (readingComments) {
          current.comments = current.comments ? `${current.comments}\n${t}` : t;
        } else if (activeResponseIndex >= 0) {
          const prev = current.responses[activeResponseIndex].value || "";
          current.responses[activeResponseIndex].value = prev ? `${prev}\n${t}` : t;
        }
      }
    }
    if (current) items.push(current);
    if (items.length) return normalizeParsedQaItems(items);
  }

  if (lines.some((l) => l.includes(" | "))) {
    let headerCols = null;
    let qIdx = -1;
    let rIdxs = [];
    let cIdx = -1;
    let itemId = 0;
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      if (t.startsWith("##")) {
        headerCols = null;
        qIdx = -1;
        rIdxs = [];
        cIdx = -1;
        continue;
      }
      const cols = t.split("|").map((c) => c.trim());
      if (!headerCols) {
        headerCols = cols.map((c) => c.replace(/\*/g, "").trim());
        qIdx = headerCols.findIndex((h) => /^question$/i.test(h));
        rIdxs = headerCols
          .map((h, i) => (/response/i.test(h) ? { i, label: h } : null))
          .filter(Boolean);
        cIdx = headerCols.findIndex((h) => /^comments?$/i.test(h));
        continue;
      }
      const q = qIdx >= 0 ? cols[qIdx] || "" : "";
      const responses = rIdxs.map(({ i, label }) => ({ label, value: cols[i] || "" }));
      const c = cIdx >= 0 ? cols[cIdx] || "" : "";
      if (q || responses.some((r) => r.value)) {
        items.push({ id: ++itemId, question: q, responses, comments: c });
      }
    }
    if (items.length) return normalizeParsedQaItems(items);
  }

  let current = null;
  let fallbackId = 0;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    const isQ = /^(\d+[.):]|\bQ\s*\d*\s*[.):])/.test(t) && (t.endsWith("?") || t.length > 30);
    if (isQ) {
      if (current) items.push(current);
      current = {
        id: ++fallbackId,
        question: t.replace(/^(\d+[.):]|\bQ\s*\d*\s*[.):]\s*)/i, "").trim(),
        responses: [],
        comments: "",
      };
    } else if (current && t.length > 5) {
      if (current.responses.length === 0) current.responses.push({ label: "Response", value: "" });
      current.responses[0].value += (current.responses[0].value ? " " : "") + t;
    }
  }
  if (current) items.push(current);
  return normalizeParsedQaItems(items);
}

export function computeQaContentHash(text = "") {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  let h = 2166136261;
  for (let i = 0; i < clean.length; i++) {
    h ^= clean.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${(h >>> 0).toString(16).padStart(8, "0")}-${clean.length}`;
}

export function resolveQaRecord(filename, hash, stored = {}) {
  const scopedKey = `${filename} [${hash}]`;
  const useBase = !stored[scopedKey] && hash && stored[filename]?.__contentHash === hash;
  const key = useBase ? filename : scopedKey;
  const entry = stored[key];
  return { key, entry: hash && entry?.__contentHash === hash ? entry : null };
}

export function normalizeQaItems(items = []) {
  return items.map((item, index) => ({
    ...item,
    sourceId: item.id,
    id: `qa-${index + 1}`,
    displayNumber: index + 1,
  }));
}

export function isLessAttention(item) {
  const responseText = (item.responses || []).map((r) => r.value || "").join(" ").trim();
  if (!responseText) return false;
  const lines = responseText.split(/\n/).filter(Boolean);
  const words = responseText.split(/\s+/).filter(Boolean).length;
  return lines.length === 1 && words <= 15;
}

export function qaItemStatus(statusById, itemId) {
  return statusById[itemId] || QA_STATUS.TODO;
}

export function formatQaResponsesForReview(item) {
  const responses = item?.responses || [];
  if (!responses.length) return "No response provided.";
  return responses
    .map((response, index) => {
      const label = response.label || `Response ${index + 1}`;
      const value = response.value?.trim() || "No response provided.";
      return `${label}: ${value}`;
    })
    .join("\n\n");
}

export function qaNearbyContext(items, activeId) {
  const index = (items || []).findIndex((item) => item.id === activeId);
  if (index < 0) return [];
  return [items[index - 2], items[index - 1], items[index + 1], items[index + 2]]
    .filter(Boolean)
    .map((item) => ({
      id: item.displayNumber || item.id,
      question: item.question,
      responseLabels: (item.responses || []).map((response) => response.label).filter(Boolean),
    }));
}

export function relevantQaIssues(item, issues = []) {
  const haystack = `${item?.question || ""}\n${formatQaResponsesForReview(item)}\n${item?.comments || ""}`.toLowerCase();
  return issues
    .filter((issue) => {
      const evidence = issue.evidence || [];
      return evidence.some((text) => text && haystack.includes(String(text).toLowerCase().slice(0, 80)));
    })
    .slice(0, 5);
}

export function isFailedQaReviewText(text = "") {
  const clean = String(text || "").trim();
  return !clean || clean === "loading" || /^could not load review:/i.test(clean);
}

// In-flight markers belong to requests of the mounted reader; never cache or restore them,
// or a returning session would show items stuck on "loading" with retry blocked.
export function withoutInFlightQaState(state = {}) {
  const itemComments = Object.fromEntries(
    Object.entries(state.itemComments || {}).filter(([, value]) => value !== "loading")
  );
  return { ...state, itemComments, scopedLoadingById: {} };
}

const SECTION_MARKER = String.raw`(?:#+\s*|\d+[.)]\s*|[-*]\s+)*(?:\*\*|__)?\s*`;
const FINAL_ACTION_HEADING_RE = new RegExp(
  String.raw`^\s*${SECTION_MARKER}final action\s*(?:\*\*|__)?\s*(?::|[-–—](?=\s)|$)\s*(?:\*\*|__)?\s*(.*)$`,
  "i"
);

// Uses the last heading-anchored "Final action" so earlier prose mentioning the phrase is ignored.
function extractFinalActionVerdict(lowerText) {
  const lines = lowerText.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = lines[i].match(FINAL_ACTION_HEADING_RE);
    if (!match) continue;
    let verdict = match[1].trim();
    if (!verdict) {
      const next = lines.slice(i + 1).find((line) => line.trim());
      verdict = next ? next.trim() : "";
    }
    return verdict.replace(/[*_`]/g, "");
  }
  return null;
}

export function inferQaStatusFromReview(answer = "", item, issues = []) {
  if (isFailedQaReviewText(answer)) return QA_STATUS.TODO;
  const lower = String(answer || "").toLowerCase();
  const verdict = extractFinalActionVerdict(lower);
  const flaggedByAi = verdict !== null
    ? /needs edits|needs sme|needs input|not ready|flag/.test(verdict) || !/\bready for qa\b/.test(verdict)
    : /needs edits|needs sme|needs input|not ready|risk|flag|missing|incomplete|does not answer|unsupported claim/.test(lower);
  if (flaggedByAi) {
    return QA_STATUS.FLAGGED;
  }
  if (relevantQaIssues(item, issues).some((issue) => issue.severity === "High" || issue.severity === "Medium")) {
    return QA_STATUS.FLAGGED;
  }
  return QA_STATUS.COMPLETED;
}

export function buildQaItemReviewRequest({ item, items = [], issues = [] }) {
  const itemContext = {
    selectedItem: {
      id: item?.displayNumber || item?.id,
      question: item?.question || "",
      responses: item?.responses?.length ? item.responses : [{ label: "Response", value: formatQaResponsesForReview(item) }],
      comments: item?.comments || "",
    },
    nearbyItems: qaNearbyContext(items, item?.id),
    matchingRuleFindings: relevantQaIssues(item, issues),
  };

  const instruction = [
    "Review the selected Kaiser Permanente CMAT RFP Q&A item as a question-scoped QA reviewer covering style, grammar, and completeness.",
    "Use only the selected question, response variants, comments, nearby context, and existing rule-based QA findings.",
    "Check style-guide mechanics in the response/comment text: approved Kaiser Permanente terminology, active voice, tone consistency, and punctuation/spacing.",
    "Check grammar separately: spelling, subject-verb agreement, verb tense, articles, sentence fragments or run-ons, and misused words.",
    "Also check completeness: placeholders or missing details, and whether the response answers every part of the question.",
    "Evaluate style, tone, and formatting only on the response/comment text that may become the final answer; do not flag RFP question wording or source-document formatting.",
    "The parser may normalize Word/Excel list formatting; do not report missing bullets, list formatting, or line-break issues unless the response/comment text itself clearly contains a malformed list.",
    "Do not flag spacing between a list and a following paragraph when the response is readable; only flag clear in-sentence spacing defects (for example, double spaces after punctuation).",
    "Use nearby context only to understand continuity and avoid contradictions; do not review unrelated questions.",
    "Return a concise markdown review with these exact numbered sections:",
    "1. **QA Summary** - one sentence on overall readiness (style, grammar, and completeness).",
    "2. **Style Findings** - bulleted terminology, voice/tone, punctuation/spacing, and any matching rule-based findings, with exact quoted snippets where applicable (or 'None noted.').",
    "3. **Grammar** - bulleted spelling and grammar errors, each with the exact quoted snippet and the corrected wording (or 'None noted.').",
    "4. **Completeness** - bulleted parts of the question not answered, placeholders, or missing details (or 'None noted.').",
    "5. **Suggested revision** - on the next line, provide a polished plain-text rewrite if the response can be improved; otherwise write 'No rewrite needed.'",
    "Suggested revision text must be plain text without markdown bold/italic markers. Do not fill missing facts in the rewrite; leave them for Completeness.",
    "6. **Final action** - one of: Ready for QA, Needs edits, Needs SME input.",
    "Do not invent facts, benefits, URLs, compliance positions, or operational details that are not present in the supplied context.",
  ].join("\n");

  return {
    question: instruction,
    qaReview: itemContext,
    rawText: JSON.stringify(itemContext, null, 2),
  };
}

export function primaryQaResponseIndex(item) {
  const responses = item?.responses || [];
  const populated = responses.findIndex((response) => String(response.value || "").trim());
  return populated >= 0 ? populated : 0;
}

export function isRewriteRequest(text = "") {
  return /\b(rewrite|revise|edit|change|make|shorten|tighten|simplify|clarify|polish|improve|more concise|active voice)\b/i.test(text);
}

export function buildQaScopedChatRequest({ item, items = [], issues = [], userText, chatHistory = [], rewrite = false }) {
  const responseIndex = primaryQaResponseIndex(item);
  const itemContext = {
    selectedItem: {
      id: item.displayNumber || item.id,
      question: item.question || "",
      responses: item.responses || [],
      comments: item.comments || "",
      responseBeingEdited: item.responses?.[responseIndex] || null,
    },
    nearbyItems: qaNearbyContext(items, item.id),
    matchingRuleFindings: relevantQaIssues(item, issues),
    chatHistory: chatHistory.slice(-6),
  };
  const instruction = rewrite
    ? [
        "You are a question-scoped KP CMAT style-guide editing agent.",
        "Rewrite only the selected response for the selected question.",
        "Apply only style-guide mechanics: grammar, punctuation/spacing, approved terminology, and active voice where appropriate.",
        "Preserve all factual meaning from the supplied response. Do not add facts, benefits, URLs, compliance positions, or operational details.",
        "Return plain text only. Do not use markdown bold/italic markers.",
        "Return only the rewritten response text. Do not include markdown headings, commentary, bullets, or explanations.",
        `User request: ${userText}`,
      ].join("\n")
    : [
        "You are a question-scoped KP CMAT QA assistant.",
        "Answer only about the selected question and selected response. Use nearby context only for continuity.",
        "Stay within style-guide mechanics (grammar, punctuation/spacing, terminology, and voice/tone); do not provide content strategy advice unless explicitly asked.",
        "If the user asks for a rewrite, explain that you can draft one and it should be previewed before applying.",
        `User request: ${userText}`,
      ].join("\n");
  return {
    question: instruction,
    qaReview: itemContext,
    rawText: JSON.stringify(itemContext, null, 2),
    responseIndex,
  };
}

export function cleanSuggestedRevisionText(text = "") {
  let cleaned = String(text || "");
  cleaned = cleaned.replace(/^\s*#+\s*/gm, "");
  cleaned = cleaned.replace(/^\s*(?:\*\*)?\s*(revised response|suggested revision|rewrite)\s*:\s*(?:\*\*)?\s*$/gim, "");
  cleaned = cleaned.replace(/^\s*[-*]\s+/gm, "- ");
  cleaned = cleaned.replace(/\*\*([^*]+)\*\*/g, "$1");
  cleaned = cleaned.replace(/\*([^*\n]+)\*/g, "$1");
  cleaned = cleaned.replace(/`([^`]+)`/g, "$1");
  cleaned = cleaned.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return normalizeInlineLetteredList(cleaned);
}

const SECTION_NAMES = String.raw`(?:qa summary|summary|style findings|grammar(?: & spelling| and spelling)?|compliance(?: & risk| and risk)?|risk|completeness|final action|next steps?)`;

// Headings the review prompt asks for. Only these start a new numbered section, so a bolded numbered line
// inside the answer (e.g. a citation "5. **NCQA Ratings 2025**") stays part of the section it belongs to.
const REVIEW_HEADING_LABELS = String.raw`(?:qa summary|style guide summary|summary|style findings|grammar(?: (?:&|and) spelling)?|compliance(?: (?:&|and) risk)?|risk|completeness|suggested revision|recommended patch|rewrite|final action|next steps?)`;

export function splitNumberedReviewSections(text = "") {
  const source = String(text || "").replace(/\r\n/g, "\n");
  const known = String.raw`\d+[.)]\s+\*\*\s*${REVIEW_HEADING_LABELS}\b[^*\n]*\*\*`;
  const generic = String.raw`\d+[.)]\s+\*\*[^*\n]+\*\*`;
  const split = (heading) => {
    const normalized = source.replace(new RegExp(String.raw`([^\n])[ \t]+(${heading})`, "gi"), "$1\n$2");
    const re = new RegExp(String.raw`(?:^|\n)[ \t]*#*[ \t]*(${heading})([\s\S]*?)(?=\n[ \t]*#*[ \t]*${heading}|$)`, "gi");
    return [...normalized.matchAll(re)].map((match) => {
      const head = match[1].match(/^(\d+)[.)]\s+\*\*([^*]+)\*\*/);
      return { num: Number(head[1]), label: head[2].trim(), body: match[2].trim() };
    });
  };
  const sections = split(known);
  return sections.length ? sections : split(generic);
}
// A real heading has a marker (#, "6.", **) or stands alone / ends in a colon, so prose like "Compliance with HIPAA..." is kept.
const MARKED_HEADING_RE = new RegExp(String.raw`^(?:#+\s*|\d+[.)]\s*|\*\*\s*|__\s*)+${SECTION_NAMES}\b`, "i");
const BARE_HEADING_RE = new RegExp(String.raw`^${SECTION_NAMES}(?:\s*:.*|\s+[-–—]\s+.*)?$`, "i");

function isReviewSectionHeading(line) {
  return MARKED_HEADING_RE.test(line) || BARE_HEADING_RE.test(line);
}

export function extractSuggestedRevision(text = "") {
  const source = String(text || "");
  if (!source.trim()) return "";
  const lines = source.split(/\r?\n/);
  let capturing = false;
  const captured = [];
  for (const raw of lines) {
    const line = String(raw || "");
    const trimmed = line.trim();
    if (!capturing) {
      const inlineMatch = trimmed.match(
        /^[\#\*\d\.\)\s]*(?:\*\*)?(?:suggested revision|recommended patch|rewrite)(?:\*\*)?\s*(?:[:\-–—]\s*(.*))?$/i
      );
      if (inlineMatch) {
        capturing = true;
        const remainder = String(inlineMatch[1] || "").replace(/^\*+|\*+$/g, "").trim();
        if (remainder) captured.push(remainder);
      }
      continue;
    }
    if (isReviewSectionHeading(trimmed)) {
      break;
    }
    if (!trimmed) {
      if (captured.length) captured.push("");
      continue;
    }
    captured.push(trimmed);
  }
  const cleaned = cleanSuggestedRevisionText(captured.join("\n"));
  const sentinel = cleaned.replace(/^[-*•]\s*/, "").trim();
  if (!cleaned || /^(no rewrite needed\.?|none\.?|n\/a\.?|no changes needed\.?)$/i.test(sentinel)) {
    return "";
  }
  return cleaned;
}

function escapeRegexToken(text = "") {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function splitHighlightedSegments(text, terms = []) {
  const source = String(text || "");
  const cleanedTerms = [...new Set((terms || []).map((term) => String(term || "").trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .slice(0, 12);
  if (!source || cleanedTerms.length === 0) return null;
  const pattern = new RegExp(`(${cleanedTerms.map(escapeRegexToken).join("|")})`, "ig");
  const parts = source.split(pattern);
  if (parts.length <= 1) return null;
  const normalizedTerms = new Set(cleanedTerms.map((term) => term.toLowerCase()));
  return parts.filter(Boolean).map((part) => ({
    text: part,
    matched: normalizedTerms.has(part.toLowerCase()),
  }));
}
