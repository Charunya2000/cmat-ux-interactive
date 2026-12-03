/**
 * IntakeResultCard.js
 * Intake chat result card: consultant recommendation with click-to-correct fields and assignment actions.
 */

import { motion } from "framer-motion";
import { ArrowUpRight, Check, CheckCircle2, Pencil, SlidersHorizontal, Sparkles, Users } from "lucide-react";
import { APPLE_SPRING, RadialScoreRing } from "../components/AppleMotionPrimitives.js";
import { CopyButton } from "../components/ChatResultCards.js";

/** Parses an Intake consultant recommendation reply (see src/intake/runIntakeTask.js). */
export function parseIntakeSnapshot(content = "") {
  const text = String(content || "");
  const recMatch = text.match(/\*\*Recommended Proposal Consultant:\s*([^*]+)\*\*/i);
  if (!recMatch) return null;

  const inputsLine = text.match(/\*\*Inputs\*\*:\s*([^\n]+)/i)?.[1] || "";
  const inputs = inputsLine.split(";").map((p) => p.trim().replace(/\.$/, ""));
  const levelMatch =
    text.match(/Complexity(?:\s*level)?[:\s*]+Level\s*(\d)\b/i) ||
    text.match(/\bLevel\s*(\d)\s*(?:\/|of)\s*5\b/i) ||
    text.match(/;\s*Level\s*(\d)\s*;/i);

  return {
    leadName: recMatch[1].trim(),
    leadCapsule: text.match(/-\s*\*\*Capsule\*\*:\s*([^\n.]+)/i)?.[1]?.trim() || "",
    leadFit: Number(text.match(/-\s*\*\*Fit\*\*:\s*(\d+)%/i)?.[1] ?? NaN),
    leadWhy: text.match(/-\s*\*\*Why\*\*:\s*([^\n]+)/i)?.[1]?.trim().replace(/\.$/, "") || "",
    supportText: text.match(/-\s*\*\*Support\*\*:\s*([^\n.]+)/i)?.[1]?.trim() || "",
    complexityLevel: levelMatch ? Number(levelMatch[1]) : null,
    client: text.match(/\*\*Client(?:\s*\/\s*Group)?\*\*:\s*([^\n]+)/i)?.[1]?.trim() || "",
    markets: inputs[0] || "",
    businessLine: inputs[1] || "",
    opportunityType: inputs[2] || "",
    requestType: text.match(/\*\*Request type\*\*:\s*([^\n]+)/i)?.[1]?.trim() || "",
    responseItems: text.match(/(\d+)\s+response items/i)?.[1] || "",
    rawMemo: text,
  };
}

const INTAKE_CORRECTABLE_FIELDS = [
  { key: "client", label: "Client", prompt: "Update client to [actual client]" },
  { key: "markets", label: "Market", prompt: "Update market region to [actual market]" },
  { key: "businessLine", label: "Business line", prompt: "Update business line to [actual business type]" },
  { key: "opportunityType", label: "Opportunity", prompt: "Update opportunity type to [actual opportunity type]" },
  { key: "requestType", label: "Request", prompt: "Update request type to [actual request type]" },
];

export function IntakeResultCard({ snapshot, decision, canAct, onPromptClick, onApprove, onOpenRules }) {
  if (!snapshot) return null;
  const fields = INTAKE_CORRECTABLE_FIELDS.filter((f) => snapshot[f.key] && snapshot[f.key] !== "Not detected");
  const approved = decision === "approved";

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={APPLE_SPRING}
      className="kp-result-card"
    >
      <div className="kp-result-hero">
        {Number.isFinite(snapshot.leadFit) ? (
          <RadialScoreRing value={snapshot.leadFit} max={100} size={78} sublabel="FIT" tone="blue" />
        ) : null}
        <div className="kp-result-hero-copy">
          <div className="wb-pill-row">
            <span className="wb-chip blue">Recommended Lead PC</span>
            {snapshot.leadCapsule ? <span className="wb-chip neutral">{snapshot.leadCapsule}</span> : null}
            {snapshot.complexityLevel != null ? (
              <span className={`wb-chip ${snapshot.complexityLevel >= 4 ? "amber" : "neutral"}`}>
                Complexity L{snapshot.complexityLevel}
              </span>
            ) : null}
            {approved ? (
              <span className="wb-chip emerald">
                <CheckCircle2 size={11} strokeWidth={2.2} /> Approved
              </span>
            ) : null}
          </div>
          <div className="kp-result-title">{snapshot.leadName}</div>
          {snapshot.leadWhy ? <div className="kp-result-sub">{snapshot.leadWhy}</div> : null}
          {snapshot.supportText ? (
            <div className="wb-support-line">
              <Users size={13} strokeWidth={1.8} />
              <span>
                Support: <strong>{snapshot.supportText}</strong>
              </span>
            </div>
          ) : null}
        </div>
      </div>

      {fields.length > 0 && (
        <div className="kp-result-fields">
          <div className="kp-result-fields-label">Detected inputs · click to correct</div>
          <div className="kp-result-field-grid">
            {fields.map((field) => (
              <button
                key={field.key}
                type="button"
                className="kp-result-field"
                disabled={!canAct}
                onClick={() => onPromptClick?.(field.prompt)}
                title={canAct ? `Correct ${field.label.toLowerCase()} and recalculate` : "Attach the packet to make corrections"}
              >
                <span className="kp-result-field-key">{field.label}</span>
                <span className="kp-result-field-value">{snapshot[field.key]}</span>
                <Pencil size={11} strokeWidth={2} className="kp-result-field-edit" />
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="kp-result-actions">
        <button
          type="button"
          className="wb-btn-primary kp-result-primary"
          disabled={!canAct || approved}
          onClick={() => onApprove?.(snapshot)}
        >
          {approved ? <Check size={14} strokeWidth={2.2} /> : <CheckCircle2 size={14} strokeWidth={2} />}
          <span>{approved ? "Assignment approved" : "Approve assignment"}</span>
        </button>
        <button
          type="button"
          className="wb-action-pill"
          disabled={!canAct}
          onClick={() => onPromptClick?.(`Why was ${snapshot.leadName} selected?`)}
        >
          <Sparkles size={13} strokeWidth={1.8} />
          <span>Explain selection</span>
        </button>
        <button
          type="button"
          className="wb-action-pill"
          disabled={!canAct}
          onClick={() => onPromptClick?.("Flag risks and red flags")}
        >
          <span>Check PTO &amp; risks</span>
          <ArrowUpRight size={13} />
        </button>
        <CopyButton text={snapshot.rawMemo} label="Copy brief" />
        {onOpenRules ? (
          <button type="button" className="wb-action-pill" onClick={onOpenRules}>
            <SlidersHorizontal size={13} strokeWidth={1.8} />
            <span>Rules</span>
          </button>
        ) : null}
      </div>
    </motion.div>
  );
}
