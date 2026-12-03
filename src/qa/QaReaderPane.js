/**
 * QaReaderPane.js
 * Dedicated Question-by-Question QA Document Reader, AI Style Reviewer, Pre-QA Comparator, and Word/Excel Exporter.
 */

import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import {
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  FileSpreadsheet,
  FileText,
  GitCompareArrows,
  Lightbulb,
  Loader2,
  RotateCcw,
  X,
  XCircle,
} from "lucide-react";
import {
  isParserPasswordError,
  parseFilesWithBackend,
  answerCustomQaQuestion,
  addWordComments,
  loadQaSessions,
  saveQaSession,
  compareQaReviews,
} from "../intake/llmClient.js";
import { runQaReview } from "./qaEngine.js";
import { buildXlsx, XLSX_MIME } from "../intake/spreadsheet.js";
import { escapeHtml, isTableRow, MarkdownTable } from "../components/MarkdownPrimitives.js";
import { useEscapeKey } from "../components/useEscapeKey.js";
import { appConfirm, appNotify } from "../components/AppDialog.js";
import {
  QA_STATUS,
  QA_STATUS_LABELS,
  splitNumberedReviewSections,
  computeQaContentHash,
  resolveQaRecord,
  buildQaItemReviewRequest,
  buildQaScopedChatRequest,
  cleanSuggestedRevisionText,
  extractQaItems,
  extractSuggestedRevision,
  inferQaStatusFromReview,
  isFailedQaReviewText,
  isLessAttention,
  isRewriteRequest,
  normalizeInlineLetteredList,
  normalizeQaItems,
  primaryQaResponseIndex,
  withoutInFlightQaState,
  qaItemStatus,
  relevantQaIssues,
  splitHighlightedSegments,
} from "./qaReaderUtils.js";

export { extractQaItems, normalizeQaItems };

const QA_READER_STATE_CACHE = new Map();
const QA_SAVE_QUEUES = new Map();
const fileIds = new WeakMap();
let nextFileId = 0;
const qaFileListSignature = (files) => files.map((file) => {
  if (!fileIds.has(file)) fileIds.set(file, ++nextFileId);
  return fileIds.get(file);
}).join("|");

const SEVERITY_COLOR = { High: "var(--kp-bad)", Medium: "var(--kp-warn)", Low: "var(--kp-good)" };
const SEVERITY_BG = { High: "var(--kp-bad-soft)", Medium: "var(--kp-warn-soft)", Low: "var(--kp-good-soft)" };

function renderHighlightedText(text, terms = []) {
  const source = String(text || "");
  const segments = splitHighlightedSegments(source, terms);
  if (!segments) return source;
  return segments.map((segment, index) =>
    segment.matched ? (
      <mark key={index} className="qa-inline-highlight">{segment.text}</mark>
    ) : (
      <span key={index}>{segment.text}</span>
    )
  );
}

