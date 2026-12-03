/**
 * ScoreSummaryCard.js
 * Scoring chat result card: match ring + criterion bars with evidence on hover/focus.
 */

import { motion } from "framer-motion";
import { ArrowUpRight, Sparkles } from "lucide-react";
import { APPLE_SPRING, RadialScoreRing } from "../components/AppleMotionPrimitives.js";
import { CopyButton } from "../components/ChatResultCards.js";
import { isTableRow, isTableSeparator } from "../components/MarkdownPrimitives.js";
import {
  compactText,
  extractCriterionGapsFromMarkdown,
  extractScoringDeepDiveFromMarkdown,
  stripCriterionGapsDataComment,
  stripScoringDeepDiveDataComment,
} from "./ScoringPanels.js";

function extractTablesFromMarkdown(text = "") {
  const lines = String(text || "").split("\n");
  const tables = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (isTableRow(lines[i]) && isTableSeparator(lines[i + 1])) {
      const tableLines = [lines[i], lines[i + 1]];
      i += 2;
      while (i < lines.length && isTableRow(lines[i])) {
        tableLines.push(lines[i]);
        i += 1;
      }
      i -= 1;
      tables.push(tableLines);
    }
  }
  return tables;
}

/** Parses a Scoring reply (rubric or 5-dimension) for the summary card. */
export function parseScoringSnapshot(content = "") {
  const raw = String(content || "");
  const deepDive = extractScoringDeepDiveFromMarkdown(raw);
  const criterionGaps = extractCriterionGapsFromMarkdown(raw);
  const clean = stripScoringDeepDiveDataComment(stripCriterionGapsDataComment(raw));

  let overallPct = null;
  let scoreLabel = "";
  let isRubricMode = false;
  const rubricMatch = clean.match(/Scoreable match:\s*\*?\*?([0-9.]+\/[0-9.]+)\s*\((\d+(?:\.\d+)?)%\)/i);
  const defaultMatch = clean.match(
    /(?:Overall(?:\s+Proposal)?\s+Score|Proposal Readiness Score)[^0-9]*(\d+(?:\.\d+)?)\s*(?:\/100|%)/i
  );
  if (rubricMatch) {
    scoreLabel = rubricMatch[1];
    overallPct = Number(rubricMatch[2]);
    isRubricMode = true;
  } else if (defaultMatch) {
    overallPct = Number(defaultMatch[1]);
    scoreLabel = `${Math.round(overallPct)}/100`;
  }
  if (overallPct == null && deepDive?.scoreLabel) {
    scoreLabel = deepDive.scoreLabel;
    const pct = String(deepDive.summary || "").match(/\((\d+(?:\.\d+)?)%\)/);
    if (pct) overallPct = Number(pct[1]);
  }
  if (overallPct == null) return null;

  const rubricName = clean.match(/Scored against client rubric:\s*\*\*([^*]+)\*\*/i)?.[1]?.trim() || "";
  return {
    deepDive,
    criterionGaps,
    overallPct,
    scoreLabel: scoreLabel || "—",
    rubricName,
    isRubricMode: isRubricMode || Boolean(rubricName),
    tables: extractTablesFromMarkdown(clean),
    rawMemo: clean,
  };
}

function criterionColor(item, pct) {
  if (item.excluded) return "var(--kp-muted-bar)";
  if (pct >= 80) return "var(--kp-good)";
  if (pct >= 60) return "var(--kp-blue)";
  if (pct >= 45) return "var(--kp-warn)";
  return "var(--kp-bad)";
}

