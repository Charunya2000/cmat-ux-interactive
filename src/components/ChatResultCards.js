/**
 * ChatResultCards.js
 * Shared pieces for assistant answers: per-answer actions (copy, regenerate, download)
 * and the CopyButton used by each agent's result card.
 * Agent-specific result cards live with their agent:
 *   src/intake/IntakeResultCard.js, src/qa/QaSummaryCard.js, src/scoring/ScoreSummaryCard.js
 */

import { useState } from "react";
import { Check, Copy, Download, RotateCcw } from "lucide-react";
import { cleanAnswerText, exportFileName } from "./chatInteractions.js";

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function CopyButton({ text = "", label = "Copy", className = "wb-action-pill", iconSize = 13 }) {
  const [copied, setCopied] = useState(false);
  if (!text) return null;
  return (
    <button
      type="button"
      className={className}
      onClick={async () => {
        if (await copyToClipboard(cleanAnswerText(text))) {
          setCopied(true);
          setTimeout(() => setCopied(false), 1800);
        }
      }}
      title={label}
    >
      {copied ? <Check size={iconSize} strokeWidth={2.3} /> : <Copy size={iconSize} strokeWidth={1.8} />}
      <span>{copied ? "Copied" : label}</span>
    </button>
  );
}

export function MessageActions({ text = "", agentKey = "cmat", fileBaseName = "", onRegenerate }) {
  const clean = cleanAnswerText(text);
  if (!clean) return null;

  const handleDownload = () => {
    const blob = new Blob([clean], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = exportFileName(fileBaseName, agentKey);
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  return (
    <div className="kp-msg-actions" role="toolbar" aria-label="Answer actions">
      <CopyButton text={text} label="Copy" className="kp-msg-action" iconSize={12.5} />
      {onRegenerate ? (
        <button type="button" className="kp-msg-action" onClick={onRegenerate} title="Run this request again">
          <RotateCcw size={12.5} strokeWidth={1.9} />
          <span>Regenerate</span>
        </button>
      ) : null}
      <button type="button" className="kp-msg-action" onClick={handleDownload} title="Download as Markdown">
        <Download size={12.5} strokeWidth={1.9} />
        <span>Download</span>
      </button>
    </div>
  );
}