function QaNavPane({
  urgent,
  items,
  activeId,
  statusById,
  userEditsById,
  highlightTermsById,
  autoRecommendationById,
  onSelect,
  onClearActive,
  onSetStatus,
  onEditFinalAnswer,
  onEditUserComment,
  onUseRecommendedText,
  onUseOriginalText,
  hasPreQaForFile,
  onShowPreQa,
  onCompare,
  comparingId,
}) {
  const [statusFilter, setStatusFilter] = useState("all");
  const [gridOffset, setGridOffset] = useState(0);
  const [zoomItemId, setZoomItemId] = useState(null);
  const GRID_PAGE = 25;
  const cardRefs = useRef({});
  const gridRefs = useRef({});

  const itemIdsKey = items.map((item) => item.id).join(",");
  useEffect(() => {
    setStatusFilter("all");
    setGridOffset(0);
  }, [itemIdsKey]);

  const counts = {
    all: items.length,
    [QA_STATUS.TODO]: items.filter((item) => qaItemStatus(statusById, item.id) === QA_STATUS.TODO).length,
    [QA_STATUS.FLAGGED]: items.filter((item) => qaItemStatus(statusById, item.id) === QA_STATUS.FLAGGED).length,
    [QA_STATUS.COMPLETED]: items.filter((item) => qaItemStatus(statusById, item.id) === QA_STATUS.COMPLETED).length,
  };
  const displayItems =
    statusFilter === "all"
      ? items
      : items.filter((item) => qaItemStatus(statusById, item.id) === statusFilter);
  const total = displayItems.length;
  const activeIndex = displayItems.findIndex((item) => item.id === activeId);

  useEffect(() => {
    setGridOffset(0);
  }, [statusFilter]);

  // Only on tab/filter changes: status updates from a finished review must not unselect the item being read.
  const hiddenActiveRef = useRef(false);
  hiddenActiveRef.current = Boolean(activeId) && activeIndex < 0;
  useEffect(() => {
    if (hiddenActiveRef.current) onClearActive?.();
  }, [statusFilter, itemIdsKey]);

  useEffect(() => {
    if (!activeId) return;
    const idx = displayItems.findIndex((item) => item.id === activeId);
    if (idx < 0) return;
    setGridOffset((prev) => {
      if (idx >= prev && idx < prev + GRID_PAGE) return prev;
      return Math.floor(idx / GRID_PAGE) * GRID_PAGE;
    });
  }, [activeId, itemIdsKey, statusFilter]);

  const go = (offset) => {
    if (!displayItems.length) return;
    const currentIndex = activeIndex >= 0 ? activeIndex : 0;
    const nextIndex = Math.max(0, Math.min(displayItems.length - 1, currentIndex + offset));
    onSelect(displayItems[nextIndex].id);
  };

  useEffect(() => {
    if (!activeId) return;
    const activeCard = cardRefs.current[activeId];
    const activeGridBox = gridRefs.current[activeId];
    window.requestAnimationFrame(() => {
      activeCard?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      activeGridBox?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    });
  }, [activeId, statusFilter, itemIdsKey]);

  const selectFromGrid = (id) => {
    if (!displayItems.some((item) => item.id === id)) {
      setStatusFilter("all");
    }
    onSelect(id);
  };

  const activeItem = displayItems.find((item) => item.id === activeId) || null;
  const zoomRec = zoomItemId ? autoRecommendationById[zoomItemId] : null;
  const zoomQItem = zoomItemId ? items.find((i) => i.id === zoomItemId) : null;
  useEscapeKey(Boolean(zoomRec && zoomQItem), () => setZoomItemId(null));

  return (
    <>
      {zoomRec && zoomQItem && (
        <div className="qa-zoom-overlay" onClick={() => setZoomItemId(null)}>
          <div role="dialog" aria-modal="true" aria-labelledby="qa-zoom-title" className="qa-zoom-modal" onClick={(e) => e.stopPropagation()}>
            <div className="qa-zoom-modal-header">
              <div>
                <div role="heading" aria-level="2" id="qa-zoom-title" className="qa-zoom-modal-title">AI Recommendation — Q{zoomQItem.displayNumber || zoomQItem.id}</div>
                <div className="qa-zoom-modal-subtitle">Side-by-side comparison · Original vs. AI Suggested</div>
              </div>
              <button className="qa-zoom-close" onClick={() => setZoomItemId(null)} title="Close" aria-label="Close"><X size={14} /></button>
            </div>
            <div className="qa-zoom-body">
              <div className="qa-zoom-col">
                <div className="qa-zoom-col-header">
                  <span className="qa-zoom-col-label">Original</span>
                  <span className="qa-zoom-col-badge original">Current text</span>
                </div>
                <div className="qa-zoom-col-text">{zoomRec.original || "No original response text."}</div>
              </div>
              <div className="qa-zoom-col">
                <div className="qa-zoom-col-header">
                  <span className="qa-zoom-col-label">Suggested</span>
                  <span className="qa-zoom-col-badge suggested">AI revised</span>
                </div>
                <div className="qa-zoom-col-text">{zoomRec.suggested}</div>
              </div>
            </div>
            <div className="qa-zoom-footer">
              <span className="qa-zoom-footer-hint">Choose which version to use as the final answer for this question.</span>
              <button
                className="qa-zoom-action-btn primary"
                onClick={() => {
                  onUseRecommendedText(zoomItemId);
                  setZoomItemId(null);
                }}
              >
                Use suggested text
              </button>
              <button
                className="qa-zoom-action-btn secondary"
                onClick={() => {
                  onUseOriginalText(zoomItemId);
                  setZoomItemId(null);
                }}
              >
                Keep original
              </button>
              <button className="qa-zoom-action-btn ghost" onClick={() => setZoomItemId(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
      <div className="qa-nav-pane">
        <div className="qa-nav-header">
          <span className={`qa-nav-title ${urgent ? "urgent" : "calm"}`}>
            {urgent ? "Immediate" : "Less Attention"}
          </span>
          <span className="qa-nav-counter">{total} shown / {items.length}</span>
          <div className="qa-nav-btns">
            <button className="qa-nav-btn" title="Previous" onClick={() => go(-1)} disabled={total === 0 || activeIndex <= 0}>{"<"}</button>
            <button className="qa-nav-btn" title="Next" onClick={() => go(1)} disabled={total === 0 || activeIndex < 0 || activeIndex >= total - 1}>{">"}</button>
          </div>
        </div>

        <div className="qa-nav-section-block">
          <div className="qa-nav-filter-row">
            <span className="qa-nav-filter-label">Status</span>
            <div className="qa-status-filters">
              {[
                ["all", "All"],
                [QA_STATUS.TODO, QA_STATUS_LABELS[QA_STATUS.TODO]],
                [QA_STATUS.FLAGGED, QA_STATUS_LABELS[QA_STATUS.FLAGGED]],
                [QA_STATUS.COMPLETED, QA_STATUS_LABELS[QA_STATUS.COMPLETED]],
              ].map(([key, label]) => (
                <button
                  key={key}
                  className={`qa-status-filter${statusFilter === key ? " active" : ""}`}
                  onClick={() => setStatusFilter(key)}
                >
                  {label} {counts[key]}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="qa-nav-section-block">
          <div className="qa-nav-section-label">Question map</div>
          <div className="qa-question-map-row">
            <button
              className="qa-qmap-scroll-btn"
              title="Previous page"
              onClick={() => setGridOffset(Math.max(0, gridOffset - GRID_PAGE))}
              disabled={gridOffset === 0}
            >‹</button>
            <div className="qa-question-strip">
              {displayItems.slice(gridOffset, gridOffset + GRID_PAGE).map((item) => {
                const st = qaItemStatus(statusById, item.id);
                return (
                  <button
                    key={item.id}
                    className={`qa-grid-box status-${st}${activeId === item.id ? " active" : ""}`}
                    title={`Q${item.displayNumber || item.id} — ${QA_STATUS_LABELS[st]}`}
                    onClick={() => selectFromGrid(item.id)}
                    ref={(node) => {
                      if (node) gridRefs.current[item.id] = node;
                    }}
                  >
                    {item.displayNumber || item.id}
                  </button>
                );
              })}
            </div>
            <button
              className="qa-qmap-scroll-btn"
              title="Next page"
              onClick={() => setGridOffset(Math.min(Math.max(0, displayItems.length - GRID_PAGE), gridOffset + GRID_PAGE))}
              disabled={gridOffset + GRID_PAGE >= displayItems.length}
            >›</button>
          </div>
          {displayItems.length > 0 && (
            <div className="qa-qmap-counter">
              {gridOffset + 1}–{Math.min(gridOffset + GRID_PAGE, displayItems.length)} of {displayItems.length}
            </div>
          )}
        </div>

        <div className="qa-nav-body">
          {total === 0 ? (
            <div className="qa-nav-empty">No questions match this status filter.</div>
          ) : !activeItem ? (
            <div className="qa-nav-empty">Select a question from the map above to review.</div>
          ) : (() => {
            const item = activeItem;
            const status = qaItemStatus(statusById, item.id);
            const userEdits = userEditsById[item.id] || {};
            const highlightTerms = highlightTermsById[item.id] || [];
            return (
              <div className="qa-nav-card active open" ref={(node) => { if (node) cardRefs.current[item.id] = node; }}>
                <div className="qa-nav-section">
                  <div className="qa-nav-q-label" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <span>Question · Q{item.displayNumber || item.id}</span>
                    <div style={{ display: "flex", gap: 5, flexShrink: 0 }}>
                      {hasPreQaForFile && (
                        <button type="button" className="preqa-trigger-btn" onClick={() => onShowPreQa && onShowPreQa(item.id)}>
                          Pre-QA
                        </button>
                      )}
                      {hasPreQaForFile && (
                        <button
                          type="button"
                          className="compare-trigger-btn"
                          disabled={comparingId === item.id}
                          aria-label={comparingId === item.id ? "Comparing with Pre-QA" : "Compare with Pre-QA"}
                          onClick={() => onCompare && onCompare(item.id)}
                        >
                          {comparingId === item.id ? "…" : "Compare"}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="qa-nav-q-text">{renderHighlightedText(item.question, highlightTerms)}</div>
                  {item.responses && item.responses.length > 0 ? (
                    item.responses.map((response, index) => (
                      <div key={index}>
                        <div className="qa-nav-a-label">{response.label}</div>
                        {response.value ? (
                          <div className="qa-nav-a-text">{renderHighlightedText(response.value, highlightTerms)}</div>
                        ) : (
                          <div className="qa-nav-a-empty">No response provided</div>
                        )}
                      </div>
                    ))
                  ) : (
                    <div className="qa-nav-a-empty">No response provided</div>
                  )}
                  {item.comments && (
                    <>
                      <div className="qa-nav-a-label" style={{ color: "var(--kp-warn)" }}>Source comments</div>
                      <div className="qa-nav-a-text" style={{ color: "#92400E", background: "var(--kp-warn-soft)", padding: "5px 8px", borderRadius: 5 }}>
                        {renderHighlightedText(item.comments, highlightTerms)}
                      </div>
                    </>
                  )}
                  <div className="qa-nav-user-fields">
                    <div className="qa-nav-a-label">Final answer (for export)</div>
                    <textarea
                      className="qa-nav-input qa-nav-answer-input"
                      value={userEdits.finalAnswer || ""}
                      placeholder="Add the final answer you want in the export."
                      onChange={(event) => onEditFinalAnswer(item.id, event.target.value)}
                    />
                    <div className="qa-nav-a-label">User comment (for export)</div>
                    <textarea
                      className="qa-nav-input"
                      value={userEdits.userComment || ""}
                      placeholder="Add your reviewer note for this question."
                      onChange={(event) => onEditUserComment(item.id, event.target.value)}
                    />
                  </div>
                  {autoRecommendationById[item.id] && (
                    <div className="qa-auto-compare">
                      <div className="qa-auto-compare-title-row">
                        <div className="qa-auto-compare-title">AI Recommendation</div>
                        <button className="qa-zoom-btn" onClick={() => setZoomItemId(item.id)} title="Open full comparison view">
                          ⤢ Zoom
                        </button>
                      </div>
                      <div className="qa-auto-compare-grid">
                        <div className="qa-auto-compare-col">
                          <div className="qa-auto-compare-label">Original</div>
                          <div className="qa-auto-compare-text">{autoRecommendationById[item.id].original || "No original response text."}</div>
                        </div>
                        <div className="qa-auto-compare-col">
                          <div className="qa-auto-compare-label">Suggested</div>
                          <div className="qa-auto-compare-text">{autoRecommendationById[item.id].suggested}</div>
                        </div>
                      </div>
                      <div className="qa-auto-compare-actions">
                        <button className="qa-rewrite-btn apply" onClick={() => onUseRecommendedText(item.id)}>Use recommended text</button>
                        <button className="qa-rewrite-btn" onClick={() => onUseOriginalText(item.id)}>Use original text</button>
                      </div>
                      <div className="qa-comments-hint" style={{ marginTop: 6 }}>
                        Current final answer uses:{" "}
                        <strong>
                          {String(userEdits.finalAnswer || "").trim() === String(autoRecommendationById[item.id].original || "").trim()
                            ? "Original"
                            : "Suggested"}
                        </strong>
                      </div>
                    </div>
                  )}
                </div>
                <div className="qa-status-actions">
                  {[
                    [QA_STATUS.TODO, "Not reviewed"],
                    [QA_STATUS.FLAGGED, "Flag"],
                    [QA_STATUS.COMPLETED, "Complete"],
                  ].map(([nextStatus, label]) => (
                    <button
                      key={nextStatus}
                      className={`qa-status-action qa-status-${nextStatus}${status === nextStatus ? " active" : ""}`}
                      onClick={() => onSetStatus(item.id, nextStatus)}
                      title={`Mark Q${item.displayNumber || item.id} as ${QA_STATUS_LABELS[nextStatus]}`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            );
          })()}
        </div>
      </div>
    </>
  );
}

function renderLlmMarkdown(text) {
  if (!text) return null;

  const renderInline = (str) => {
    const parts = [];
    const re = /(\*\*\*(.+?)\*\*\*|\*\*(.+?)\*\*|\*(.+?)\*)/g;
    let last = 0;
    let match;
    while ((match = re.exec(str)) !== null) {
      if (match.index > last) parts.push(str.slice(last, match.index));
      if (match[2]) parts.push(<strong key={match.index}><em>{match[2]}</em></strong>);
      else if (match[3]) parts.push(<strong key={match.index}>{match[3]}</strong>);
      else if (match[4]) parts.push(<em key={match.index}>{match[4]}</em>);
      last = match.index + match[0].length;
    }
    if (last < str.length) parts.push(str.slice(last));
    return parts;
  };

  return text.split(/\n{2,}/).map((block, blockIndex) => {
    const trimmed = block.trim();
    if (!trimmed) return null;

    const headerMatch = trimmed.match(/^\*\*([^*]+?)\*\*\s*:?\s*$/);
    if (headerMatch) {
      return <div key={blockIndex} className="llm-section-header">{headerMatch[1]}</div>;
    }

    const headerBodyMatch = trimmed.match(/^\*\*([^*]+?)\*\*\s*:\s*([\s\S]+)/);
    if (headerBodyMatch) {
      const label = headerBodyMatch[1];
      const body = headerBodyMatch[2].trim();
      const lines = body.split("\n").map((line) => line.trim()).filter(Boolean);
      const isList = lines.every((line) => line.startsWith("-"));
      return (
        <div key={blockIndex} className="llm-block">
          <div className="llm-section-header">{label}</div>
          {isList ? (
            <ul className="llm-list">
              {lines.map((line, lineIndex) => <li key={lineIndex}>{renderInline(line.replace(/^-\s*/, ""))}</li>)}
            </ul>
          ) : (
            lines.map((line, lineIndex) => {
              if (line.startsWith("- ")) return <div key={lineIndex} className="llm-list-item">- {renderInline(line.slice(2))}</div>;
              return <p key={lineIndex} className="llm-para">{renderInline(line)}</p>;
            })
          )}
        </div>
      );
    }

    const lines = trimmed.split("\n").map((line) => line.trim()).filter(Boolean);
    if (lines.every((line) => line.startsWith("- "))) {
      return (
        <ul key={blockIndex} className="llm-list">
          {lines.map((line, lineIndex) => <li key={lineIndex}>{renderInline(line.slice(2))}</li>)}
        </ul>
      );
    }
    if (lines.some((line) => line.startsWith("- "))) {
      return (
        <div key={blockIndex} className="llm-block">
          {lines.map((line, lineIndex) =>
            line.startsWith("- ")
              ? <div key={lineIndex} className="llm-list-item">- {renderInline(line.slice(2))}</div>
              : <p key={lineIndex} className="llm-para">{renderInline(line)}</p>
          )}
        </div>
      );
    }
    return <p key={blockIndex} className="llm-para">{renderInline(trimmed)}</p>;
  });
}

const FINDING_COLORS = [
  { bg: "#EEF2FF", border: "#C7D2FE", text: "#4338CA" },
  { bg: "#FEF3C7", border: "#FDE68A", text: "#92400E" },
  { bg: "#F0F9FF", border: "#BAE6FD", text: "#0369A1" },
  { bg: "var(--kp-bad-soft)", border: "#FECACA", text: "#B91C1C" },
  { bg: "var(--kp-good-soft)", border: "#BBF7D0", text: "#166534" },
];

function FindingAccordion({
  num,
  label,
  colorIdx,
  defaultOpen,
  finding,
  onFindingHoverStart,
  onFindingHoverEnd,
  children,
}) {
  const [open, setOpen] = useState(defaultOpen || false);
  const color = FINDING_COLORS[colorIdx % FINDING_COLORS.length];
  return (
    <div
      className={`sg-finding${open ? " open" : ""}`}
      style={{ borderLeftColor: color.text }}
      onMouseEnter={() => onFindingHoverStart?.(finding)}
      onMouseLeave={() => onFindingHoverEnd?.()}
    >
      <button className="sg-finding-header" onClick={() => setOpen(!open)} type="button">
        <div className="sg-finding-num" style={{ background: color.text }}>{num}</div>
        <div className="sg-finding-label">{label}</div>
        <span className="sg-finding-chevron">{open ? "▾" : "▸"}</span>
      </button>
      {open && <div className="sg-finding-body">{children}</div>}
    </div>
  );
}

function renderLlmFindings(text, options = {}) {
  if (!text) return null;
  const { onFindingHoverStart, onFindingHoverEnd } = options;
  const normalizedText = String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const renderInline = (str) => {
    const parts = [];
    const re = /(\*\*\*(.+?)\*\*\*|\*\*(.+?)\*\*|\*(.+?)\*)/g;
    let last = 0;
    let match;
    while ((match = re.exec(str)) !== null) {
      if (match.index > last) parts.push(str.slice(last, match.index));
      if (match[2]) parts.push(<strong key={match.index}><em>{match[2]}</em></strong>);
      else if (match[3]) parts.push(<strong key={match.index}>{match[3]}</strong>);
      else if (match[4]) parts.push(<em key={match.index}>{match[4]}</em>);
      last = match.index + match[0].length;
    }
    if (last < str.length) parts.push(str.slice(last));
    return parts;
  };

  const stripStars = (s) => s.replace(/\*+/g, "").trim();

  const inlineNumberedSections = splitNumberedReviewSections(normalizedText);
  const sections = inlineNumberedSections.length
    ? inlineNumberedSections.map((section) => `### ${section.num}. **${section.label}**\n${section.body}`)
    : normalizedText.split(/(?=^###?\s|\n###?\s)/m).map((s) => s.trim()).filter(Boolean);
  const findings = [];
  let summaryText = null;

  for (const section of sections) {
    const headerMatch = section.match(/^###?\s*(\d+)[\.\)]\s*([\s\S]*)/);
    if (headerMatch) {
      const rest = headerMatch[2].trim();
      const firstLineEnd = rest.indexOf("\n");
      const firstLine = firstLineEnd > -1 ? rest.slice(0, firstLineEnd) : rest;
      const body = firstLineEnd > -1 ? rest.slice(firstLineEnd + 1).trim() : "";
      findings.push({
        num: parseInt(headerMatch[1], 10),
        label: stripStars(firstLine).replace(/:$/, ""),
        body,
      });
      continue;
    }
    const labelMatch = section.match(/^###?\s*([\s\S]*)/);
    if (labelMatch && !labelMatch[1].includes("###")) {
      const rest = labelMatch[1].trim();
      const firstLineEnd = rest.indexOf("\n");
      const firstLine = firstLineEnd > -1 ? rest.slice(0, firstLineEnd) : rest;
      const body = firstLineEnd > -1 ? rest.slice(firstLineEnd + 1).trim() : "";
      const label = stripStars(firstLine).replace(/:$/, "");
      if (/summary|overall/i.test(label) && findings.length === 0) {
        summaryText = body || label;
      } else {
        findings.push({ num: findings.length + 1, label, body });
      }
      continue;
    }
    if (findings.length === 0 && section.length < 500) {
      summaryText = stripStars(section.replace(/^###?\s*/, ""));
    }
  }

  if (findings.length === 0) {
    return renderLlmMarkdown(normalizedText);
  }

  let summary = null;
  const realFindings = [];
  for (const f of findings) {
    const lowerLabel = f.label.toLowerCase();
    if (/summary|overall/i.test(lowerLabel) && realFindings.length === 0) {
      summary = f;
    } else {
      realFindings.push(f);
    }
  }

  return (
    <>
      {(summary || summaryText) && (
        <div className="sg-summary-chip">
          {renderInline(summary ? summary.body || summary.label : summaryText)}
        </div>
      )}
      {realFindings.map((f, idx) => {
        const normalizedBody = normalizeInlineLetteredList(String(f.body || "")).replace(/\s+-\s+\*\*/g, "\n- **");
        const bodyLines = normalizedBody.split("\n").map((l) => l.trim()).filter(Boolean);
        const colorIdx = idx % 5;
        return (
          <FindingAccordion
            key={idx}
            num={idx + 1}
            label={f.label}
            colorIdx={colorIdx}
            defaultOpen={idx === 0}
            finding={f}
            onFindingHoverStart={onFindingHoverStart}
            onFindingHoverEnd={onFindingHoverEnd}
          >
            {bodyLines.map((line, li) => {
              const cleaned = line.replace(/^[-•]\s*/, "");
              if (line.startsWith("- ") || line.startsWith("• ")) {
                return <div key={li} className="sg-finding-bullet">• {renderInline(cleaned)}</div>;
              }
              if (/^[a-z]\)\s+/i.test(line)) {
                return <div key={li} className="sg-finding-bullet">• {renderInline(line)}</div>;
              }
              if (line.startsWith("> ")) {
                return <div key={li} className="sg-finding-quote">{renderInline(line.slice(2))}</div>;
              }
              return <div key={li} className="sg-finding-line">{renderInline(line)}</div>;
            })}
          </FindingAccordion>
        );
      })}
    </>
  );
}

function QaCommentsView({
  items,
  issues,
  itemComments,
  activeId,
  width,
  chatById,
  chatKey,
  chatDraft,
  chatLoading,
  rewritePreview,
  onChatDraft,
  onSendScopedChat,
  onApplyRewrite,
  onCancelRewrite,
  onRetryReview,
  onReviewFindingHover,
  onReviewFindingLeave,
  exportToExcel,
  exportToWordWithComments,
  wordExportLoading,
  showOnboarding,
  onDismissOnboarding,
}) {
  const activeItem = items.find((i) => i.id === activeId) || null;
  const llmComment = activeId != null ? itemComments[activeId] : null;
  const chatMessages = chatById[chatKey] || [];
  const addUniquePrompt = (list, value) => {
    if (!value || list.includes(value)) return;
    list.push(value);
  };
  const buildReviewFollowUps = (reviewText = "", item = null) => {
    const prompts = [];
    const qNum = item?.displayNumber || item?.id || "this question";
    const lower = String(reviewText || "").toLowerCase();
    addUniquePrompt(prompts, `Rewrite Q${qNum} in concise active voice with KP terminology.`);
    if (/style|voice|tone|terminology|readability|concise|punctuation|format/.test(lower)) {
      addUniquePrompt(prompts, `List the top 3 style issues in Q${qNum} and show the exact fix.`);
    }
    if (/\bgrammar\b/.test(lower) && !/grammar\W*\s*none noted/.test(lower)) {
      addUniquePrompt(prompts, `Fix the grammar and spelling errors in Q${qNum} without changing the meaning.`);
    }
    if (/placeholder|not answered|missing/.test(lower) && !/completeness\W*\s*none noted/.test(lower)) {
      addUniquePrompt(prompts, `What is missing from Q${qNum} to fully answer the question?`);
    }
    return prompts.slice(0, 4);
  };
  const buildIssueFollowUps = (sourceIssues = []) => {
    const prompts = [];
    addUniquePrompt(prompts, "Summarize the top 3 edits needed before this document is ready.");
    const categoryText = sourceIssues.map((issue) => String(issue.category || "")).join(" ").toLowerCase();
    if (/style|tone|voice|terminology|format/.test(categoryText)) {
      addUniquePrompt(prompts, "Give me a style-only fix list I can apply quickly.");
    }
    if (/compliance|risk|legal/.test(categoryText)) {
      addUniquePrompt(prompts, "List compliance/risk findings and safer replacement language.");
    }
    if (/complete|completeness|content/.test(categoryText)) {
      addUniquePrompt(prompts, "Which answers are incomplete and what should be added?");
    }
    return prompts.slice(0, 4);
  };

  if (activeItem) {
    const reviewPrompts = buildReviewFollowUps(llmComment, activeItem);
    const ruleFindings = relevantQaIssues(activeItem, issues);
    return (
      <div className="qa-comments-scroll" style={{ width }}>
        <div className="qa-review-content">
          <div className="qa-comments-header">
            <div className="qa-comments-title-section">
              <div className="qa-comments-title">AI Review — Q{activeItem.displayNumber || activeItem.id}</div>
              <div className="qa-comments-hint">Style, grammar & completeness. Scoped to the selected question. Hover a finding to highlight exact matching phrases.</div>
            </div>
            <div style={{ display: "flex", gap: "6px", flexShrink: 0 }}>
              {llmComment && llmComment !== "loading" && onRetryReview && (
                <button
                  className="qa-export-btn"
                  onClick={() => onRetryReview(activeItem.id)}
                  title="Re-run AI style review for this question"
                  style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
                >
                  <RotateCcw size={12.5} strokeWidth={1.9} /> Retry
                </button>
              )}
              <button className="qa-export-btn" onClick={exportToExcel} disabled={items.length === 0} title="Export reviewed answers to Excel" style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <FileSpreadsheet size={13} strokeWidth={1.85} /> Excel
              </button>
              <button className="qa-export-btn" onClick={exportToWordWithComments} disabled={items.length === 0 || wordExportLoading} title="Export updated Word document with comments" style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                {wordExportLoading ? <><Loader2 size={13} className="kp-spin" /> Exporting…</> : <><FileText size={13} strokeWidth={1.85} /> Word</>}
              </button>
            </div>
          </div>
          {llmComment == null || llmComment === "loading" ? (
            <div className="qa-comment-empty">
              <div className="kp-typing"><span /><span /><span /></div>
              <span>Reviewing with AI…</span>
            </div>
          ) : isFailedQaReviewText(llmComment) ? (
            <div className="llm-review-card" style={{ borderLeft: "3px solid var(--kp-bad)", background: "var(--kp-bad-soft)" }}>
              <p className="llm-para" style={{ color: "#991B1B", fontWeight: 600, marginBottom: 8 }}>{llmComment}</p>
              {onRetryReview && (
                <button
                  type="button"
                  className="qa-export-btn"
                  onClick={() => onRetryReview(activeItem.id)}
                  style={{ display: "inline-flex", alignItems: "center", gap: 6, background: "#FFFFFF" }}
                >
                  <RotateCcw size={13} strokeWidth={2} /> Retry AI Review
                </button>
              )}
            </div>
          ) : (
            <div className="llm-review-card">
              {renderLlmFindings(llmComment, {
                onFindingHoverStart: onReviewFindingHover,
                onFindingHoverEnd: onReviewFindingLeave,
              })}
            </div>
          )}
          {ruleFindings.length > 0 && (
            <div className="qa-rule-checks">
              <div className="qa-rule-checks-title">Rule checks for this question</div>
              {ruleFindings.map((issue, index) => (
                <div key={index} className="qa-rule-check">
                  <span className={`qa-rule-sev qa-rule-sev--${String(issue.severity || "low").toLowerCase()}`}>{issue.severity}</span>
                  <div className="qa-rule-text">
                    <strong>{issue.title}</strong>
                    <span className="qa-rule-cat">{issue.category}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="qa-side-agent">
            <div className="qa-side-agent-title">Follow-up chat</div>
            <div className="qa-side-agent-hint">
              Continue directly from this review. Rewrites preview before applying.
            </div>
            {reviewPrompts.length > 0 && (
              <div className="qa-followup-prompts">
                <div className="qa-followup-label">Suggested prompts</div>
                <div className="qa-followup-chip-row">
                  {reviewPrompts.map((prompt, index) => (
                    <button
                      key={index}
                      className="qa-followup-chip"
                      onClick={() => onSendScopedChat(chatKey, prompt)}
                      disabled={chatLoading}
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {rewritePreview && (
              <div className="qa-rewrite-preview">
                <div className="qa-rewrite-preview-title">Preview rewrite for {rewritePreview.label}</div>
                <div className="qa-rewrite-preview-body">{rewritePreview.text}</div>
                <div className="qa-rewrite-actions">
                  <button className="qa-rewrite-btn apply" onClick={() => onApplyRewrite(activeItem.id)}>Apply to selected response</button>
                  <button className="qa-rewrite-btn" onClick={() => onCancelRewrite(activeItem.id)}>Discard</button>
                </div>
              </div>
            )}
            <div className="qa-side-chat-log">
              {chatMessages.length === 0 && (
                <div className="qa-side-chat-empty">
                  Try: "Make this more concise" or "Does this follow the style guide?"
                </div>
              )}
              {chatMessages.map((message, index) => (
                <div key={index} className={`qa-side-chat-msg ${message.role}`}>
                  {message.content}
                </div>
              ))}
              {chatLoading && <div className="qa-side-chat-msg assistant">Thinking…</div>}
            </div>
            <div className="qa-side-input-row">
              <textarea
                className="qa-side-input"
                value={chatDraft}
                placeholder="Ask about this question or request a rewrite…"
                rows={1}
                onChange={(event) => onChatDraft(chatKey, event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    onSendScopedChat(chatKey);
                  }
                }}
              />
              <button
                className="qa-side-send"
                disabled={!String(chatDraft || "").trim() || chatLoading}
                onClick={() => onSendScopedChat(chatKey)}
              >
                Send
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const displayIssues = issues;
  const issuePrompts = buildIssueFollowUps(displayIssues);
  return (
    <div className="qa-comments-scroll" style={{ width }}>
      <div className="qa-review-content">
        <div className="qa-comments-header">
          <div className="qa-comments-title-section">
            <div className="qa-comments-title">AI Review — All Findings</div>
            <div className="qa-comments-hint">Select a question on the left for item-level review.</div>
          </div>
          <div style={{ display: "flex", gap: "6px", flexShrink: 0 }}>
            <button className="qa-export-btn" onClick={exportToExcel} disabled={items.length === 0} title="Export reviewed answers to Excel" style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <FileSpreadsheet size={13} strokeWidth={1.85} /> Excel
            </button>
            <button className="qa-export-btn" onClick={exportToWordWithComments} disabled={items.length === 0 || wordExportLoading} title="Export updated Word document with comments" style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              {wordExportLoading ? <><Loader2 size={13} className="kp-spin" /> Exporting…</> : <><FileText size={13} strokeWidth={1.85} /> Word</>}
            </button>
          </div>
        </div>
        {showOnboarding && (
          <div className="qa-onboarding-banner">
            <button className="qa-onboarding-close" onClick={onDismissOnboarding} aria-label="Dismiss tip"><X size={13} /></button>
            <Lightbulb size={13} strokeWidth={1.9} style={{ display: "inline", verticalAlign: "-2px", marginRight: 5 }} />
            <strong>Tip:</strong> Review individual questions here. Select <strong>Back to chat</strong> for packet-wide questions.
          </div>
        )}
        {displayIssues.length === 0 && (
          <div className="qa-comment-empty">
            Run a QA review in the Chat tab to see findings here.
          </div>
        )}
        {displayIssues.map((issue, i) => (
          <div
            key={i}
            className="qa-comment-card"
            style={{ borderLeftColor: SEVERITY_COLOR[issue.severity] || "var(--text-muted)" }}
          >
            <div className="qa-comment-card-header">
              <span
                className="qa-severity-badge"
                style={{
                  background: SEVERITY_BG[issue.severity] || "var(--surface-subtle)",
                  color: SEVERITY_COLOR[issue.severity] || "var(--text-muted)",
                }}
              >
                {issue.severity}
              </span>
              <span className="qa-comment-category">{issue.category}</span>
            </div>
            <div className="qa-comment-title">{issue.title}</div>
            <div className="qa-comment-detail">{issue.detail}</div>
            {issue.evidence?.length > 0 && (
              <div className="qa-comment-evidence">
                {issue.evidence.slice(0, 2).map((e, ei) => (
                  <div key={ei} className="qa-comment-evidence-item">"{e}"</div>
                ))}
              </div>
            )}
          </div>
        ))}
        <div className="qa-side-agent">
          <div className="qa-side-agent-title">Follow-up chat</div>
          <div className="qa-side-agent-hint">
            Ask anything about the uploaded document or its style-guide compliance.
          </div>
          {issuePrompts.length > 0 && (
            <div className="qa-followup-prompts">
              <div className="qa-followup-label">Suggested prompts</div>
              <div className="qa-followup-chip-row">
                {issuePrompts.map((prompt, index) => (
                  <button
                    key={index}
                    className="qa-followup-chip"
                    onClick={() => onSendScopedChat(chatKey, prompt)}
                    disabled={chatLoading}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="qa-side-chat-log">
            {chatMessages.length === 0 && (
              <div className="qa-side-chat-empty">
                Try: "Summarize the key issues" or "What are the style-guide violations?"
              </div>
            )}
            {chatMessages.map((message, index) => (
              <div key={index} className={`qa-side-chat-msg ${message.role}`}>
                {message.content}
              </div>
            ))}
            {chatLoading && <div className="qa-side-chat-msg assistant">Thinking…</div>}
          </div>
          <div className="qa-side-input-row">
            <textarea
              className="qa-side-input"
              value={chatDraft}
              placeholder="Ask about this document…"
              rows={1}
              onChange={(event) => onChatDraft(chatKey, event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  onSendScopedChat(chatKey);
                }
              }}
            />
            <button
              className="qa-side-send"
              disabled={!String(chatDraft || "").trim() || chatLoading}
              onClick={() => onSendScopedChat(chatKey)}
            >
              Send
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function QaReaderPane({ uploadedFiles, sessionKey, filePassword = "" }) {
  const qaCacheKey = useMemo(
    () => `${sessionKey || "no-session"}::${qaFileListSignature(uploadedFiles || [])}`,
    [sessionKey, uploadedFiles]
  );
  return (
    <QaPacketReader
      key={qaCacheKey}
      uploadedFiles={uploadedFiles}
      qaCacheKey={qaCacheKey}
      filePassword={filePassword}
    />
  );
}

function QaPacketReader({ uploadedFiles, qaCacheKey, filePassword = "" }) {
  const [items, setItems] = useState([]);
  const [issues, setIssues] = useState([]);
  const [itemComments, setItemComments] = useState({});
  const [reviewedIds, setReviewedIds] = useState(new Set());
  const [statusById, setStatusById] = useState({});
  const [userEditsById, setUserEditsById] = useState({});
  const [findingHighlightTermsById, setFindingHighlightTermsById] = useState({});
  const [autoRecommendationById, setAutoRecommendationById] = useState({});
  const [activeId, setActiveId] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [activeTab, setActiveTab] = useState("immediate");
  const [reviewPaneWidth, setReviewPaneWidth] = useState(360);
  const [isResizingReviewPane, setIsResizingReviewPane] = useState(false);
  const [scopedChatById, setScopedChatById] = useState({});
  const [scopedDraftById, setScopedDraftById] = useState({});
  const [scopedLoadingById, setScopedLoadingById] = useState({});
  const [rewritePreviewById, setRewritePreviewById] = useState({});
  const [showOnboarding, setShowOnboarding] = useState(true);
  const [trackChangesModal, setTrackChangesModal] = useState(null);

  const [previousSessionByFile, setPreviousSessionByFile] = useState({});
  const [linkedPreQaByFile, setLinkedPreQaByFile] = useState({});
  const [availablePreQaFiles, setAvailablePreQaFiles] = useState([]);
  const [isCurrentFilePreQa, setIsCurrentFilePreQa] = useState(false);
  const [preQaPopupId, setPreQaPopupId] = useState(null);
  const [comparePopupId, setComparePopupId] = useState(null);
  const [compareResult, setCompareResult] = useState(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [saveFailed, setSaveFailed] = useState(false);
  const [saveAttempt, setSaveAttempt] = useState(0);
  const [activeSessionKey, setActiveSessionKey] = useState(null);
  const contentHashRef = useRef("");
  const sessionMetaRef = useRef({});
  const isRestoringRef = useRef(false);


  const exportRows = items.map((item) => {
    const edits = userEditsById[item.id] || {};
    return {
      questionNumber: item.displayNumber || item.id,
      question: item.question || "",
      finalAnswer: String(edits.finalAnswer || "").trim(),
      userComment: String(edits.userComment || "").trim(),
      aiReviewRawText: String(itemComments[item.id] || "").trim(),
    };
  });

  const exportToExcel = async () => {
    if (!items.length) return;
    const withFinalAnswer = exportRows.filter((row) => row.finalAnswer).length;
    const withUserComment = exportRows.filter((row) => row.userComment).length;
    const touchedRows = exportRows.filter((row) => row.finalAnswer || row.userComment).length;
    const untouchedRows = exportRows.length - touchedRows;
    const confirmed = await appConfirm({
      title: "Review & confirm export",
      message: "The export includes only: Question #, Question, Final Answer, and User Comment.",
      details: [
        `Total questions: ${exportRows.length}`,
        `With final answer: ${withFinalAnswer}`,
        `With user comment: ${withUserComment}`,
        `Without updates: ${untouchedRows}`,
      ],
      confirmLabel: "Export Excel",
    });
    if (!confirmed) return;
    try {
      const header = ["Question #", "Question", "Final Answer", "User Comment"];
      const bytes = buildXlsx(
        [header, ...exportRows.map((row) => [row.questionNumber, row.question, row.finalAnswer, row.userComment])],
        "User Updates",
      );
      const url = URL.createObjectURL(new Blob([bytes], { type: XLSX_MIME }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "qa-user-updates.xlsx";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      console.error("Export failed:", e);
      appNotify({ title: "Excel export failed", message: "Could not build the Excel file. Please try again.", tone: "error" });
    }
  };

  const [wordExportLoading, setWordExportLoading] = useState(false);

  const exportableReview = (id) => (isFailedQaReviewText(itemComments[id]) ? "" : itemComments[id]);

  const exportToWordWithComments = async () => {
    const docxFile = uploadedFiles?.find((f) => f.name.toLowerCase().endsWith(".docx"));
    if (!docxFile) {
      appNotify({ title: "No Word document", message: "No Word (.docx) file was found in the uploaded files." });
      return;
    }
    const hasAnyData = items.some((item) => {
      const edits = userEditsById[item.id] || {};
      return edits.finalAnswer || edits.userComment || exportableReview(item.id);
    });
    if (!hasAnyData) {
      appNotify({ title: "Nothing to export yet", message: "No final answers or comments found. Review at least one question first." });
      return;
    }
    const withFinalAnswer = items.filter((item) => (userEditsById[item.id] || {}).finalAnswer).length;
    const withComments = items.filter((item) => {
      const edits = userEditsById[item.id] || {};
      return edits.userComment || exportableReview(item.id);
    }).length;
    const confirmed = await appConfirm({
      title: "Export Word document",
      message: "Final answers replace the response text (highlighted yellow + bold). User comments and AI review are added as Word comments.",
      details: [
        `File: ${docxFile.name}`,
        `Questions with final answer: ${withFinalAnswer}`,
        `Questions with comments: ${withComments}`,
      ],
      confirmLabel: "Export Word",
    });
    if (!confirmed) return;
    setWordExportLoading(true);
    try {
      const comments = items
        .filter((item) => {
          const edits = userEditsById[item.id] || {};
          return edits.finalAnswer || edits.userComment || exportableReview(item.id);
        })
        .map((item) => {
          const edits = userEditsById[item.id] || {};
          const aiReview = exportableReview(item.id);
          const parts = [];
          if (aiReview) parts.push(`AI Review:\n${aiReview}`);
          if (edits.userComment) parts.push(`User Comment:\n${edits.userComment}`);
          return {
            questionText: item.question,
            userComment: parts.join("\n\n---\n\n"),
            finalAnswer: edits.finalAnswer || "",
            originalResponses: (item.responses || []).map((r) => r.value || "").filter(Boolean),
          };
        });
      const blob = await addWordComments({ file: docxFile, comments });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = docxFile.name.replace(/\.docx$/i, "-reviewed.docx");
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      console.error("Word export failed:", e);
      appNotify({
        title: "Word export failed",
        message: "Could not export the Word file with comments. Check that the parser server is running.",
        tone: "error",
      });
    } finally {
      setWordExportLoading(false);
    }
  };

  const syncPreQaFromStore = useCallback((fname, stored = {}, resolvedKey = null) => {
    if (!fname || !stored) return;
    const entry = stored[resolvedKey] || {};
    const meta = {};
    if (entry.__preQaTag !== undefined) meta.__preQaTag = entry.__preQaTag;
    if (entry.__preQaRef !== undefined) meta.__preQaRef = entry.__preQaRef;
    if (entry.__preQaRefData !== undefined) meta.__preQaRefData = entry.__preQaRefData;
    if (entry.__reviewSummary !== undefined) meta.__reviewSummary = entry.__reviewSummary;
    sessionMetaRef.current = { ...sessionMetaRef.current, ...meta };
    setPreviousSessionByFile({});
    setLinkedPreQaByFile({});

    const otherKeys = Object.keys(stored).filter(
      (k) => k && k !== resolvedKey && stored[k] && Object.keys(stored[k]).some((qk) => !qk.startsWith("__"))
    );
    setAvailablePreQaFiles(otherKeys);

    if (entry.__preQaTag) {
      setIsCurrentFilePreQa(true);
      return;
    }
    setIsCurrentFilePreQa(false);

    if (entry.__preQaRef) {
      const liveRef = stored[entry.__preQaRef];
      const refData =
        liveRef && Object.keys(liveRef).some((qk) => !qk.startsWith("__"))
          ? liveRef
          : entry.__preQaRefData || null;
      if (refData) {
        setPreviousSessionByFile((prev) => ({ ...prev, [fname]: refData }));
        setLinkedPreQaByFile((prev) => ({ ...prev, [fname]: entry.__preQaRef }));
        return;
      }
    }
  }, []);

  useEffect(() => {
    if (!uploadedFiles?.length) {
      setItems([]);
      setIssues([]);
      setItemComments({});
      setReviewedIds(new Set());
      setStatusById({});
      setUserEditsById({});
      setFindingHighlightTermsById({});
      setAutoRecommendationById({});
      setActiveId(null);
      setScopedChatById({});
      setScopedDraftById({});
      setScopedLoadingById({});
      setRewritePreviewById({});
      setSaveFailed(false);
      sessionMetaRef.current = {};
      return;
    }

    let cancelled = false;
    const cachedState = QA_READER_STATE_CACHE.has(qaCacheKey) ? withoutInFlightQaState(QA_READER_STATE_CACHE.get(qaCacheKey)) : null;
    if (cachedState && cachedState.items?.length) {
      isRestoringRef.current = true;
      setItems(cachedState.items);
      setIssues(cachedState.issues || []);
      setItemComments(cachedState.itemComments || {});
      setReviewedIds(new Set(cachedState.reviewedIds || []));
      setStatusById(cachedState.statusById || {});
      setUserEditsById(cachedState.userEditsById || {});
      setFindingHighlightTermsById(cachedState.findingHighlightTermsById || {});
      setAutoRecommendationById(cachedState.autoRecommendationById || {});
      setActiveId(cachedState.activeId || null);
      setScopedChatById(cachedState.scopedChatById || {});
      setScopedDraftById(cachedState.scopedDraftById || {});
      setScopedLoadingById(cachedState.scopedLoadingById || {});
      setRewritePreviewById(cachedState.rewritePreviewById || {});
      setActiveTab(cachedState.activeTab || "immediate");
      setActiveSessionKey(cachedState.activeSessionKey || uploadedFiles[0]?.name || null);
      setSaveFailed(Boolean(cachedState.saveFailed));
      contentHashRef.current = cachedState.contentHash || "";
      sessionMetaRef.current = cachedState.sessionMeta || {};
      loadQaSessions().then((stored) => {
        if (!cancelled) syncPreQaFromStore(uploadedFiles[0].name, stored, cachedState.activeSessionKey);
      });
      setLoading(false);
      setError(null);
      requestAnimationFrame(() => {
        if (!cancelled) isRestoringRef.current = false;
      });
      return () => { cancelled = true; };
    }

    isRestoringRef.current = true;
    sessionMetaRef.current = {};
    setItems([]);
    setActiveSessionKey(null);
    setPreviousSessionByFile({});
    setLinkedPreQaByFile({});
    setLoading(true);
    setError(null);
    setSaveFailed(false);
    setItemComments({});
    setReviewedIds(new Set());
    setStatusById({});
    setUserEditsById({});
    setFindingHighlightTermsById({});
    setAutoRecommendationById({});
    setActiveId(null);
    setScopedChatById({});
    setScopedDraftById({});
    setScopedLoadingById({});
    setRewritePreviewById({});
    setActiveTab("immediate");
    const fname = uploadedFiles[0]?.name;
    parseFilesWithBackend({ files: uploadedFiles, filePassword })
      .then(({ rawText = "", fileNames = [], unresolvedLinks = [] }) => {
        if (cancelled) return;
        const contentHash = computeQaContentHash(rawText);
        contentHashRef.current = contentHash;
        const extracted = normalizeQaItems(extractQaItems(rawText));
        setItems(extracted);
        const review = runQaReview({ rawText, fileNames, parsedFiles: [], unresolvedLinks });
        setIssues(review.issues);
        if (fname) {
          loadQaSessions({ requireSuccess: true })
            .then((stored) => {
              if (cancelled) return;
              const { key: resolvedKey, entry } = resolveQaRecord(fname, contentHash, stored);
              setActiveSessionKey(resolvedKey);
              syncPreQaFromStore(fname, stored, resolvedKey);
              const restoredEdits = {};
              const restoredRecs = {};
              const restoredComments = {};
              const restoredStatus = {};
              const restoredReviewed = new Set();
              if (entry) {
                extracted.forEach((item) => {
                  const saved = entry[item.id];
                  if (!saved) return;
                  if (saved.finalAnswer || saved.userComment) {
                    restoredEdits[item.id] = { finalAnswer: saved.finalAnswer || "", userComment: saved.userComment || "" };
                  }
                  const validReview = saved.aiReviewRawText && !isFailedQaReviewText(saved.aiReviewRawText)
                    ? saved.aiReviewRawText
                    : "";
                  const extractedSug = validReview ? extractSuggestedRevision(validReview) : "";
                  const recSuggested = saved.aiRecommendationSuggested || extractedSug;
                  const recOriginal =
                    saved.aiRecommendationOriginal ||
                    (recSuggested ? item.responses?.[primaryQaResponseIndex(item)]?.value || "" : "");
                  if (recOriginal || recSuggested) {
                    restoredRecs[item.id] = {
                      original: recOriginal,
                      suggested: recSuggested,
                    };
                  }
                  const savedStatus = Object.values(QA_STATUS).includes(saved.status) ? saved.status : "";
                  if (validReview) {
                    restoredComments[item.id] = validReview;
                    restoredReviewed.add(item.id);
                    restoredStatus[item.id] = savedStatus || (saved.finalAnswer
                      ? QA_STATUS.COMPLETED
                      : inferQaStatusFromReview(validReview, item, review.issues));
                  } else if (savedStatus || saved.finalAnswer) {
                    restoredStatus[item.id] = savedStatus || QA_STATUS.COMPLETED;
                  }
                });
              }
              setLoading(false);
              if (Object.keys(restoredEdits).length) setUserEditsById(restoredEdits);
              if (Object.keys(restoredRecs).length) setAutoRecommendationById(restoredRecs);
              if (Object.keys(restoredComments).length) setItemComments(restoredComments);
              if (restoredReviewed.size) setReviewedIds(restoredReviewed);
              if (Object.keys(restoredStatus).length) setStatusById(restoredStatus);
              requestAnimationFrame(() => {
                if (!cancelled) isRestoringRef.current = false;
              });
            })
            .catch((err) => {
              if (cancelled) return;
              setLoading(false);
              setError(`Could not load saved QA edits: ${err.message}`);
            });
        } else {
          setLoading(false);
          setActiveSessionKey(null);
          isRestoringRef.current = false;
        }
      })
      .catch((err) => {
        if (cancelled) return;
        if (isParserPasswordError(err)) {
          setError("This file is password-protected — unlock it in the chat first.");
        } else {
          console.warn("[QA Reader] Backend parse failed:", err);
          setError(err?.status || err?.allFilesFailed
            ? String(err.message || "The file could not be read.")
            : "Could not reach the parser backend. Make sure the server is running.");
        }
        isRestoringRef.current = false;
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [qaCacheKey, uploadedFiles, filePassword, syncPreQaFromStore, loadAttempt]);

  useEffect(() => {
    if (!uploadedFiles?.length || !items.length) return;
    if (isRestoringRef.current) return;
    QA_READER_STATE_CACHE.set(qaCacheKey, withoutInFlightQaState({
      items,
      issues,
      itemComments,
      reviewedIds: [...reviewedIds],
      statusById,
      userEditsById,
      findingHighlightTermsById,
      autoRecommendationById,
      activeId,
      activeTab,
      scopedChatById,
      scopedDraftById,
      scopedLoadingById,
      rewritePreviewById,
      activeSessionKey,
      saveFailed,
      contentHash: contentHashRef.current,
      sessionMeta: sessionMetaRef.current,
    }));
  }, [
    qaCacheKey,
    uploadedFiles,
    items,
    issues,
    itemComments,
    reviewedIds,
    statusById,
    userEditsById,
    findingHighlightTermsById,
    autoRecommendationById,
    activeId,
    activeTab,
    scopedChatById,
    scopedDraftById,
    scopedLoadingById,
    rewritePreviewById,
    activeSessionKey,
    saveFailed,
  ]);

  useEffect(() => {
    if (isRestoringRef.current) return;
    if (!uploadedFiles?.length || !items.length) return;
    const targetKey = activeSessionKey;
    if (!targetKey) return;
    const sessionData = {
      ...sessionMetaRef.current,
      __contentHash: contentHashRef.current || undefined,
    };
    items.forEach((item) => {
      const edits = userEditsById[item.id] || {};
      const rec = autoRecommendationById[item.id] || {};
      const rawReview = itemComments[item.id] || "";
      sessionData[item.id] = {
        questionNumber: item.displayNumber || item.id,
        question: item.question || "",
        responses: (item.responses || []).map((r) => ({ label: r.label || "", value: r.value || "" })),
        finalAnswer: edits.finalAnswer || "",
        userComment: edits.userComment || "",
        aiRecommendationOriginal: rec.original || "",
        aiRecommendationSuggested: rec.suggested || "",
        aiReviewRawText: isFailedQaReviewText(rawReview) ? "" : rawReview,
        status: statusById[item.id] || "",
      };
    });
    let current = true;
    const cacheKey = qaCacheKey;
    const queue = QA_SAVE_QUEUES.get(targetKey) || { tail: Promise.resolve(), generation: 0 };
    const generation = ++queue.generation;
    QA_SAVE_QUEUES.set(targetKey, queue);
    // Shared per file so a save from an unmounted reader can't land after (and overwrite) a newer snapshot.
    queue.tail = queue.tail.then(async () => {
      if (generation !== queue.generation) return;
      const markFailed = (failed) => {
        if (current) setSaveFailed(failed);
        const cached = QA_READER_STATE_CACHE.get(cacheKey);
        if (cached) QA_READER_STATE_CACHE.set(cacheKey, { ...cached, saveFailed: failed });
      };
      try {
        await saveQaSession({ filename: targetKey, sessionData });
        markFailed(false);
      } catch (err) {
        markFailed(true);
        appNotify({ title: "QA edits not saved", message: `${err.message}. Your edits are still here. Select Retry save to try again.`, tone: "error" });
      }
    });
    return () => { current = false; };
  }, [qaCacheKey, uploadedFiles, activeSessionKey, items, userEditsById, autoRecommendationById, itemComments, statusById, saveAttempt]);

  const immediateItems = useMemo(() => items.filter((item) => !isLessAttention(item)), [items]);
  const lessItems = useMemo(() => items.filter((item) => isLessAttention(item)), [items]);

  const currentFilename = uploadedFiles?.[0]?.name || null;
  const hasPreQaForFile = !isCurrentFilePreQa && Boolean(currentFilename && previousSessionByFile[currentFilename]);

  const normalizeQText = (t) =>
    String(t || "").toLowerCase().replace(/^[\d]+[\.\)\:]?\s*/, "").replace(/\s+/g, " ").trim();

  const findPreQaEntry = useCallback((preQaStore, questionText, questionNumber = null) => {
    if (!preQaStore) return null;
    const qNorm = normalizeQText(questionText);
    let best = null;
    let bestSc = 0;
    for (const entry of Object.values(preQaStore)) {
      if (!entry || typeof entry !== "object" || entry.__preQaTag !== undefined) continue;
      if (!entry.question && !entry.questionText) continue;
      const eNorm = normalizeQText(entry.question || entry.questionText);
      if (!eNorm) continue;
      if (qNorm && eNorm === qNorm) return entry;
      const aW = new Set(qNorm.split(" ").filter((w) => w.length > 2));
      const bW = eNorm.split(" ").filter((w) => w.length > 2);
      const sc = bW.filter((w) => aW.has(w)).length / Math.max(aW.size, bW.length, 1);
      if (sc > bestSc) {
        bestSc = sc;
        best = entry;
      }
    }
    if (bestSc >= 0.4) return best;
    if (questionNumber != null) {
      const byId = preQaStore[`qa-${questionNumber}`];
      if (byId && typeof byId === "object") return byId;
    }
    return null;
  }, []);

  const preQaPopupData = (() => {
    if (!preQaPopupId || !currentFilename) return null;
    const stored = previousSessionByFile[currentFilename];
    if (!stored) return null;
    const currentItem = items.find((i) => i.id === preQaPopupId);
    if (!currentItem) return stored[preQaPopupId] || null;
    return findPreQaEntry(stored, currentItem.question, currentItem.displayNumber) || stored[preQaPopupId] || null;
  })();

  const handleCompare = useCallback(async (itemId) => {
    const item = items.find((i) => i.id === itemId);
    if (!item) return;

    setComparePopupId(itemId);
    setCompareResult("loading");

    let currentReview = !isFailedQaReviewText(itemComments[itemId]) ? itemComments[itemId] : "";
    if (!currentReview) {
      try {
        const reviewRequest = buildQaItemReviewRequest({ item, items, issues });
        const generated = await answerCustomQaQuestion(reviewRequest);
        currentReview = String(generated || "").trim();
        if (currentReview && !isFailedQaReviewText(currentReview)) {
          setItemComments((prev) => ({ ...prev, [itemId]: currentReview }));
          setReviewedIds((prev) => new Set([...prev, itemId]));
          setStatusById((prev) => ({ ...prev, [itemId]: inferQaStatusFromReview(currentReview, item, issues) }));
        }
      } catch {
        currentReview = "";
      }
    }

    const stored = currentFilename ? previousSessionByFile[currentFilename] : null;
    const preEntry = findPreQaEntry(stored, item.question, item.displayNumber);
    let preQaReview = preEntry?.aiReviewRawText && !isFailedQaReviewText(preEntry.aiReviewRawText)
      ? preEntry.aiReviewRawText
      : "";

    if (!preQaReview && preEntry?.question) {
      try {
        const preItem = {
          id: Number(preEntry.questionNumber || 1),
          displayNumber: Number(preEntry.questionNumber || 1),
          question: preEntry.question || "",
          responses: Array.isArray(preEntry.responses) ? preEntry.responses : [],
          comments: "",
        };
        const preReviewRequest = buildQaItemReviewRequest({ item: preItem, items: [preItem], issues: [] });
        const generatedPre = await answerCustomQaQuestion(preReviewRequest);
        preQaReview = String(generatedPre || "").trim();
      } catch {
        preQaReview = "";
      }
    }

    const preQaResponse = String(
      preEntry?.finalAnswer || preEntry?.responses?.[primaryQaResponseIndex(preEntry)]?.value || ""
    ).trim();
    const currentResponse = String(
      userEditsById[itemId]?.finalAnswer || item.responses?.[primaryQaResponseIndex(item)]?.value || ""
    ).trim();

    if (!currentReview && !preQaReview && !preQaResponse && !currentResponse) {
      setCompareResult({
        error: "No Pre-QA or current response text is available to compare for this question.",
      });
      return;
    }

    try {
      const result = await compareQaReviews({
        question: item.question,
        preQaReview,
        currentReview,
        preQaResponse,
        currentResponse,
      });
      setCompareResult(result);
    } catch (err) {
      setCompareResult({ error: err.message });
    }
  }, [items, itemComments, issues, currentFilename, previousSessionByFile, findPreQaEntry, userEditsById]);

  const [reviewSummaryOpen, setReviewSummaryOpen] = useState(false);
  const [reviewSummaryData, setReviewSummaryData] = useState(null);
  const [reviewSummaryLoading, setReviewSummaryLoading] = useState(false);
  const [reviewSummaryProgress, setReviewSummaryProgress] = useState({ done: 0, total: 0 });

  // Escape closes the top-most QA popup only.
  useEscapeKey(Boolean(preQaPopupId), () => setPreQaPopupId(null));
  useEscapeKey(Boolean(comparePopupId), () => { setComparePopupId(null); setCompareResult(null); });
  useEscapeKey(reviewSummaryOpen, () => setReviewSummaryOpen(false));
  useEscapeKey(Boolean(trackChangesModal && trackChangesModal !== "loading"), () => setTrackChangesModal(null));

  const handleReviewSummary = async () => {
    if (!currentFilename || !hasPreQaForFile) return;
    setReviewSummaryOpen(true);
    setReviewSummaryLoading(true);

    const stored = await loadQaSessions();
    const targetKey = activeSessionKey || currentFilename;
    const entry = stored[targetKey] || {};
    const existing = (entry.__reviewSummary || {}).items || {};
    const preQaFile =
      linkedPreQaByFile[currentFilename] ||
      entry.__preQaRef ||
      "";
    const preQaStore =
      (preQaFile && stored[preQaFile]) || previousSessionByFile[currentFilename] || null;

    let reviewedItems = items.filter((item) => {
      const st = statusById[item.id];
      const hasReview = itemComments[item.id] && !isFailedQaReviewText(itemComments[item.id]);
      const hasEdit = Boolean(String(userEditsById[item.id]?.finalAnswer || "").trim());
      return st === QA_STATUS.COMPLETED || st === QA_STATUS.FLAGGED || reviewedIds.has(item.id) || hasReview || hasEdit;
    });

    // If user clicks Review Summary before reviewing individual items, compare up to 5 changed items automatically
    if (reviewedItems.length === 0 && preQaStore) {
      reviewedItems = items
        .filter((item) => {
          const pre = findPreQaEntry(preQaStore, item.question, item.displayNumber);
          if (!pre) return false;
          const preResp = String(pre.finalAnswer || pre.responses?.[primaryQaResponseIndex(pre)]?.value || "").trim();
          const curResp = String(item.responses?.[primaryQaResponseIndex(item)]?.value || "").trim();
          return preResp && curResp && preResp !== curResp;
        })
        .slice(0, 5);
    }

    const toProcess = reviewedItems.filter((item) => !existing[item.id]?.llmSummary);
    setReviewSummaryProgress({ done: 0, total: toProcess.length });

    const updatedItems = { ...existing };
    let done = 0;
    for (const item of reviewedItems) {
      if (existing[item.id]?.llmSummary) {
        updatedItems[item.id] = existing[item.id];
        continue;
      }
      const edits = userEditsById[item.id] || {};
      const currentReview = !isFailedQaReviewText(itemComments[item.id]) ? itemComments[item.id] : "";
      const preEntry = findPreQaEntry(preQaStore, item.question, item.displayNumber);
      const preQaReview = preEntry?.aiReviewRawText && !isFailedQaReviewText(preEntry.aiReviewRawText)
        ? preEntry.aiReviewRawText
        : "";
      const preQaResponse = String(preEntry?.finalAnswer || preEntry?.responses?.[primaryQaResponseIndex(preEntry)]?.value || "").trim();
      const currentResponse = String(
        edits.finalAnswer || item.responses?.[primaryQaResponseIndex(item)]?.value || ""
      ).trim();

      let llmSummary = null;
      try {
        llmSummary = await compareQaReviews({
          question: item.question,
          preQaReview,
          currentReview,
          preQaResponse,
          currentResponse,
        });
      } catch {
        // leave null
      }
      updatedItems[item.id] = {
        question: item.question,
        questionNumber: item.displayNumber || item.id,
        finalAnswer: currentResponse,
        preQaReview,
        currentReview,
        llmSummary,
      };
      done++;
      setReviewSummaryProgress({ done, total: toProcess.length });
    }

    const summaryData = {
      preQaFile,
      postQaFile: currentFilename,
      generatedAt: new Date().toISOString(),
      items: updatedItems,
    };
    sessionMetaRef.current = { ...sessionMetaRef.current, __reviewSummary: summaryData };
    try {
      await saveQaSession({ filename: targetKey, sessionData: { __reviewSummary: summaryData } });
    } catch (err) {
      setSaveFailed(true);
      appNotify({ title: "Review summary not saved", message: `${err.message}. Select Retry save to try again.`, tone: "error" });
    }
    setReviewSummaryData(summaryData);
    setReviewSummaryLoading(false);
  };

  const exportReviewSummaryHtml = () => {
    if (!reviewSummaryData) return;
    const rows = Object.values(reviewSummaryData.items)
      .map((it, idx) => {
        const s = it.llmSummary;
        let summaryHtml = "<em>Not available</em>";
        if (s && !s.error) {
          const addrPct = typeof s.addressed_pct === "number" ? `${s.addressed_pct}%` : "";
          const notPct = typeof s.not_addressed_pct === "number" ? `${s.not_addressed_pct}%` : "";
          const addressed = Array.isArray(s.addressed) ? s.addressed : [];
          const notAddressed = Array.isArray(s.not_addressed) ? s.not_addressed : [];
          const newSug = Array.isArray(s.new_suggestions) ? s.new_suggestions : [];
          summaryHtml = `
          ${addrPct ? `<span class="chip green">Addressed ${escapeHtml(addrPct)}</span>` : ""}
          ${notPct ? `<span class="chip red">Gap ${escapeHtml(notPct)}</span>` : ""}
          ${addressed.length ? `<p class="lbl good">Addressed</p><ul>${addressed.map((t) => `<li>${escapeHtml(t)}</li>`).join("")}</ul>` : ""}
          ${notAddressed.length ? `<p class="lbl bad">Gaps</p><ul>${notAddressed.map((t) => `<li>${escapeHtml(t)}</li>`).join("")}</ul>` : ""}
          ${newSug.length ? `<p class="lbl info">New Suggestions</p><ul>${newSug.map((t) => `<li>${escapeHtml(t)}</li>`).join("")}</ul>` : ""}
        `;
        }
        return `<tr>
        <td class="num">${escapeHtml(it.questionNumber ?? idx + 1)}</td>
        <td>${escapeHtml(it.question || "")}</td>
        <td class="answer">${it.finalAnswer ? escapeHtml(it.finalAnswer) : "<em>—</em>"}</td>
        <td>${summaryHtml}</td>
      </tr>`;
      })
      .join("");

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<title>Compare Review Summary — ${escapeHtml(reviewSummaryData.postQaFile)}</title>
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','Inter',system-ui,sans-serif;margin:0;padding:32px;background:#F3F7FC;color:#0F233C}
  h1{font-size:20px;font-weight:700;color:#003B71;margin:0 0 4px}
  .meta{font-size:12px;color:#5F748D;margin-bottom:24px}
  table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #CBD9E8;border-radius:14px;overflow:hidden;box-shadow:0 3px 10px rgba(0,45,85,.06)}
  th{background:#E8F3FC;color:#003B71;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;padding:12px 14px;text-align:left;border-bottom:1px solid #CBD9E8}
  td{padding:12px 14px;vertical-align:top;border-bottom:1px solid #E6EEF7;font-size:13px;line-height:1.5}
  tr:last-child td{border-bottom:none}
  .num{font-weight:700;color:#006BA6;text-align:center;width:40px}
  .answer{color:#384E68}
  .chip{display:inline-block;padding:2px 10px;border-radius:999px;font-size:11px;font-weight:700;margin-right:6px;margin-bottom:6px}
  .chip.green{background:#ECFDF5;color:#047857}
  .chip.red{background:#FEF2F2;color:#B91C1C}
  .lbl{font-weight:700;font-size:11px;color:#384E68;margin:8px 0 3px}
  .lbl.good{color:#047857}.lbl.bad{color:#B91C1C}.lbl.info{color:#006BA6}
  ul{margin:0;padding-left:18px}
  li{font-size:12px;margin-bottom:2px}
</style>
</head>
<body>
<h1>Compare · Review Summary</h1>
<div class="meta">
  Pre-QA: <strong>${escapeHtml(reviewSummaryData.preQaFile || "—")}</strong> &nbsp;|&nbsp;
  Post-QA: <strong>${escapeHtml(reviewSummaryData.postQaFile)}</strong> &nbsp;|&nbsp;
  Generated: <strong>${escapeHtml(new Date(reviewSummaryData.generatedAt).toLocaleString())}</strong>
</div>
<table>
<thead><tr><th>#</th><th>Question</th><th>Final Answer</th><th>LLM Comparison Summary</th></tr></thead>
<tbody>${rows}</tbody>
</table>
</body></html>`;

    const blob = new Blob([html], { type: "text/html" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `review-summary-${currentFilename?.replace(/\.[^.]+$/, "") || "export"}.html`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  useEffect(() => {
    if (!isResizingReviewPane) return;
    const onMove = (event) => {
      const next = Math.max(300, Math.min(760, window.innerWidth - event.clientX - 18));
      setReviewPaneWidth(next);
    };
    const onUp = () => setIsResizingReviewPane(false);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [isResizingReviewPane]);

  if (loading) {
    return (
      <div className="qa-reader-loading">
        <div className="kp-typing"><span /><span /><span /></div>
        <span>Parsing document via backend…</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="qa-reader-loading">
        <AlertTriangle size={28} className="qa-error-icon" />
        <span className="qa-error-text">{error}</span>
        <button type="button" className="qa-pane-tab" onClick={() => setLoadAttempt((n) => n + 1)}>Retry load</button>
      </div>
    );
  }

  const runItemAiReview = (id, { force = false } = {}) => {
    if (!id) return;
    if (!force && itemComments[id] && !isFailedQaReviewText(itemComments[id])) return;
    if (itemComments[id] === "loading") return;
    const item = items.find((i) => i.id === id);
    if (!item) return;
    const reviewRequest = buildQaItemReviewRequest({ item, items, issues });
    setItemComments((prev) => ({ ...prev, [id]: "loading" }));
    answerCustomQaQuestion(reviewRequest)
      .then((answer) => {
        setItemComments((prev) => ({ ...prev, [id]: answer }));
        setReviewedIds((prev) => new Set([...prev, id]));
        setStatusById((prev) => ({ ...prev, [id]: inferQaStatusFromReview(answer, item, issues) }));
        const suggested = extractSuggestedRevision(answer);
        if (suggested) {
          const responseIndex = primaryQaResponseIndex(item);
          const original = item.responses?.[responseIndex]?.value || "";
          setAutoRecommendationById((prev) => ({
            ...prev,
            [id]: { original, suggested, responseIndex },
          }));
          setUserEditsById((prev) => {
            const existing = String(prev[id]?.finalAnswer || "").trim();
            if (existing) return prev;
            return {
              ...prev,
              [id]: {
                ...(prev[id] || {}),
                finalAnswer: suggested,
              },
            };
          });
        }
      })
      .catch((err) => setItemComments((prev) => ({ ...prev, [id]: `Could not load review: ${err.message}` })));
  };

  const handleSelectItem = (id) => {
    setActiveId(id);
    setFindingHighlightTermsById({});
    runItemAiReview(id);
  };

  const handleSetStatus = (id, status) => {
    setStatusById((prev) => ({ ...prev, [id]: status }));
  };

  const findingHighlightTerms = (finding, item) => {
    if (!finding || !item) return [];
    const source = (finding.label || "") + "\n" + (finding.body || "");
    const haystack = [
      item.question || "",
      ...(item.responses || []).map((r) => r.value || ""),
      item.comments || "",
    ].join(" ");
    const haystackLower = haystack.toLowerCase();
    const seen = new Set();
    const terms = [];

    const pushIfMatch = (value, requireMultiWord) => {
      const next = String(value || "").replace(/\s+/g, " ").trim();
      if (!next || next.length < 2) return;
      if (requireMultiWord && !next.includes(" ")) return;
      if (seen.has(next.toLowerCase())) return;
      if (!haystackLower.includes(next.toLowerCase())) return;
      seen.add(next.toLowerCase());
      terms.push(next);
    };

    const quoteRe = /[""‘’"’]([^""‘’"’]{2,120})[""‘’"’]/g;
    for (const m of source.matchAll(quoteRe)) {
      pushIfMatch(m[1]);
    }

    for (const token of source.match(/\b[A-Z]{2,6}\b/g) || []) {
      pushIfMatch(token);
    }

    for (const m of source.matchAll(/\breplace\s+[‘"]?([A-Za-z][\w\s’-]{1,40}?)[‘"]?\s+with\b/gi)) {
      pushIfMatch(m[1]);
    }
    for (const m of source.matchAll(/\b(?:avoid|incorrect|wrong|change|not)\s+[‘"]?([A-Za-z][\w’-]{3,40})[‘"]?/gi)) {
      pushIfMatch(m[1]);
    }

    if (terms.length < 4) {
      const stop = new Set([
        "the", "and", "with", "that", "this", "from", "have", "needs", "should", "could", "would",
        "response", "question", "style", "finding", "findings", "clarity", "complete", "completeness",
        "compliance", "risk", "grammar", "spelling", "wording", "customer", "focus", "tone", "formatting", "terminology",
        "replace", "consider", "more", "less", "none", "noted", "used", "uses", "using", "also",
      ]);
      String(finding.body || "")
        .split("\n")
        .map((line) => line.replace(/^[-*•]\s*/, "").trim())
        .filter(Boolean)
        .forEach((line) => {
          const normalized = line.replace(/^[A-Za-z &\/-]+:\s*/, "");
          const words = normalized
            .split(/[^A-Za-z0-9’\/-]+/)
            .map((w) => w.trim())
            .filter((w) => w.length >= 3 && !stop.has(w.toLowerCase()));
          for (let i = 0; i < words.length; i++) {
            const bi = i + 1 < words.length ? words[i] + " " + words[i + 1] : "";
            const tri = i + 2 < words.length ? words[i] + " " + words[i + 1] + " " + words[i + 2] : "";
            if (bi.length >= 8) pushIfMatch(bi, true);
            if (tri.length >= 12) pushIfMatch(tri, true);
          }
        });
    }

    return terms.slice(0, 12);
  };

  const handleReviewFindingHover = (finding) => {
    if (!activeId) return;
    const item = items.find((candidate) => candidate.id === activeId);
    if (!item) return;
    const terms = findingHighlightTerms(finding, item);
    setFindingHighlightTermsById((prev) => ({ ...prev, [activeId]: terms }));
  };

  const handleReviewFindingLeave = () => {
    if (!activeId) return;
    setFindingHighlightTermsById((prev) => {
      const next = { ...prev };
      delete next[activeId];
      return next;
    });
  };

  const handleEditFinalAnswer = (id, value) => {
    setUserEditsById((prev) => ({
      ...prev,
      [id]: { ...(prev[id] || {}), finalAnswer: value },
    }));
  };

  const handleUseRecommendedText = (id) => {
    const recommendation = autoRecommendationById[id];
    if (!recommendation) return;
    setUserEditsById((prev) => ({
      ...prev,
      [id]: { ...(prev[id] || {}), finalAnswer: cleanSuggestedRevisionText(recommendation.suggested) },
    }));
  };

  const handleUseOriginalText = (id) => {
    const recommendation = autoRecommendationById[id];
    if (!recommendation) return;
    setUserEditsById((prev) => ({
      ...prev,
      [id]: { ...(prev[id] || {}), finalAnswer: recommendation.original },
    }));
  };

  const handleEditUserComment = (id, value) => {
    setUserEditsById((prev) => ({
      ...prev,
      [id]: { ...(prev[id] || {}), userComment: value },
    }));
  };

  const GENERIC_CHAT_KEY = "__doc__";
  const chatKey = activeId || GENERIC_CHAT_KEY;

  const handleScopedDraft = (id, value) => {
    setScopedDraftById((prev) => ({ ...prev, [id]: value }));
  };

  const handleSendScopedChat = (id, overrideText = null) => {
    const userText = String(overrideText != null ? overrideText : scopedDraftById[id] || "").trim();
    if (!userText || scopedLoadingById[id]) return;
    const item = id !== GENERIC_CHAT_KEY ? items.find((i) => i.id === id) : null;
    const priorMessages = scopedChatById[id] || [];
    const nextMessages = [...priorMessages, { role: "user", content: userText }];
    const rewrite = item ? isRewriteRequest(userText) : false;
    const request = item
      ? buildQaScopedChatRequest({ item, items, issues, userText, chatHistory: priorMessages, rewrite })
      : {
          question: `You are a QA style-guide reviewer for Kaiser Permanente proposals. Answer the user's question about the uploaded document. Be concise and cite KP style-guide rules where applicable.\n\nUser question: ${userText}`,
          qaReview: {},
          rawText: items
            .slice(0, 8)
            .map((i) => `Q${i.displayNumber || i.id}: ${i.question}\nA: ${(i.responses || []).map((r) => r.value || "").join(" / ")}`)
            .join("\n\n"),
        };
    setScopedChatById((prev) => ({ ...prev, [id]: nextMessages }));
    setScopedDraftById((prev) => ({ ...prev, [id]: "" }));
    setScopedLoadingById((prev) => ({ ...prev, [id]: true }));
    answerCustomQaQuestion(request)
      .then((answer) => {
        const cleanAnswer = String(answer || "").trim();
        setScopedChatById((prev) => ({
          ...prev,
          [id]: [
            ...(prev[id] || nextMessages),
            {
              role: "assistant",
              content: rewrite
                ? "I drafted a rewrite preview. Review it below, then choose Apply if you want it placed into the selected response."
                : cleanAnswer,
            },
          ],
        }));
        if (rewrite && item) {
          const response = item.responses?.[request.responseIndex] || { label: "Response" };
          setRewritePreviewById((prev) => ({
            ...prev,
            [id]: {
              text: cleanAnswer,
              responseIndex: request.responseIndex,
              label: response.label || `Response ${request.responseIndex + 1}`,
            },
          }));
        }
      })
      .catch((err) => {
        setScopedChatById((prev) => ({
          ...prev,
          [id]: [...(prev[id] || nextMessages), { role: "assistant", content: `Could not answer: ${err.message}` }],
        }));
      })
      .finally(() => {
        setScopedLoadingById((prev) => ({ ...prev, [id]: false }));
      });
  };

  const handleApplyRewrite = (id) => {
    const preview = rewritePreviewById[id];
    if (!preview) return;
    setItems((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        const responses = item.responses?.length ? item.responses : [{ label: "Response", value: "" }];
        const index = Math.max(0, Math.min(preview.responseIndex, responses.length - 1));
        return {
          ...item,
          responses: responses.map((response, responseIndex) =>
            responseIndex === index ? { ...response, value: preview.text } : response
          ),
        };
      })
    );
    setRewritePreviewById((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setUserEditsById((prev) => ({
      ...prev,
      [id]: { ...(prev[id] || {}), finalAnswer: preview.text },
    }));
    setScopedChatById((prev) => ({
      ...prev,
      [id]: [...(prev[id] || []), { role: "assistant", content: "Applied the preview to the selected response on the left." }],
    }));
  };

  const handleCancelRewrite = (id) => {
    setRewritePreviewById((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const handleLinkPreQaInline = async (refFilename, runTrackAfter = true) => {
    const fname = uploadedFiles?.[0]?.name;
    if (!fname || !refFilename) return;
    const stored = await loadQaSessions();
    const refData = stored[refFilename] || {};
    const targetKey = activeSessionKey || fname;
    sessionMetaRef.current = {
      ...sessionMetaRef.current,
      __preQaRef: refFilename,
      __preQaRefData: refData,
    };
    setIsCurrentFilePreQa(false);
    setPreviousSessionByFile((prev) => ({ ...prev, [fname]: refData }));
    setLinkedPreQaByFile((prev) => ({ ...prev, [fname]: refFilename }));
    try {
      await saveQaSession({
        filename: targetKey,
        sessionData: { __preQaRef: refFilename, __preQaRefData: refData },
      });
    } catch (err) {
      setSaveFailed(true);
      appNotify({ title: "Baseline link not saved", message: `${err.message}. Select Retry save to try again.`, tone: "error" });
      return;
    }
    if (runTrackAfter) {
      await handleOpenTrackChanges(refFilename);
    }
  };

  const handleOpenTrackChanges = async (overridePreQaRef = null) => {
    const fname = uploadedFiles?.[0]?.name;
    if (!fname) return;
    setTrackChangesModal("loading");
    try {
      const stored = await loadQaSessions();
      const targetKey = activeSessionKey || fname;
      const postSession = stored[targetKey] || {};
      const otherKeys = Object.keys(stored).filter(
        (k) => k && k !== targetKey && stored[k] && Object.keys(stored[k]).some((qk) => !qk.startsWith("__"))
      );
      setAvailablePreQaFiles(otherKeys);

      const preQaRef =
        (typeof overridePreQaRef === "string" && overridePreQaRef ? overridePreQaRef : null) ||
        linkedPreQaByFile[fname] ||
        postSession.__preQaRef ||
        null;

      const preSession =
        (preQaRef && stored[preQaRef] && Object.keys(stored[preQaRef]).some((qk) => !qk.startsWith("__"))
          ? stored[preQaRef]
          : null) ||
        previousSessionByFile[fname] ||
        postSession.__preQaRefData ||
        null;

      if (!preSession || !Object.keys(preSession).some((qk) => !qk.startsWith("__"))) {
        setTrackChangesModal({
          rows: [],
          answer: null,
          preQaRef: null,
          candidates: otherKeys,
          error: otherKeys.length
            ? "Select a Pre-QA baseline document below to compare responses and track changes."
            : "No Pre-QA baseline document is saved yet. Upload your Pre-QA draft first, then open your Post-QA draft to compare.",
        });
        return;
      }

      const matchedRows = items
        .map((item) => {
          const preEntry = findPreQaEntry(preSession, item.question, item.displayNumber);
          if (!preEntry) return null;
          const edits = userEditsById[item.id] || postSession[item.id] || {};
          const preAnswer = String(
            preEntry.finalAnswer || preEntry.responses?.[primaryQaResponseIndex(preEntry)]?.value || ""
          ).trim();
          const postAnswer = String(
            edits.finalAnswer || item.responses?.[primaryQaResponseIndex(item)]?.value || ""
          ).trim();
          if (!preAnswer && !postAnswer) return null;
          return {
            qNum: item.displayNumber || item.id,
            question: item.question,
            preAnswer: preAnswer || "(No response)",
            postAnswer: postAnswer || "(No response)",
            changed: preAnswer.replace(/\s+/g, " ") !== postAnswer.replace(/\s+/g, " "),
          };
        })
        .filter(Boolean);

      const changedRows = matchedRows.filter((r) => r.changed);
      const rows = changedRows.length > 0 ? changedRows : matchedRows;

      if (!rows.length) {
        setTrackChangesModal({
          rows: [],
          answer: null,
          preQaRef,
          candidates: otherKeys,
          error: "No matching questions with response text were found between the Pre-QA baseline and this document.",
        });
        return;
      }

      const BATCH = 20;
      const batch = rows.slice(0, BATCH);
      const hasMore = rows.length > BATCH;
      const pairs = batch
        .map((r) =>
          [
            `Q${r.qNum}: ${r.question}`,
            `Pre-QA Response: ${r.preAnswer.slice(0, 700)}`,
            `Post-QA Response: ${r.postAnswer.slice(0, 700)}`,
          ].join("\n")
        )
        .join("\n\n---\n\n");

      const answer = await answerCustomQaQuestion({
        question: [
          "You are a QA document analyst for Kaiser Permanente proposals.",
          "Below are Pre-QA and Post-QA response pairs for questions in a document.",
          "Return ONLY a markdown table with exactly these columns: Question | Pre-QA Final Answer | Post-QA Final Answer | Changes",
          "- Question: short label (Q1, Q2...) plus a 3-5 word topic",
          "- Pre-QA Final Answer: summarize in <=15 words",
          "- Post-QA Final Answer: summarize in <=15 words",
          "- Changes: one concise phrase (e.g. 'Added OPM compliance detail', 'Replaced KP acronym', 'No change')",
          "Do not include any text before or after the table.",
          hasMore ? `Note: showing first ${BATCH} of ${rows.length} questions.` : "",
          "",
          pairs,
        ]
          .filter(Boolean)
          .join("\n"),
        qaReview: {
          mode: "track-changes",
          comparedCount: batch.length,
          totalMatched: matchedRows.length,
          changedCount: changedRows.length,
        },
        rawText: pairs,
      });

      setTrackChangesModal({
        rows,
        changedCount: changedRows.length,
        totalMatched: matchedRows.length,
        preQaRef,
        candidates: otherKeys,
        answer: String(answer || "").trim(),
        error: null,
      });
    } catch (err) {
      setTrackChangesModal({ rows: [], answer: null, error: `Failed to generate comparison: ${err.message}` });
    }
  };

  return (
    <div className={`qa-reader${isResizingReviewPane ? " resizing" : ""}`}>
      <div className="qa-doc-split">
        <div className="qa-pane-tabs">
          {saveFailed && <button className="qa-pane-tab" onClick={() => setSaveAttempt((n) => n + 1)}>Retry save</button>}
          <button
            className={`qa-pane-tab${activeTab === "immediate" ? " active" : ""}`}
            onClick={() => setActiveTab("immediate")}
          >
            Immediate Attention
            <span className="qa-pane-tab-count">{immediateItems.length}</span>
          </button>
          <button
            className={`qa-pane-tab${activeTab === "less" ? " active" : ""}`}
            onClick={() => setActiveTab("less")}
          >
            Less Attention
            <span className="qa-pane-tab-count">{lessItems.length}</span>
          </button>
          {hasPreQaForFile && (
            <button
              className="qa-pane-tab"
              style={{ color: "#0F766E", fontWeight: 600, whiteSpace: "nowrap", display: "inline-flex", alignItems: "center", gap: 5 }}
              onClick={handleReviewSummary}
              title="Summarize Pre-QA vs Post-QA across completed questions"
            >
              <BarChart3 size={13} strokeWidth={1.9} /> Review Summary
            </button>
          )}
          <button
            className="qa-pane-tab"
            style={{ marginLeft: "auto", color: "var(--kp-blue)", fontWeight: 600, whiteSpace: "nowrap", display: "inline-flex", alignItems: "center", gap: 5 }}
            onClick={() => handleOpenTrackChanges()}
            disabled={trackChangesModal === "loading" || items.length === 0}
            title="Compare Pre-QA vs Post-QA Final Answers"
          >
            {trackChangesModal === "loading" ? (
              <><Loader2 size={13} className="kp-spin" /> Analyzing…</>
            ) : (
              <><GitCompareArrows size={13} strokeWidth={1.9} /> Track Changes</>
            )}
          </button>
        </div>

        {trackChangesModal && trackChangesModal !== "loading" && (
          <div
            className="apple-sheet-backdrop"
            onClick={() => setTrackChangesModal(null)}
          >
            <div
              role="dialog" aria-modal="true" aria-labelledby="track-changes-title"
              style={{
                background: "var(--surface)",
                borderRadius: "var(--radius-lg)",
                width: "min(92vw, 900px)",
                maxHeight: "82vh",
                display: "flex",
                flexDirection: "column",
                boxShadow: "var(--shadow-lg)",
                border: "1px solid var(--border)",
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  padding: "14px 20px",
                  borderBottom: "1px solid var(--border)",
                  background: "var(--kp-blue-light)",
                  borderRadius: "var(--radius-lg) var(--radius-lg) 0 0",
                  flexShrink: 0,
                  flexWrap: "wrap",
                }}
              >
                <GitCompareArrows size={17} strokeWidth={2} color="var(--kp-blue)" />
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <span role="heading" aria-level="2" id="track-changes-title" style={{ fontWeight: 700, fontSize: 14, color: "var(--text)" }}>
                    Track Changes — Pre-QA vs Post-QA Comparison
                  </span>
                  {trackChangesModal.preQaRef && (
                    <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                      Baseline: <strong>{trackChangesModal.preQaRef}</strong>
                      {typeof trackChangesModal.changedCount === "number"
                        ? ` (${trackChangesModal.changedCount} modified of ${trackChangesModal.totalMatched} matched questions)`
                        : ""}
                    </span>
                  )}
                </div>

                {(trackChangesModal.candidates?.length > 0 || availablePreQaFiles.length > 0) && (
                  <select
                    value={trackChangesModal.preQaRef || ""}
                    onChange={(e) => e.target.value && handleLinkPreQaInline(e.target.value, true)}
                    style={{
                      marginLeft: "auto",
                      fontSize: 12,
                      padding: "5px 10px",
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--border-strong)",
                      background: "var(--surface)",
                      color: "var(--kp-blue-dark)",
                      maxWidth: 280,
                    }}
                    title="Select or switch Pre-QA baseline document"
                  >
                    <option value="">Select Pre-QA baseline…</option>
                    {(trackChangesModal.candidates || availablePreQaFiles).map((cand) => (
                      <option key={cand} value={cand}>{cand}</option>
                    ))}
                  </select>
                )}

                <button
                  onClick={() => setTrackChangesModal(null)}
                  type="button"
                  className="apple-icon-close"
                  style={{ marginLeft: (trackChangesModal.candidates?.length || availablePreQaFiles.length) ? 4 : "auto" }}
                  aria-label="Close track changes"
                ><X size={14} strokeWidth={2} /></button>
              </div>

              <div style={{ overflowY: "auto", padding: "16px 20px", flex: 1 }}>
                {trackChangesModal.error ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: "12px 0" }}>
                    <div style={{ color: "var(--kp-warn)", background: "var(--kp-warn-soft)", border: "1px solid var(--kp-warn)", borderRadius: "var(--radius-sm)", padding: "10px 14px", fontSize: 13 }}>
                      {trackChangesModal.error}
                    </div>
                    {(trackChangesModal.candidates || availablePreQaFiles).length > 0 && (
                      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        <div style={{ fontSize: 11.5, fontWeight: 700, textTransform: "uppercase", color: "var(--text-secondary)" }}>
                          Saved QA Documents — Click to Link as Pre-QA Baseline:
                        </div>
                        {(trackChangesModal.candidates || availablePreQaFiles).map((cand) => (
                          <button
                            key={cand}
                            type="button"
                            onClick={() => handleLinkPreQaInline(cand, true)}
                            style={{
                              textAlign: "left",
                              padding: "9px 13px",
                              borderRadius: "var(--radius-sm)",
                              border: "1px solid var(--border-strong)",
                              background: "var(--surface-subtle)",
                              color: "var(--kp-blue-dark)",
                              fontWeight: 600,
                              fontSize: 12.5,
                              cursor: "pointer",
                            }}
                          >
                            Link &amp; Compare against: {cand}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ) : trackChangesModal.answer ? (
                  <div style={{ fontSize: 13, lineHeight: 1.6 }}>
                    {(() => {
                      const lines = trackChangesModal.answer.split("\n");
                      const tableStart = lines.findIndex((l) => isTableRow(l));
                      if (tableStart === -1) return <pre style={{ whiteSpace: "pre-wrap" }}>{trackChangesModal.answer}</pre>;
                      const tableLines = [];
                      for (let i = tableStart; i < lines.length && isTableRow(lines[i]); i++) tableLines.push(lines[i]);
                      return <MarkdownTable lines={tableLines} />;
                    })()}
                    {trackChangesModal.rows.length > 20 && (
                      <div style={{ marginTop: 10, fontSize: 12, color: "var(--text-muted)", fontStyle: "italic" }}>
                        Showing first 20 of {trackChangesModal.rows.length} questions.
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        )}

        <QaNavPane
          urgent={activeTab === "immediate"}
          items={activeTab === "immediate" ? immediateItems : lessItems}
          activeId={activeId}
          reviewedIds={reviewedIds}
          statusById={statusById}
          userEditsById={userEditsById}
          highlightTermsById={findingHighlightTermsById}
          autoRecommendationById={autoRecommendationById}
          onSelect={handleSelectItem}
          onClearActive={() => setActiveId(null)}
          onSetStatus={handleSetStatus}
          onEditFinalAnswer={handleEditFinalAnswer}
          onEditUserComment={handleEditUserComment}
          onUseRecommendedText={handleUseRecommendedText}
          onUseOriginalText={handleUseOriginalText}
          hasPreQaForFile={hasPreQaForFile}
          onShowPreQa={setPreQaPopupId}
          onCompare={handleCompare}
          comparingId={compareResult === "loading" ? comparePopupId : null}
          onReviewSummary={handleReviewSummary}
        />
      </div>

      <div
        className="qa-reader-divider"
        title="Drag to resize AI review pane"
        onMouseDown={(event) => {
          event.preventDefault();
          setIsResizingReviewPane(true);
        }}
      />

      <QaCommentsView
        items={items}
        issues={issues}
        itemComments={itemComments}
        userEditsById={userEditsById}
        autoRecommendationById={autoRecommendationById}
        activeId={activeId}
        width={reviewPaneWidth}
        chatById={scopedChatById}
        chatKey={chatKey}
        chatDraft={scopedDraftById[chatKey] || ""}
        chatLoading={Boolean(scopedLoadingById[chatKey])}
        rewritePreview={activeId ? rewritePreviewById[activeId] : null}
        onChatDraft={handleScopedDraft}
        onSendScopedChat={handleSendScopedChat}
        onApplyRewrite={handleApplyRewrite}
        onCancelRewrite={handleCancelRewrite}
        onRetryReview={(id) => runItemAiReview(id, { force: true })}
        onUseRecommendedText={handleUseRecommendedText}
        onUseOriginalText={handleUseOriginalText}
        onReviewFindingHover={handleReviewFindingHover}
        onReviewFindingLeave={handleReviewFindingLeave}
        exportToExcel={exportToExcel}
        exportToWordWithComments={exportToWordWithComments}
        wordExportLoading={wordExportLoading}
        showOnboarding={showOnboarding}
        onDismissOnboarding={() => setShowOnboarding(false)}
      />

      {comparePopupId && (
        <div className="compare-overlay" onClick={() => { setComparePopupId(null); setCompareResult(null); }}>
          <div role="dialog" aria-modal="true" aria-labelledby="compare-title" className="compare-modal" onClick={(e) => e.stopPropagation()}>
            <div className="compare-header">
              <div>
                <div role="heading" aria-level="2" id="compare-title" className="compare-header-title">Pre-QA vs Current Review — Comparison</div>
                <div className="compare-header-sub">
                  Q{items.find((i) => i.id === comparePopupId)?.displayNumber ?? comparePopupId} · {currentFilename}
                </div>
              </div>
              <button className="compare-close-btn" onClick={() => { setComparePopupId(null); setCompareResult(null); }}>Close <X size={13} /></button>
            </div>
            <div className="compare-body">
              {compareResult === "loading" && (
                <div className="compare-loading" role="status">
                  <div className="compare-spinner" />
                  <span>Comparing reviews with AI…</span>
                </div>
              )}
              {compareResult && compareResult !== "loading" && compareResult.error && (
                <div className="compare-error" role="alert">Failed to compare: {compareResult.error}</div>
              )}
              {compareResult && compareResult !== "loading" && !compareResult.error && (() => {
                const r = compareResult;
                const addressed = Array.isArray(r.addressed) ? r.addressed : [];
                const notAddressed = Array.isArray(r.not_addressed) ? r.not_addressed : [];
                const newSuggestions = Array.isArray(r.new_suggestions) ? r.new_suggestions : [];
                const addrPct = typeof r.addressed_pct === "number" ? r.addressed_pct : null;
                const notPct = typeof r.not_addressed_pct === "number" ? r.not_addressed_pct : null;
                return (
                  <>
                    {r.overall_summary && <div className="compare-summary-box">{r.overall_summary}</div>}
                    {(addrPct !== null || notPct !== null) && (
                      <div className="compare-pct-row">
                        <div className="compare-pct-card addressed">
                          <div className="compare-pct-num">{addrPct ?? "—"}%</div>
                          <div className="compare-pct-label">Addressed from Pre-QA</div>
                        </div>
                        <div className="compare-pct-card unaddressed">
                          <div className="compare-pct-num">{notPct ?? "—"}%</div>
                          <div className="compare-pct-label">Still Not Addressed</div>
                        </div>
                      </div>
                    )}
                    <div className="compare-list-section">
                      <div className="compare-list-header addressed">
                        <span className="qa-inline-label"><CheckCircle2 size={14} className="qa-ico" /> Addressed</span>
                        <span className="compare-list-badge">{addressed.length}</span>
                      </div>
                      <div className="compare-list-items">
                        {addressed.length === 0 ? (
                          <span className="qa-empty-note">None found</span>
                        ) : (
                          addressed.map((t, i) => (
                            <div key={i} className="compare-list-item">
                              <span className="compare-list-dot qa-dot--good" />
                              {t}
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                    <div className="compare-list-section">
                      <div className="compare-list-header unaddressed">
                        <span className="qa-inline-label"><AlertTriangle size={14} className="qa-ico" /> Not Addressed</span>
                        <span className="compare-list-badge">{notAddressed.length}</span>
                      </div>
                      <div className="compare-list-items">
                        {notAddressed.length === 0 ? (
                          <span className="qa-empty-note">All findings addressed!</span>
                        ) : (
                          notAddressed.map((t, i) => (
                            <div key={i} className="compare-list-item">
                              <span className="compare-list-dot qa-dot--warn" />
                              {t}
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                    {newSuggestions.length > 0 && (
                      <div className="compare-list-section">
                        <div className="compare-list-header new">
                          <span className="qa-inline-label"><Lightbulb size={14} className="qa-ico" /> New Suggestions in Current Review</span>
                          <span className="compare-list-badge">{newSuggestions.length}</span>
                        </div>
                        <div className="compare-list-items">
                          {newSuggestions.map((t, i) => (
                            <div key={i} className="compare-list-item">
                              <span className="compare-list-dot qa-dot--info" />
                              {t}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    {r.parse_error && (
                      <div className="qa-raw-note">
                        (Raw LLM output shown — structured parse failed)
                        <pre>{r.raw}</pre>
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {reviewSummaryOpen && (
        <div className="rsum-overlay" onClick={() => setReviewSummaryOpen(false)}>
          <div role="dialog" aria-modal="true" aria-labelledby="rsum-title" className="rsum-modal" onClick={(e) => e.stopPropagation()}>
            <div className="rsum-header">
              <div>
                <div role="heading" aria-level="2" id="rsum-title" className="rsum-header-title">Compare · Review Summary</div>
                <div className="rsum-header-meta">
                  Pre-QA: <strong>{reviewSummaryData?.preQaFile || "—"}</strong>
                  &nbsp;|&nbsp;Post-QA: <strong>{reviewSummaryData?.postQaFile || currentFilename}</strong>
                  {reviewSummaryData?.generatedAt && (
                    <>&nbsp;|&nbsp;{new Date(reviewSummaryData.generatedAt).toLocaleString()}</>
                  )}
                </div>
              </div>
              <div className="rsum-header-actions">
                {!reviewSummaryLoading && reviewSummaryData && (
                  <button className="rsum-export-btn" onClick={exportReviewSummaryHtml}>
                    <FileText size={13} className="qa-ico" /> Export HTML
                  </button>
                )}
                <button className="rsum-close-btn" onClick={() => setReviewSummaryOpen(false)}>Close <X size={13} /></button>
              </div>
            </div>
            <div className="rsum-body">
              {reviewSummaryLoading && (
                <div className="rsum-progress">
                  <div className="rsum-spinner" />
                  {reviewSummaryProgress.total > 0
                    ? `Processing ${reviewSummaryProgress.done} / ${reviewSummaryProgress.total} questions with AI…`
                    : "Loading saved summaries…"}
                </div>
              )}
              {!reviewSummaryLoading && reviewSummaryData && (() => {
                const rows = Object.values(reviewSummaryData.items);
                if (!rows.length) {
                  return <div className="qa-empty-note qa-empty-note--block">No completed questions found.</div>;
                }
                return (
                  <table className="rsum-table">
                    <thead>
                      <tr>
                        <th style={{ width: 36 }}>#</th>
                        <th style={{ width: "30%" }}>Question</th>
                        <th style={{ width: "20%" }}>Final Answer</th>
                        <th>LLM Comparison Summary</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((it, idx) => {
                        const s = it.llmSummary;
                        const addressed = s && Array.isArray(s.addressed) ? s.addressed : [];
                        const notAddressed = s && Array.isArray(s.not_addressed) ? s.not_addressed : [];
                        const newSug = s && Array.isArray(s.new_suggestions) ? s.new_suggestions : [];
                        const addrPct = s && typeof s.addressed_pct === "number" ? s.addressed_pct : null;
                        const notPct = s && typeof s.not_addressed_pct === "number" ? s.not_addressed_pct : null;
                        return (
                          <tr key={it.questionNumber ?? idx}>
                            <td className="rsum-num">
                              {it.questionNumber ?? idx + 1}
                            </td>
                            <td>
                              <div className="rsum-q-num">Q{it.questionNumber ?? idx + 1}</div>
                              <div className="rsum-q-text">{it.question}</div>
                            </td>
                            <td className="rsum-answer">{it.finalAnswer || <em className="qa-empty-note">—</em>}</td>
                            <td>
                              {!s && <em className="qa-empty-note">Not available</em>}
                              {s?.error && <span className="rsum-error">{s.error}</span>}
                              {s && !s.error && (
                                <>
                                  <div className="rsum-pct-row">
                                    {addrPct !== null && <span className="rsum-pct-chip green">Addressed {addrPct}%</span>}
                                    {notPct !== null && <span className="rsum-pct-chip red">Gaps {notPct}%</span>}
                                  </div>
                                  {addressed.length > 0 && (
                                    <>
                                      <div className="rsum-label rsum-label--good"><CheckCircle2 size={11} className="qa-ico" />Addressed</div>
                                      <ul className="rsum-points">
                                        {addressed.map((t, i) => <li key={i}><span className="rsum-dot qa-dot--good" />{t}</li>)}
                                      </ul>
                                    </>
                                  )}
                                  {notAddressed.length > 0 && (
                                    <>
                                      <div className="rsum-label rsum-label--bad"><XCircle size={11} className="qa-ico" />Gaps</div>
                                      <ul className="rsum-points">
                                        {notAddressed.map((t, i) => <li key={i}><span className="rsum-dot qa-dot--bad" />{t}</li>)}
                                      </ul>
                                    </>
                                  )}
                                  {newSug.length > 0 && (
                                    <>
                                      <div className="rsum-label rsum-label--info"><Lightbulb size={11} className="qa-ico" />New Suggestions</div>
                                      <ul className="rsum-points">
                                        {newSug.map((t, i) => <li key={i}><span className="rsum-dot qa-dot--info" />{t}</li>)}
                                      </ul>
                                    </>
                                  )}
                                  {s.parse_error && (
                                    <pre className="qa-raw-note">{s.raw}</pre>
                                  )}
                                </>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {preQaPopupId && (
        <div className="preqa-overlay" onClick={() => setPreQaPopupId(null)}>
          <div role="dialog" aria-modal="true" aria-labelledby="preqa-title" className="preqa-modal" onClick={(e) => e.stopPropagation()}>
            <div className="preqa-modal-header">
              <div>
                <div role="heading" aria-level="2" id="preqa-title" className="preqa-modal-title">
                  Pre-QA History · Q{preQaPopupData?.questionNumber ?? preQaPopupId}
                </div>
                <div className="preqa-modal-meta">{currentFilename}</div>
              </div>
              <button className="preqa-close-btn" onClick={() => setPreQaPopupId(null)}>Close <X size={13} /></button>
            </div>
            <div className="preqa-body">
              {!preQaPopupData ? (
                <div className="preqa-no-data">No previous session data found for this question.</div>
              ) : (
                <>
                  <div className="preqa-section">
                    <div className="preqa-section-label">Question</div>
                    {preQaPopupData.question ? (
                      <div className="preqa-section-value">{preQaPopupData.question}</div>
                    ) : (
                      <div className="preqa-section-empty">Not recorded</div>
                    )}
                  </div>
                  <div className="preqa-section">
                    <div className="preqa-section-label">Previous Response</div>
                    {(preQaPopupData.responses || []).length > 0 ? (
                      preQaPopupData.responses.map((r, i) => (
                        <div key={i} className="preqa-section-value" style={{ borderTop: i > 0 ? "1px solid var(--border)" : "none" }}>
                          {r.label && <strong style={{ fontSize: 11, color: "var(--text-muted)" }}>{r.label}: </strong>}
                          {r.value || <em style={{ color: "var(--text-muted)" }}>No response</em>}
                        </div>
                      ))
                    ) : (
                      <div className="preqa-section-empty">No response recorded</div>
                    )}
                  </div>
                  <div className="preqa-section">
                    <div className="preqa-section-label">AI Recommendation — Original</div>
                    {preQaPopupData.aiRecommendationOriginal ? (
                      <div className="preqa-section-value">{preQaPopupData.aiRecommendationOriginal}</div>
                    ) : (
                      <div className="preqa-section-empty">Not generated</div>
                    )}
                  </div>
                  <div className="preqa-section">
                    <div className="preqa-section-label">AI Recommendation — Suggested</div>
                    {preQaPopupData.aiRecommendationSuggested ? (
                      <div className="preqa-section-value">{preQaPopupData.aiRecommendationSuggested}</div>
                    ) : (
                      <div className="preqa-section-empty">Not generated</div>
                    )}
                  </div>
                  <div className="preqa-section">
                    <div className="preqa-section-label">User Comment</div>
                    {preQaPopupData.userComment ? (
                      <div className="preqa-section-value">{preQaPopupData.userComment}</div>
                    ) : (
                      <div className="preqa-section-empty">No comment added</div>
                    )}
                  </div>
                  <div className="preqa-section">
                    <div className="preqa-section-label">AI Review (full)</div>
                    {preQaPopupData.aiReviewRawText ? (
                      <div className="preqa-section-value">{preQaPopupData.aiReviewRawText}</div>
                    ) : (
                      <div className="preqa-section-empty">No AI review generated</div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