export function ScoreSummaryCard({ snapshot, canAct, onPromptClick, onOpenWeakQuestionsModal }) {
  if (!snapshot) return null;
  const items = Array.isArray(snapshot.deepDive?.items) ? snapshot.deepDive.items : [];
  const gapMap = new Map(
    (Array.isArray(snapshot.criterionGaps) ? snapshot.criterionGaps : []).map((g) => [
      String(g.criterionLabel || "").toLowerCase(),
      g,
    ])
  );
  const verdict =
    snapshot.overallPct >= 80
      ? "Strong competitive readiness"
      : snapshot.overallPct >= 65
        ? "Solid foundation · targeted gaps"
        : "Action required before submission";

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={APPLE_SPRING}
      className="kp-result-card"
    >
      <div className="kp-result-hero">
        <RadialScoreRing value={snapshot.overallPct} max={100} size={86} strokeWidth={8} sublabel="MATCH" />
        <div className="kp-result-hero-copy">
          <div className="wb-pill-row">
            <span className="wb-chip blue">{snapshot.isRubricMode ? "Client rubric" : "CMAT 5-dimension"}</span>
            <span className="wb-chip neutral apple-tabular">{snapshot.scoreLabel} pts</span>
          </div>
          <div className="kp-result-title">{verdict}</div>
          <div className="kp-result-sub">
            {snapshot.rubricName
              ? `Scored against ${snapshot.rubricName}.`
              : "Scores are computed from verified proposal quotes and missing-item checks."}
          </div>
        </div>
      </div>

      {snapshot.deepDive?.provisional ? (
        <div className="kp-score-provisional" role="status">
          Provisional: one or more rubric criteria need human review before treating this total as final.
        </div>
      ) : null}

      {items.length > 0 && (
        <div className="kp-result-criteria">
          <div className="kp-result-fields-label">Criteria · hover or focus a row for evidence</div>
          {items.map((item, idx) => {
            const pct = Math.max(0, Math.min(100, Number(item.pct) || 0));
            const gap = gapMap.get(String(item.label || "").toLowerCase());
            const weak = gap?.weakQuestions || [];
            const quote = item.evidenceQuotes?.[0];
            const rationale = item.modelRationale || item.considered;
            return (
              <div key={`${item.label}-${idx}`} className="kp-criterion-row" tabIndex={0}>
                <div className="kp-criterion-head">
                  <span className="kp-criterion-name">{item.label}</span>
                  <span className="kp-criterion-score apple-tabular">
                    {item.excluded ? "Excluded" : `${item.earned} · ${pct}%`}
                  </span>
                </div>
                {!item.excluded && (
                  <div className="wb-progress-track">
                    <motion.div
                      className="wb-progress-fill"
                      style={{ background: criterionColor(item, pct) }}
                      initial={{ width: 0 }}
                      animate={{ width: `${pct}%` }}
                      transition={{ duration: 0.6, ease: [0.16, 1, 0.3, 1], delay: Math.min(idx * 0.04, 0.3) }}
                    />
                  </div>
                )}
                {(quote || rationale) && (
                  <div className="kp-evidence-pop" role="tooltip">
                    {rationale ? <div className="kp-evidence-rationale">{compactText(rationale, 220)}</div> : null}
                    {quote ? <div className="kp-evidence-quote">“{compactText(quote, 200)}”</div> : null}
                    <div className="kp-evidence-meta apple-tabular">Weight {item.weight} pts</div>
                  </div>
                )}
                {weak.length > 0 && (
                  <button
                    type="button"
                    className="wb-inline-link kp-criterion-link"
                    onClick={() => onOpenWeakQuestionsModal?.(gap, weak)}
                  >
                    <span>
                      {weak.length} weak {weak.length === 1 ? "question" : "questions"}
                    </span>
                    <ArrowUpRight size={12} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="kp-result-actions">
        <button
          type="button"
          className="wb-btn-primary kp-result-primary"
          disabled={!canAct}
          onClick={() => onPromptClick?.("Find critical gaps")}
        >
          <Sparkles size={14} strokeWidth={1.9} />
          <span>Find critical gaps</span>
        </button>
        <button
          type="button"
          className="wb-action-pill"
          disabled={!canAct}
          onClick={() => onPromptClick?.("How can I improve my score?")}
        >
          <span>How do I improve?</span>
          <ArrowUpRight size={13} />
        </button>
        <CopyButton text={snapshot.rawMemo} label="Copy scorecard" />
      </div>
    </motion.div>
  );
}
