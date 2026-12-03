/**
 * StudioWorkbench.js
 * QA manuscript review host. The chat is the primary surface for every agent;
 * QA users can swap the conversation for the question-by-question manuscript reader
 * from the chat header ("Open manuscript review") and come back with "Back to chat".
 */

import { Suspense, lazy } from "react";
import { motion } from "framer-motion";
import { FilePlus2, Layers } from "lucide-react";
import { APPLE_SPRING } from "./AppleMotionPrimitives.js";
import { ErrorBoundary } from "./ErrorBoundary.js";

const QaReaderPane = lazy(() => import("../qa/QaReaderPane.js"));

function ManuscriptEmptyState({ onAttach }) {
  return (
    <div className="wb-preflight">
      <div className="wb-preflight-stack">
        <motion.div
          initial={{ opacity: 0, y: 10, scale: 0.985 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={APPLE_SPRING}
          className="wb-preflight-card"
        >
          <div className="wb-preflight-icon">
            <Layers size={22} strokeWidth={1.7} />
          </div>
          <div className="wb-eyebrow">QA Manuscript Reader</div>
          <h3 className="wb-preflight-title">Question-by-Question Style &amp; Compliance Review</h3>
          <p className="wb-preflight-desc">
            Upload a Word (.docx) or Excel (.xlsx) draft proposal to inspect every question, preview Kaiser
            Permanente style revisions, compare against Pre-QA, and export highlighted Word comments.
          </p>
          <div className="wb-preflight-actions">
            <button type="button" className="wb-btn-primary" onClick={onAttach}>
              <FilePlus2 size={14} strokeWidth={1.9} />
              <span>Upload Packet Files</span>
            </button>
          </div>
        </motion.div>
      </div>
    </div>
  );
}

export function QaManuscriptWorkbench({ uploadedFiles = [], sessionKey, filePassword = "", onAttach }) {
  if (!uploadedFiles.length) return <ManuscriptEmptyState onAttach={onAttach} />;

  return (
    <div className="wb-qa-host">
      <ErrorBoundary compact title="Document Reader encountered a display error">
        <Suspense
          fallback={
            <div className="qa-reader-loading">
              <span className="apple-reasoning-orbit" />
              <span>Opening Manuscript Reader…</span>
            </div>
          }
        >
          <QaReaderPane uploadedFiles={uploadedFiles} sessionKey={sessionKey} filePassword={filePassword} />
        </Suspense>
      </ErrorBoundary>
    </div>
  );
}
