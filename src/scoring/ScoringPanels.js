/**
 * ScoringPanels.js
 * Interactive scoring deep-dive & rubric criterion-gap panels rendered inside chat messages.
 */

import {
  AlertOctagon,
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Layers,
} from "lucide-react";

const decodeBase64Json = (payload = "") => {
  const binary = atob(payload);
  if (typeof TextDecoder !== "undefined") {
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  }
  return JSON.parse(binary);
};

export const extractCriterionGapsFromMarkdown = (text = "") => {
  const match = text.match(/<!-- criterion-gaps-data: ([\s\S]*?) -->/);
  if (!match) return null;
  try {
    try {
      return JSON.parse(match[1]);
    } catch {
      return decodeBase64Json(match[1]);
    }
  } catch (e) {
    console.warn("Failed to parse criterion gaps data:", e);
    return null;
  }
};

export const extractScoringDeepDiveFromMarkdown = (text = "") => {
  const match = text.match(/<!-- scoring-deep-dive-data: ([\s\S]*?) -->/);
  if (!match) return null;
  try {
    try {
      return JSON.parse(match[1]);
    } catch {
      return decodeBase64Json(match[1]);
    }
  } catch (e) {
    console.warn("Failed to parse scoring deep-dive data:", e);
    return null;
  }
};

export const stripCriterionGapsDataComment = (text = "") =>
  text.replace(/<!--\s*criterion-gaps-data:\s*[\s\S]*?\s*-->\n?/g, "");

export const stripScoringDeepDiveDataComment = (text = "") =>
  text.replace(/<!--\s*scoring-deep-dive-data:\s*[\s\S]*?\s*-->\n?/g, "");

