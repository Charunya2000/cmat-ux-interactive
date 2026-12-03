// Pure helpers for the reviewer-approved rubric guide (kept JSX-free so node tests can import them).

export function parseRubricGuidePrompt(text = "") {
  const match = String(text).match(/<!--\s*rubric-guide-data:\s*([\s\S]*?)\s*-->/);
  if (!match) return null;
  try {
    const guide = JSON.parse(match[1]);
    return guide?.guideId && Array.isArray(guide.criteria) ? guide : null;
  } catch {
    return null;
  }
}

export function isRubricGuideReviewRequest(text = "") {
  return /\b(review|edit|change|revise|update|reopen|show|adjust)\b[^.?!]*\b(scoring|rubric)\s+guide\b/i.test(String(text));
}

// Sent by the guide card after approval. Rubric scoring runs only from this prompt (or after it in the
// same session), so a reviewer confirms the guide on every scoring run even if one is saved.
export const APPROVED_GUIDE_SCORE_PROMPT = "Score this proposal with the approved guide";

function normalizedPrompt(text = "") {
  return String(text).trim().replace(/[.!]+$/, "").toLowerCase();
}

export function isApprovedGuideScoreRequest(text = "") {
  return normalizedPrompt(text) === normalizedPrompt(APPROVED_GUIDE_SCORE_PROMPT);
}

export function sessionHasGuideApproval(messages = []) {
  return messages.some((m) => m?.role === "user" && isApprovedGuideScoreRequest(m.content));
}

// Pre-fill the card from a previous approval so re-reviewing starts where the reviewer left off.
export function initialGuideSelection(guide) {
  const selected = {};
  const drafts = {};
  for (const criterion of guide?.criteria || []) {
    const approvedById = new Map((criterion.approvedLookFors || []).map((item) => [item.id, item]));
    for (const suggestion of criterion.suggestedLookFors || []) {
      const approved = approvedById.get(suggestion.id);
      selected[suggestion.id] = Boolean(approved);
      drafts[suggestion.id] = approved?.text || suggestion.text || "";
    }
  }
  return { selected, drafts };
}

// Mirrors the scoring prompt rule: interviews/presentations are evaluated after submission and excluded from the document score.
const POST_SUBMISSION_LABEL = /\b(interviews?|oral presentations?|finalist presentations?|site visits?|demonstrations?)\b/i;

export function criterionGuideStatus(criterion, selected = {}) {
  const explicit = (criterion.explicitLookFors || []).length;
  const chosen = (criterion.suggestedLookFors || []).filter((item) => selected[item.id]).length;
  if (POST_SUBMISSION_LABEL.test(String(criterion.label || ""))) return { kind: "post", explicit, chosen };
  if (explicit) return { kind: "rubric", explicit, chosen };
  if (chosen) return { kind: "approved", explicit, chosen };
  return { kind: "provisional", explicit, chosen };
}

export function summarizeGuideSelection(guide, selected = {}, drafts = {}) {
  let suggestions = 0;
  let chosen = 0;
  let provisional = 0;
  const emptyDrafts = [];
  for (const criterion of guide?.criteria || []) {
    for (const item of criterion.suggestedLookFors || []) {
      suggestions += 1;
      if (!selected[item.id]) continue;
      chosen += 1;
      if (!String(drafts[item.id] ?? "").trim()) emptyDrafts.push(item.id);
    }
    if (criterionGuideStatus(criterion, selected).kind === "provisional") provisional += 1;
  }
  return { criteria: (guide?.criteria || []).length, suggestions, chosen, provisional, emptyDrafts };
}

// What each criterion will be measured against once the reviewer confirms (shown before and after scoring).
export function buildScoringBasis(guide, selected = {}, drafts = {}) {
  const criteria = (guide?.criteria || []).map((criterion) => {
    const status = criterionGuideStatus(criterion, selected);
    const rubricItems = [...new Set((criterion.explicitLookFors || [])
      .map((item) => String(item.text || item.sourceQuote || "").trim())
      .filter(Boolean))];
    const addedItems = (criterion.suggestedLookFors || [])
      .filter((item) => selected[item.id])
      .map((item) => String(drafts[item.id] ?? item.text ?? "").trim())
      .filter(Boolean);
    return {
      id: criterion.id,
      label: criterion.label,
      weight: Number(criterion.weight) || 0,
      kind: status.kind,
      rubricItems,
      addedItems,
    };
  });
  const scored = criteria.filter((criterion) => criterion.kind !== "post");
  return {
    criteria,
    scoredPoints: scored.reduce((sum, criterion) => sum + criterion.weight, 0),
    scoredCount: scored.length,
    excluded: criteria.filter((criterion) => criterion.kind === "post"),
    addedCount: scored.reduce((sum, criterion) => sum + criterion.addedItems.length, 0),
  };
}
