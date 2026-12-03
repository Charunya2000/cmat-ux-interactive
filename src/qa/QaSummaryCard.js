/**
 * QaSummaryCard.js
 * QA chat result card: readiness ring + issue counts with an entry point into the Manuscript review.
 */

import { motion } from "framer-motion";
import { ArrowUpRight, BookOpenCheck } from "lucide-react";
import { APPLE_SPRING, RadialScoreRing } from "../components/AppleMotionPrimitives.js";

export function QaSummaryCard({ snapshot, canAct, onOpenManuscript, onPromptClick }) {
  if (!snapshot) return null;
  const hasSeverity = snapshot.high != null;
  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={APPLE_SPRING}
      className="kp-result-card"
    >
      <div className="kp-result-hero">
        <RadialScoreRing value={snapshot.readiness} max={100} size={78} suffix="" sublabel="READY" />
        <div className="kp-result-hero-copy">
          <div className="wb-pill-row">
            <span className="wb-chip emerald">{snapshot.heading}</span>
            {snapshot.total != null ? (
              <span className="wb-chip neutral apple-tabular">
                {snapshot.total} {snapshot.total === 1 ? "finding" : "findings"}
              </span>
            ) : null}
          </div>
          <div className="kp-result-title">Readiness {snapshot.readiness}/100</div>
          <div className="kp-qa-counts">
            {hasSeverity ? (
              <>
                <span className="kp-qa-count high">
                  <strong className="apple-tabular">{snapshot.high}</strong> High
                </span>
                <span className="kp-qa-count medium">
                  <strong className="apple-tabular">{snapshot.medium}</strong> Medium
                </span>
                <span className="kp-qa-count low">
                  <strong className="apple-tabular">{snapshot.low}</strong> Low
                </span>
              </>
            ) : snapshot.immediate != null ? (
              <>
                <span className="kp-qa-count high">
                  <strong className="apple-tabular">{snapshot.immediate}</strong> Immediate
                </span>
                <span className="kp-qa-count low">
                  <strong className="apple-tabular">{snapshot.lessAttention}</strong> Less attention
                </span>
              </>
            ) : null}
          </div>
        </div>
      </div>
      <div className="kp-result-actions">
        <button
          type="button"
          className="wb-btn-primary kp-result-primary"
          disabled={!canAct}
          onClick={onOpenManuscript}
        >
          <BookOpenCheck size={14} strokeWidth={1.9} />
          <span>Open manuscript review</span>
        </button>
        <button
          type="button"
          className="wb-action-pill"
          disabled={!canAct}
          onClick={() => onPromptClick?.("What should I fix first?")}
        >
          <span>What should I fix first?</span>
          <ArrowUpRight size={13} />
        </button>
      </div>
      <div className="kp-result-footnote">
        Edit answers, apply rewrites, compare with Pre-QA and export Word/Excel from the manuscript review.
      </div>
    </motion.div>
  );
}