export const compactText = (text = "", max = 210) => {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

export function ScoringDeepDivePanel({ data, onQuestionClick }) {
  if (!data) return null;
  const items = Array.isArray(data.items) ? data.items : [];
  const adjustments = Array.isArray(data.questionAdjustments) ? data.questionAdjustments : [];

  return (
    <details className="score-dive-panel">
      <summary className="score-dive-summary">
        <span className="score-dive-summary-icon">
          <Layers size={16} strokeWidth={1.85} />
        </span>
        <span className="score-dive-summary-copy">
          <span className="score-dive-eyebrow">Point Breakdown</span>
          <span className="score-dive-title">{data.title || "Point calculation and response adjustments"}</span>
          <span className="score-dive-subtitle">{data.summary}</span>
        </span>
        <span className="score-dive-score apple-tabular">{data.scoreLabel}</span>
      </summary>

      <div className="score-dive-body">
        <div className="score-dive-callouts">
          <div className="score-dive-callout">
            <span className="score-dive-callout-label">Formula</span>
            <span>{data.formulaNote}</span>
          </div>
          <div className="score-dive-callout muted">
            <span className="score-dive-callout-label">Denominator</span>
            <span>{data.denominatorNote}</span>
          </div>
        </div>

        <div className="score-dive-grid">
          {items.map((item, index) => {
            const tone = item.excluded ? "excluded" : item.pct >= 80 ? "strong" : item.pct >= 50 ? "partial" : "weak";
            return (
              <article key={`${item.label}-${index}`} className={`score-dive-card ${tone}`}>
                <div className="score-dive-card-head">
                  <div>
                    <div className="score-dive-card-title">{item.label}</div>
                    <div className="score-dive-card-meta">
                      Weight {item.weight} pts · {item.formula}
                    </div>
                  </div>
                  <span className="score-dive-card-score">{item.earned}</span>
                </div>

                <div className="score-dive-considered">
                  <span className="score-dive-mini-label">Model rationale</span>
                  {compactText(item.modelRationale || item.considered)}
                  {!!item.reasoningSource && <div className="score-dive-source">{item.reasoningSource}</div>}
                </div>

                {!!item.evidenceQuotes?.length && (
                  <div className="score-dive-evidence">
                    <span className="score-dive-mini-label">Evidence quoted by model</span>
                    <ul>
                      {item.evidenceQuotes.slice(0, 2).map((quote, quoteIndex) => (
                        <li key={quoteIndex}>“{compactText(quote, 140)}”</li>
                      ))}
                    </ul>
                  </div>
                )}

                {!!item.gaps?.length && (
                  <div className="score-dive-columns">
                    <div>
                      <span className="score-dive-mini-label">Gaps</span>
                      <ul>
                        {item.gaps.slice(0, 3).map((gap, gapIndex) => (
                          <li key={gapIndex}>{compactText(gap, 120)}</li>
                        ))}
                      </ul>
                    </div>
                    <div>
                      <span className="score-dive-mini-label">Adjustments</span>
                      <ul>
                        {(item.actions?.length ? item.actions : ["Strengthen with specific evidence and client-tailored detail."])
                          .slice(0, 3)
                          .map((action, actionIndex) => (
                            <li key={actionIndex}>{compactText(action, 120)}</li>
                          ))}
                      </ul>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>

        {!!adjustments.length && (
          <div className="score-dive-adjustments">
            <div className="score-dive-section-title">Highest-impact question adjustments</div>
            {adjustments.slice(0, 5).map((question, index) => (
              <button
                key={index}
                type="button"
                className="score-dive-adjustment"
                onClick={() => onQuestionClick?.(question, { criterionLabel: "Question adjustment", currentScore: 0, weight: 0 })}
              >
                <span>{compactText(question.text || `Question ${index + 1}`, 140)}</span>
                <span>Review fix →</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <style>{`
        .score-dive-panel {
          margin: 14px 0 10px;
          border: 1px solid var(--border);
          border-radius: 16px;
          background: linear-gradient(135deg, var(--surface-subtle) 0%, #FFFFFF 70%);
          box-shadow: 0 8px 24px rgba(15, 30, 55, 0.06);
          overflow: hidden;
        }
        .score-dive-summary {
          display: grid;
          grid-template-columns: auto minmax(0, 1fr) auto;
          gap: 12px;
          align-items: center;
          padding: 14px 16px;
          cursor: pointer;
          list-style: none;
        }
        .score-dive-summary::-webkit-details-marker { display: none; }
        .score-dive-summary-icon {
          width: 34px;
          height: 34px;
          border-radius: 12px;
          display: flex;
          align-items: center;
          justify-content: center;
          color: white;
          background: linear-gradient(135deg, var(--kp-blue-dark) 0%, var(--kp-blue) 100%);
          font-weight: 800;
        }
        .score-dive-summary-copy {
          display: flex;
          flex-direction: column;
          gap: 2px;
          min-width: 0;
        }
        .score-dive-eyebrow {
          font-size: 10px;
          font-weight: 800;
          color: var(--kp-blue);
          letter-spacing: .7px;
          text-transform: uppercase;
        }
        .score-dive-title {
          font-size: 14px;
          font-weight: 800;
          color: var(--text);
        }
        .score-dive-subtitle {
          font-size: 12px;
          color: var(--text-muted);
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .score-dive-score {
          font-size: 13px;
          font-weight: 800;
          color: var(--kp-blue-dark);
          padding: 6px 10px;
          border-radius: 999px;
          background: #E6F1FB;
          white-space: nowrap;
        }
        .score-dive-body {
          border-top: 1px solid var(--border);
          padding: 14px;
        }
        .score-dive-callouts {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 10px;
          margin-bottom: 12px;
        }
        .score-dive-callout {
          display: flex;
          flex-direction: column;
          gap: 4px;
          padding: 10px 12px;
          border-radius: 12px;
          background: #EFF6FF;
          color: var(--text-secondary);
          font-size: 12.5px;
          line-height: 1.45;
        }
        .score-dive-callout.muted { background: var(--surface-subtle); }
        .score-dive-callout-label,
        .score-dive-mini-label,
        .score-dive-section-title {
          font-size: 10px;
          font-weight: 800;
          color: var(--text-muted);
          letter-spacing: .5px;
          text-transform: uppercase;
        }
        .score-dive-grid {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
          gap: 12px;
        }
        .score-dive-card {
          border: 1px solid var(--border);
          border-left: 4px solid var(--text-muted);
          border-radius: 14px;
          background: white;
          padding: 13px;
        }
        .score-dive-card.strong { border-left-color: var(--kp-good); }
        .score-dive-card.partial { border-left-color: #F59E0B; }
        .score-dive-card.weak { border-left-color: var(--kp-bad); }
        .score-dive-card.excluded { border-left-color: var(--text-muted); background: var(--surface-subtle); }
        .score-dive-card-head {
          display: flex;
          justify-content: space-between;
          gap: 12px;
          margin-bottom: 10px;
        }
        .score-dive-card-title {
          font-size: 13px;
          font-weight: 800;
          color: var(--text);
        }
        .score-dive-card-meta {
          font-size: 11.5px;
          color: var(--text-muted);
          margin-top: 2px;
        }
        .score-dive-card-score {
          align-self: flex-start;
          font-size: 12px;
          font-weight: 800;
          color: var(--text);
          padding: 4px 8px;
          border-radius: 8px;
          background: var(--surface-subtle);
          white-space: nowrap;
        }
        .score-dive-considered {
          font-size: 12.5px;
          color: var(--text-secondary);
          line-height: 1.5;
          margin-bottom: 10px;
        }
        .score-dive-considered .score-dive-mini-label {
          display: block;
          margin-bottom: 3px;
        }
        .score-dive-source {
          margin-top: 6px;
          color: var(--text-muted);
          font-size: 11px;
          font-weight: 700;
        }
        .score-dive-evidence,
        .score-dive-rule {
          border-radius: 10px;
          padding: 8px 10px;
          margin: 8px 0 10px;
          font-size: 12px;
          line-height: 1.45;
        }
        .score-dive-evidence {
          background: var(--surface-subtle);
          border: 1px solid var(--border);
          color: var(--text-secondary);
        }
        .score-dive-rule {
          background: #FFF7ED;
          border: 1px solid #FDBA74;
          color: #7C2D12;
        }
        .score-dive-evidence ul {
          margin: 5px 0 0 16px;
          color: inherit;
          font-size: 12px;
          line-height: 1.45;
        }
        .score-dive-columns {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 10px;
        }
        .score-dive-columns ul {
          margin: 5px 0 0 16px;
          color: var(--text-secondary);
          font-size: 12px;
          line-height: 1.45;
        }
        .score-dive-adjustment {
          border: 1px solid rgba(0, 107, 166, .22);
          background: #F0F7FF;
          color: var(--kp-blue-dark);
          border-radius: 10px;
          padding: 7px 10px;
          font-size: 11.5px;
          font-weight: 800;
          cursor: pointer;
          font-family: inherit;
          display: flex;
          justify-content: space-between;
          gap: 12px;
          text-align: left;
        }
        .score-dive-adjustment:hover {
          background: #E6F1FB;
          border-color: var(--kp-blue);
        }
        .score-dive-adjustments {
          margin-top: 14px;
          display: flex;
          flex-direction: column;
          gap: 8px;
        }
        @media (max-width: 760px) {
          .score-dive-summary { grid-template-columns: auto minmax(0, 1fr); }
          .score-dive-score { grid-column: 2; justify-self: flex-start; }
          .score-dive-callouts,
          .score-dive-columns { grid-template-columns: 1fr; }
        }
      `}</style>
    </details>
  );
}

export function CriterionGapsRenderer({ gaps = [], onQuestionClick, onOpenWeakQuestionsModal }) {
  if (!gaps || gaps.length === 0) return null;

  return (
    <div className="criterion-gaps-renderer">
      {gaps.map((criterion, idx) => (
        <div key={idx} className="criterion-gap-card">
          <div className="criterion-gap-header">
            <div className="criterion-gap-score-badge">
              {criterion.currentScore >= 80 ? (
                <CheckCircle2 size={14} strokeWidth={2} color="#059669" />
              ) : criterion.currentScore >= 50 ? (
                <AlertTriangle size={14} strokeWidth={2} color="#D97706" />
              ) : (
                <AlertOctagon size={14} strokeWidth={2} color="#E11D48" />
              )}
              <span className="criterion-gap-score-text apple-tabular">{criterion.currentScore}%</span>
            </div>
            <h3 className="criterion-gap-label">{criterion.criterionLabel}</h3>
            <span className="criterion-gap-weight apple-tabular">{Math.round((criterion.currentScore / 100) * criterion.weight)}/{criterion.weight} pts</span>
          </div>

          <p className="criterion-gap-summary">{criterion.summary}</p>

          {criterion.weakQuestions && criterion.weakQuestions.length > 0 && (
            <div className="criterion-gap-questions">
              <button
                className="criterion-gap-view-questions-btn"
                onClick={() => onOpenWeakQuestionsModal?.(criterion, criterion.weakQuestions)}
                title="View all weak questions for this criterion"
              >
                <span className="criterion-gap-questions-text">
                  Inspect weak questions ({criterion.weakQuestions.length})
                </span>
                <ArrowUpRight size={14} strokeWidth={2} />
              </button>
            </div>
          )}
        </div>
      ))}

      <style>{`
        .criterion-gaps-renderer {
          display: flex;
          flex-direction: column;
          gap: 12px;
          margin-top: 8px;
        }
        .criterion-gap-card {
          background: var(--surface-subtle);
          border: 1px solid var(--border);
          border-radius: 10px;
          padding: 14px;
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .criterion-gap-header {
          display: flex;
          align-items: flex-start;
          gap: 12px;
          flex-wrap: wrap;
        }
        .criterion-gap-score-badge {
          display: flex;
          align-items: center;
          gap: 4px;
          font-weight: 700;
          font-size: 13px;
          color: var(--text);
          min-width: 50px;
        }
        .criterion-gap-score-text {
          font-size: 11px;
          font-weight: 600;
          color: var(--text-muted);
        }
        .criterion-gap-label {
          flex: 1;
          min-width: 260px;
          margin: 0;
          font-size: 13px;
          font-weight: 700;
          color: var(--text);
          line-height: 1.35;
          overflow-wrap: anywhere;
        }
        .criterion-gap-weight {
          font-size: 11px;
          font-weight: 600;
          color: var(--text-muted);
          white-space: nowrap;
          margin-left: auto;
        }
        .criterion-gap-summary {
          margin: 0;
          font-size: 12.5px;
          color: var(--text-secondary);
          line-height: 1.5;
        }
        .criterion-gap-questions {
          display: flex;
          flex-direction: column;
          gap: 8px;
        }
        .criterion-gap-view-questions-btn {
          display: flex;
          align-items: center;
          justify-content: flex-start;
          gap: 10px;
          padding: 10px 12px;
          background: rgba(0, 107, 166, 0.08);
          border: 1px solid rgba(0, 107, 166, 0.2);
          border-radius: 8px;
          cursor: pointer;
          font-size: 13px;
          font-weight: 600;
          color: var(--kp-blue);
          transition: all 0.15s;
          text-align: left;
          font-family: inherit;
        }
        .criterion-gap-view-questions-btn:hover {
          background: rgba(0, 107, 166, 0.15);
          border-color: rgba(0, 107, 166, 0.3);
          box-shadow: 0 2px 6px rgba(0, 107, 166, 0.1);
        }
        .criterion-gap-questions-icon {
          font-size: 14px;
          flex-shrink: 0;
        }
        .criterion-gap-questions-text {
          flex: 1;
        }
        .criterion-gap-questions-arrow {
          flex-shrink: 0;
          font-weight: 600;
          color: var(--kp-blue);
        }
      `}</style>
    </div>
  );
}
