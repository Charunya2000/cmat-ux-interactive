import { useMemo, useState } from "react";
import { ArrowLeft, CheckCircle2, ListChecks, LoaderCircle, PencilLine, ShieldCheck } from "lucide-react";
import { approveRubricGuide } from "../intake/llmClient.js";
import { APPROVED_GUIDE_SCORE_PROMPT, buildScoringBasis, criterionGuideStatus, initialGuideSelection, parseRubricGuidePrompt, summarizeGuideSelection } from "./rubricGuide.js";

export { parseRubricGuidePrompt };

const STATUS_LABELS = {
  rubric: "Defined by rubric",
  approved: "Using approved suggestions",
  provisional: "Provisional",
  post: "Assessed after submission",
};

function plural(count, word) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function ScoringBasisSummary({ basis, approved }) {
  return (
    <div className="kp-rubric-basis" aria-label="What the proposal will be scored against">
      <p className="kp-rubric-basis-lead">
        {approved ? "Scored against" : "The proposal will be scored against"}{" "}
        <strong>{basis.scoredCount} {basis.scoredCount === 1 ? "criterion" : "criteria"}</strong> worth{" "}
        <strong>{basis.scoredPoints} pts</strong>
        {basis.addedCount ? <>, including <strong>{plural(basis.addedCount, "approved suggestion")}</strong></> : null}.
        {basis.excluded.length ? ` ${basis.excluded.map((c) => `“${c.label}”`).join(", ")} ${basis.excluded.length === 1 ? "is" : "are"} excluded (assessed after submission).` : ""}
      </p>
      <ol className="kp-rubric-basis-list">
        {basis.criteria.map((criterion) => (
          <li key={criterion.id} className={`is-${criterion.kind}`}>
            <div className="kp-rubric-basis-head">
              <strong>{criterion.label}</strong>
              <span>{criterion.kind === "post" ? "Excluded" : `${criterion.weight} pts`}</span>
            </div>
            {criterion.kind === "post" ? (
              <p className="kp-rubric-basis-note">Not part of the document score.</p>
            ) : (
              <>
                {criterion.rubricItems.length ? (
                  <p><span className="kp-rubric-guide-tag">From rubric</span> {criterion.rubricItems.join(" · ")}</p>
                ) : null}
                {criterion.addedItems.length ? (
                  <p><span className="kp-rubric-guide-tag suggested">You approved</span> {criterion.addedItems.join(" · ")}</p>
                ) : null}
                {criterion.kind === "provisional" ? (
                  <p className="kp-rubric-basis-note">Only the criterion title. Scored broadly and marked provisional.</p>
                ) : null}
              </>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

export function RubricGuideCard({ guide, canAct, onPromptClick }) {
  const initial = useMemo(() => initialGuideSelection(guide), [guide]);
  const [selected, setSelected] = useState(initial.selected);
  const [drafts, setDrafts] = useState(initial.drafts);
  const [editing, setEditing] = useState({});
  const [busy, setBusy] = useState(false);
  const [approved, setApproved] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");

  const summary = summarizeGuideSelection(guide, selected, drafts);
  const basis = useMemo(() => buildScoringBasis(guide, selected, drafts), [guide, selected, drafts]);
  const showBasis = confirming || approved;
  const locked = !canAct || busy || approved || confirming;
  const allSuggestionIds = guide.criteria.flatMap((criterion) => (criterion.suggestedLookFors || []).map((item) => item.id));
  const isReReview = Boolean(guide.approved);

  const toggle = (id) => {
    setError("");
    setSelected((current) => ({ ...current, [id]: !current[id] }));
  };
  const setAll = (value) => {
    setError("");
    setSelected(Object.fromEntries(allSuggestionIds.map((id) => [id, value])));
  };

  const reviewBasis = () => {
    if (summary.emptyDrafts.length) {
      setError("A selected suggestion has no wording. Add text or untick it before approving.");
      return;
    }
    setError("");
    setEditing({});
    setConfirming(true);
  };

  const approve = async () => {
    setBusy(true);
    setError("");
    try {
      await approveRubricGuide({
        guideId: guide.guideId,
        selectedSuggestions: allSuggestionIds
          .filter((id) => selected[id])
          .map((id) => ({ id, text: String(drafts[id] || "").trim() })),
      });
      setApproved(true);
      setConfirming(false);
      onPromptClick?.(APPROVED_GUIDE_SCORE_PROMPT);
    } catch (err) {
      setError(err?.message || "Could not save the scoring guide approval.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={`kp-rubric-guide${approved ? " is-approved" : ""}`} aria-label="Review scoring guide">
      <header className="kp-rubric-guide-header">
        <span className="kp-rubric-guide-icon" aria-hidden="true">{showBasis ? <ListChecks size={18} /> : <ShieldCheck size={18} />}</span>
        <div>
          <strong>{approved ? "Scoring basis" : confirming ? "Confirm what will be scored" : isReReview ? "Confirm the scoring guide" : "Review the scoring guide"}</strong>
          <p>
            {approved
              ? "This is exactly what the proposal was measured against."
              : confirming
                ? "Check this summary. Nothing outside it affects the score."
                : "Items quoted from the rubric always count. Tick any suggestions you also want to count; unticked ones are ignored."}
          </p>
        </div>
      </header>

      {showBasis ? <ScoringBasisSummary basis={basis} approved={approved} /> : (
      <>
      <div className="kp-rubric-guide-summary" role="status">
        <span>{summary.criteria} {summary.criteria === 1 ? "criterion" : "criteria"}</span>
        {summary.suggestions ? <span>{summary.chosen} of {plural(summary.suggestions, "suggestion")} selected</span> : null}
        {summary.provisional ? <span className="is-warn">{summary.provisional} provisional</span> : <span className="is-good">All criteria have a scoring basis</span>}
        {summary.suggestions && !approved ? (
          <span className="kp-rubric-guide-bulk">
            <button type="button" disabled={locked} onClick={() => setAll(true)}>Select all</button>
            <button type="button" disabled={locked} onClick={() => setAll(false)}>Clear</button>
          </span>
        ) : null}
      </div>

      <div className="kp-rubric-guide-list">
        {guide.criteria.map((criterion) => {
          const status = criterionGuideStatus(criterion, selected);
          return (
            <article className={`kp-rubric-guide-criterion is-${status.kind}`} key={criterion.id}>
              <div className="kp-rubric-guide-title">
                <strong>{criterion.label}</strong>
                <span className="kp-rubric-guide-meta">
                  <span className={`kp-rubric-guide-status is-${status.kind}`}>{STATUS_LABELS[status.kind]}</span>
                  <span className="kp-rubric-guide-weight">{criterion.weight} pts</span>
                </span>
              </div>

              {criterion.explicitLookFors?.length > 0 ? (
                <div className="kp-rubric-guide-explicit">
                  <span className="kp-rubric-guide-tag">From rubric</span>
                  {[...new Set(criterion.explicitLookFors.map((item) => (item.text || item.sourceQuote || "").trim()))]
                    .filter(Boolean)
                    .map((text) => (
                      <p key={`${criterion.id}-explicit-${text}`}><q>{text}</q></p>
                    ))}
                </div>
              ) : null}

              {criterion.suggestedLookFors?.length > 0 ? (
                <div className="kp-rubric-guide-suggestions">
                  <span className="kp-rubric-guide-tag suggested">Suggested · optional</span>
                  {criterion.suggestedLookFors.map((item) => {
                    const checked = Boolean(selected[item.id]);
                    const inputId = `rubric-suggestion-${item.id}`;
                    const isEditing = checked && editing[item.id];
                    const empty = checked && !String(drafts[item.id] ?? "").trim();
                    return (
                      <div key={item.id} className={`kp-rubric-guide-suggestion${checked ? " is-checked" : ""}`}>
                        <input type="checkbox" id={inputId} checked={checked} disabled={locked} onChange={() => toggle(item.id)} />
                        <div className="kp-rubric-guide-suggestion-copy">
                          {isEditing ? (
                            <textarea
                              rows={2}
                              value={drafts[item.id] || ""}
                              disabled={locked}
                              aria-invalid={empty || undefined}
                              aria-label={`Edit suggestion for ${criterion.label}`}
                              onChange={(event) => {
                                setError("");
                                setDrafts((current) => ({ ...current, [item.id]: event.target.value }));
                              }}
                            />
                          ) : (
                            <label htmlFor={inputId}>{drafts[item.id] || item.text}</label>
                          )}
                          {item.reason ? <small>{item.reason}</small> : null}
                          {checked && !approved ? (
                            <button
                              type="button"
                              className="kp-rubric-guide-edit"
                              disabled={locked || (isEditing && empty)}
                              onClick={() => setEditing((current) => ({ ...current, [item.id]: !current[item.id] }))}
                            >
                              <PencilLine size={12} aria-hidden="true" />
                              {isEditing ? "Done" : "Edit wording"}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : null}

              {status.kind === "provisional" ? (
                <p className="kp-rubric-guide-provisional">
                  The rubric doesn't say what to look for here. It will still be scored broadly, but marked provisional for human review.
                </p>
              ) : null}
              {status.kind === "post" ? (
                <p className="kp-rubric-guide-post">
                  Interviews and presentations are evaluated after submission, so this criterion is usually excluded from the document score.
                </p>
              ) : null}
            </article>
          );
        })}
      </div>
      </>
      )}

      {error ? <p className="kp-rubric-guide-error" role="alert">{error}</p> : null}

      <div className="kp-rubric-guide-actions">
        {approved ? (
          <p className="kp-rubric-guide-done" role="status">
            <CheckCircle2 size={15} aria-hidden="true" /> Guide approved. Scoring has started.
          </p>
        ) : confirming ? (
          <span className="kp-rubric-guide-confirm-actions">
            <button type="button" className="wb-btn-primary kp-rubric-guide-approve" disabled={!canAct || busy} onClick={approve}>
              {busy ? <LoaderCircle size={15} className="kp-rubric-guide-spinner" aria-hidden="true" /> : <CheckCircle2 size={15} aria-hidden="true" />}
              <span>{busy ? "Saving approval…" : "Confirm and score"}</span>
            </button>
            <button type="button" className="kp-rubric-guide-back" disabled={busy} onClick={() => setConfirming(false)}>
              <ArrowLeft size={14} aria-hidden="true" /> Back to edit
            </button>
          </span>
        ) : (
          <button type="button" className="wb-btn-primary kp-rubric-guide-approve" disabled={locked} onClick={reviewBasis}>
            <ListChecks size={15} aria-hidden="true" />
            <span>Review what will be scored</span>
          </button>
        )}
        <p className="kp-rubric-guide-footnote">
          Your choices are saved for this rubric and pre-ticked next time. You'll confirm them on every scoring run.
        </p>
      </div>
    </section>
  );
}
