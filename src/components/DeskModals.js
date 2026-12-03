/**
 * DeskModals.js
 * Apple-inspired Dynamic-Island reasoning stream + frosted spring sheets
 * (Rubric prompt, Password prompt, Pre-QA check, Workspace settings drawer).
 */

import { useState, useEffect, useRef } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { useEscapeKey } from "./useEscapeKey.js";
import { useFocusTrap } from "./useFocusTrap.js";
import {
  FileText,
  KeyRound,
  RefreshCw,
  Sliders,
  Target,
  Upload,
  X,
} from "lucide-react";
import {
  DEFAULT_LOCAL_INGESTION_API_URL,
  DIRECT_BACKEND_EXAMPLE_URL,
  getIngestionApiUrl,
} from "../intake/config.js";
import {
  clearRuntimeRosterOverride,
  setRuntimeRosterOverride,
} from "../intake/referenceData.js";
import {
  resetBackendBob,
  resetBackendRoster,
  resetBackendRouting,
  syncReferenceData,
  uploadBobWorkbook,
  uploadRosterWorkbook,
  uploadRoutingWorkbook,
} from "../intake/llmClient.js";
import { getLiveDataSnapshot, refreshLiveReferenceData } from "../intake/liveData.js";
import { setLiveRoutes } from "../intake/routingData.js";
import {
  APPLE_SPRING,
  FileTypeBadge,
  ReasoningReceipt,
} from "./AppleMotionPrimitives.js";

export const THINKING_STEPS_BY_AGENT = {
  intake: [
    "Unpacking uploaded packet & embedded files",
    "Extracting client, market & scope fields",
    "Evaluating deterministic complexity & PTO rules",
    "Composing Proposal Consultant recommendation",
  ],
  qa: [
    "Parsing question & response structure",
    "Checking Kaiser Permanente style & terminology",
    "Running deterministic compliance guardrails",
    "Preparing review findings",
  ],
  score: [
    "Mapping document sections & Q/A items",
    "Matching evaluation criteria & weights",
    "Verifying verbatim proposal evidence quotes",
    "Computing deterministic match scorecard",
  ],
};

export function ThinkingStream({ agentKey = "score", compact = false, snippets = [], reasoning = "" }) {
  const steps = THINKING_STEPS_BY_AGENT[agentKey] || THINKING_STEPS_BY_AGENT.score;
  const [elapsedMs, setElapsedMs] = useState(100);

  useEffect(() => {
    const started = performance.now();
    const timer = setInterval(() => {
      setElapsedMs(Math.round(performance.now() - started));
    }, 100);
    return () => clearInterval(timer);
  }, []);

  const visibleCount = Math.max(1, Math.min(steps.length, 1 + Math.floor(elapsedMs / 1200)));
  const liveSnippets = (Array.isArray(snippets) ? snippets : []).slice(-3);

  return (
    <div className={compact ? "kp-thinking compact" : "kp-thinking"}>
      <ReasoningReceipt
        steps={steps.slice(0, visibleCount)}
        snippets={liveSnippets}
        elapsedMs={elapsedMs}
        reasoning={reasoning}
        isLive
      />
    </div>
  );
}

export function TypingIndicator({ agentKey = "score", thinkingSnippets = [], reasoning = "" }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 8, filter: "blur(4px)" }}
      animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
      transition={{ duration: 0.22 }}
      className="kp-msg assistant"
    >
      <div className="kp-msg-content">
        <ThinkingStream agentKey={agentKey} snippets={thinkingSnippets} reasoning={reasoning} />
      </div>
    </motion.div>
  );
}

export function RubricPromptModal({ open, onUpload, onUseDefault, onClose }) {
  useEscapeKey(open, onClose);
  const uploadRef = useRef(null);
  const cardRef = useFocusTrap(open, { initialFocusRef: uploadRef });
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-labelledby="rubric-prompt-title"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onClick={onClose}
          className="apple-sheet-backdrop"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 12, filter: "blur(6px)" }}
            animate={{ opacity: 1, scale: 1, y: 0, filter: "blur(0px)" }}
            exit={{ opacity: 0, scale: 0.97, y: 8 }}
            transition={APPLE_SPRING}
            onClick={(e) => e.stopPropagation()}
            className="apple-dialog-card"
            ref={cardRef}
          >
            <div className="apple-dialog-icon-row">
              <span className="apple-dialog-icon">
                <Target size={19} strokeWidth={1.85} />
              </span>
              <button type="button" className="apple-icon-close" onClick={onClose} aria-label="Close">
                <X size={15} />
              </button>
            </div>
            <h2 id="rubric-prompt-title" className="apple-dialog-title">
              Score with a client evaluation rubric?
            </h2>
            <p className="apple-dialog-desc">
              Upload the client&apos;s official scoring criteria and weights to lock evaluation to their exact point scale, or evaluate immediately with CMAT&apos;s 5-dimension framework.
            </p>
            <div className="apple-dialog-stack">
              <button ref={uploadRef} type="button" className="apple-choice-btn primary" onClick={onUpload}>
                <Upload size={15} strokeWidth={2} />
                <div>
                  <div className="apple-choice-title">Upload client rubric</div>
                  <div className="apple-choice-sub">Recommended when weights are provided (.docx, .pdf, .xlsx)</div>
                </div>
              </button>
              <button type="button" className="apple-choice-btn" onClick={onUseDefault}>
                <Sliders size={15} strokeWidth={1.9} />
                <div>
                  <div className="apple-choice-title">Use CMAT 5-dimension metrics</div>
                  <div className="apple-choice-sub">Completeness, Specificity, Relevance, Persuasiveness, Compliance</div>
                </div>
              </button>
              <button type="button" className="apple-text-dismiss" onClick={onClose}>
                Decide later
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

export function FilePasswordPromptModal({ open, detail, password, onPasswordChange, onSubmit, onClose, isLoading, agentKey, thinkingSnippets = [] }) {
  useEscapeKey(open && !isLoading, onClose);
  const inputRef = useRef(null);
  const cardRef = useFocusTrap(open, { initialFocusRef: inputRef });
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-labelledby="file-password-title"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onClick={onClose}
          className="apple-sheet-backdrop"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 12, filter: "blur(6px)" }}
            animate={{ opacity: 1, scale: 1, y: 0, filter: "blur(0px)" }}
            exit={{ opacity: 0, scale: 0.97, y: 8 }}
            transition={APPLE_SPRING}
            onClick={(e) => e.stopPropagation()}
            className="apple-dialog-card"
            ref={cardRef}
          >
            <div className="apple-dialog-icon-row">
              <span className="apple-dialog-icon">
                <KeyRound size={18} strokeWidth={1.85} />
              </span>
              <button type="button" className="apple-icon-close" onClick={onClose} aria-label="Close">
                <X size={15} />
              </button>
            </div>
            <h2 id="file-password-title" className="apple-dialog-title">
              Encrypted Document
            </h2>
            <p className="apple-dialog-desc">
              Enter the document password. It is sent to the CMAT parser service only to open this file and is not stored.
            </p>
            {detail ? (
              <div className="apple-dialog-note">{detail}</div>
            ) : null}
            <input
              type="password"
              value={password}
              onChange={(e) => onPasswordChange(e.target.value)}
              placeholder="Document password"
              ref={inputRef}
              className="apple-input"
              onKeyDown={(e) => {
                if (e.key === "Enter") onSubmit();
              }}
            />
            {isLoading ? <ThinkingStream agentKey={agentKey || "score"} compact snippets={thinkingSnippets} /> : null}
            <div className="apple-dialog-actions">
              <button type="button" className="kp-rules-btn-secondary" onClick={onClose} disabled={isLoading}>
                Cancel
              </button>
              <button
                type="button"
                className="kp-rules-btn-primary"
                onClick={onSubmit}
                disabled={isLoading || !password.trim()}
              >
                {isLoading ? "Unlocking…" : "Unlock & Continue"}
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

export function PreQaUploadModal({
  open,
  candidates = [],
  selectedRef,
  deletingRef = null,
  onSelectRef,
  onDeleteRef,
  saving,
  onConfirmPreQa,
  onUseReference,
  onSkip,
  onClose,
}) {
  useEscapeKey(open, () => { if (!saving) onClose?.(); });
  const cardRef = useFocusTrap(open);
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="apple-sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="preqa-upload-title"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onClick={() => { if (!saving) onClose?.(); }}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 12, filter: "blur(6px)" }}
            animate={{ opacity: 1, scale: 1, y: 0, filter: "blur(0px)" }}
            exit={{ opacity: 0, scale: 0.97, y: 8 }}
            transition={APPLE_SPRING}
            className="upqa-modal"
            ref={cardRef}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="upqa-header">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <div role="heading" aria-level="2" id="preqa-upload-title" className="upqa-header-title">Pre-QA Baseline Check</div>
                <button type="button" className="apple-icon-close" disabled={saving} onClick={onClose} aria-label="Close">
                  <X size={15} />
                </button>
              </div>
              <div className="upqa-header-file">Link this draft to an earlier Pre-QA baseline or save it as a new reference.</div>
            </div>
            <div className="upqa-body">
              <div className="upqa-question">Save this document as a Pre-QA baseline for future revision comparisons?</div>
              <div className="upqa-btn-row">
                <button className="upqa-btn yes" disabled={saving} onClick={onConfirmPreQa}>Save as Pre-QA Baseline</button>
                <button className="upqa-btn cancel" disabled={saving} onClick={onSkip}>Skip</button>
              </div>

              {candidates.length > 0 ? (
                <>
                  <hr className="upqa-divider" />
                  <div className="upqa-ref-label">Or compare against an existing Pre-QA baseline:</div>
                  <div className="upqa-file-list">
                    {candidates.map(({ filename, score }) => (
                      <div
                        key={filename}
                        className={`upqa-file-option${selectedRef === filename ? " active" : ""}`}
                        role="button"
                        tabIndex={saving ? -1 : 0}
                        aria-pressed={selectedRef === filename}
                        aria-disabled={saving || undefined}
                        onClick={() => { if (!saving) onSelectRef(filename); }}
                        onKeyDown={(event) => {
                          if (event.target !== event.currentTarget || saving) return;
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            onSelectRef(filename);
                          }
                        }}
                      >
                        <FileTypeBadge filename={filename} size={28} />
                        <div className="upqa-file-main">
                          <div className="upqa-file-name">{filename}</div>
                          <div className="upqa-file-match apple-tabular">{Math.round(score * 100)}% filename match</div>
                        </div>
                        {!!onDeleteRef && (
                          <button
                            className="upqa-file-delete"
                            type="button"
                            disabled={saving || deletingRef === filename}
                            onClick={(event) => {
                              event.stopPropagation();
                              onDeleteRef(filename);
                            }}
                          >
                            {deletingRef === filename ? "Deleting…" : "Remove"}
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                  <button className="upqa-select-btn" disabled={saving || !selectedRef} onClick={onUseReference}>
                    Link Selected Pre-QA Baseline
                  </button>
                </>
              ) : (
                <>
                  <hr className="upqa-divider" />
                  <div className="upqa-ref-label">No prior Pre-QA baselines matched this filename.</div>
                  <div className="upqa-no-refs">Save this upload as a baseline or skip to review immediately.</div>
                </>
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

const LIVE_DATA_SOURCES = [
  {
    key: "roster",
    label: "Consultant roster & PTO",
    sampleText: "Development sample roster and PTO schedule",
    describe: (state) => [
      state.pcCount != null ? plural(state.pcCount, "PC") : "",
      state.qaCount != null ? `${state.qaCount} QA` : "",
    ].filter(Boolean).join(" · "),
    async upload(file) {
      const saved = await uploadRosterWorkbook(file);
      setRuntimeRosterOverride(saved);
      return `Loaded ${saved.pcRoster?.length || 0} PCs / ${saved.qaRoster?.length || 0} QA consultants from ${file.name}.`;
    },
    async reset() {
      await resetBackendRoster();
      clearRuntimeRosterOverride();
      return "Roster reset to the development sample.";
    },
  },
  {
    key: "routing",
    label: "Routing rules",
    sampleText: "Development sample market → capsule routing",
    describe: (state) => (state.count != null ? plural(state.count, "rule") : ""),
    async upload(file) {
      const saved = await uploadRoutingWorkbook(file);
      setLiveRoutes(saved);
      return `Loaded ${plural(saved?.routes?.length || 0, "routing rule")} from ${file.name}.`;
    },
    async reset() {
      await resetBackendRouting();
      setLiveRoutes(null);
      return "Routing rules reset to the development sample.";
    },
  },
  {
    key: "bob",
    label: "Book of Business",
    sampleText: "Development sample Book of Business",
    describe: (state) => (state.count != null ? plural(state.count, "entry", "entries") : ""),
    async upload(file) {
      const saved = await uploadBobWorkbook(file);
      return `Loaded ${plural(saved?.count ?? 0, "Book of Business entry", "Book of Business entries")} from ${file.name}.`;
    },
    async reset() {
      await resetBackendBob();
      return "Book of Business reset to the development sample.";
    },
  },
];

function formatDataTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function formatSourceLabel(source = "") {
  const text = String(source || "");
  if (/^sharepoint:/i.test(text)) return `SharePoint · ${text.slice("sharepoint:".length)}`;
  return text || "Uploaded";
}

function describeSharePoint(sharepoint) {
  if (!sharepoint?.configured) {
    return "SharePoint sync isn't configured on the server. Set the CMAT_SHAREPOINT_* settings, or upload the workbooks here.";
  }
  const parts = [sharepoint.syncMinutes ? `SharePoint sync every ${sharepoint.syncMinutes} min` : "SharePoint sync at server start"];
  parts.push(sharepoint.lastSyncAt ? `last synced ${formatDataTime(sharepoint.lastSyncAt)}` : "not synced yet");
  if (!sharepoint.authConfigured) parts.push("Microsoft Graph credentials missing");
  return parts.join(" · ");
}

export function WorkspaceSettingsModal({
  open,
  backendHealth,
  liveData,
  onRefreshHealth,
  onSaveBackendUrl,
  onClose,
}) {
  const [urlDraft, setUrlDraft] = useState(() => getIngestionApiUrl());
  const [checking, setChecking] = useState(false);
  const [liveBusy, setLiveBusy] = useState("");
  const [liveMessage, setLiveMessage] = useState({ text: "", error: false });
  const liveInputRefs = useRef({});
  useEscapeKey(open, onClose);
  const cardRef = useFocusTrap(open);

  useEffect(() => {
    if (open) {
      setUrlDraft(getIngestionApiUrl());
      setLiveMessage({ text: "", error: false });
    }
  }, [open]);

  const isOnline = Boolean(backendHealth?.online);
  const snapshot = liveData || getLiveDataSnapshot();
  const sharepoint = snapshot.sharepoint;

  const runLiveAction = async (busyKey, action, failurePrefix) => {
    setLiveBusy(busyKey);
    setLiveMessage({ text: "", error: false });
    try {
      const result = await action();
      await refreshLiveReferenceData().catch(() => {});
      setLiveMessage(typeof result === "string" ? { text: result, error: false } : result);
    } catch (err) {
      setLiveMessage({ text: `${failurePrefix}: ${err?.message || "unknown error"}`, error: true });
    } finally {
      setLiveBusy("");
    }
  };

  const handleLiveUpload = (source) => async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    await runLiveAction(source.key, () => source.upload(file), `${source.label} upload failed`);
  };

  const handleLiveReset = (source) =>
    runLiveAction(source.key, source.reset, `${source.label} reset failed (nothing was changed)`);

  const handleSync = () =>
    runLiveAction("sync", async () => {
      const result = await syncReferenceData();
      const datasets = result?.sharepoint?.datasets || result?.datasets || {};
      const failed = LIVE_DATA_SOURCES.filter((source) => datasets[source.key]?.configured && datasets[source.key]?.error);
      return failed.length
        ? { text: `Sync finished with errors for ${failed.map((source) => source.label).join(", ")}. The previous data was kept.`, error: true }
        : { text: "SharePoint sync finished.", error: false };
    }, "SharePoint sync failed");

  const handleRefresh = async () => {
    setChecking(true);
    try {
      await onRefreshHealth?.();
    } finally {
      setChecking(false);
    }
  };

  const handleSave = async () => {
    const clean = String(urlDraft || "").trim() || DEFAULT_LOCAL_INGESTION_API_URL;
    await onSaveBackendUrl?.(clean);
  };

  const handleResetLocal = async () => {
    setUrlDraft(DEFAULT_LOCAL_INGESTION_API_URL);
    await onSaveBackendUrl?.(DEFAULT_LOCAL_INGESTION_API_URL);
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="apple-drawer-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="workspace-settings-title"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          onClick={onClose}
        >
          <motion.aside
            initial={{ x: "100%", opacity: 0.6 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: "100%", opacity: 0.6 }}
            transition={APPLE_SPRING}
            className="apple-drawer-sheet"
            ref={cardRef}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="kp-rules-header">
              <div>
                <div role="heading" aria-level="2" id="workspace-settings-title" className="kp-rules-title">Workspace &amp; System Settings</div>
                <div className="kp-rules-sub">Manage parser connection, AI model readiness, and live reference data.</div>
              </div>
              <button type="button" className="apple-icon-close" onClick={onClose} aria-label="Close">
                <X size={16} />
              </button>
            </div>

            <div className="kp-rules-body" style={{ display: "grid", gap: 16, alignContent: "start" }}>
              <div className="kp-rules-section">
                <div className="kp-rules-section-title">Live Connection Status</div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: "50%",
                        background: isOnline ? "#10B981" : "#F59E0B",
                        display: "inline-block",
                        boxShadow: isOnline ? "0 0 0 3px rgba(16, 185, 129, 0.16)" : "0 0 0 3px rgba(245, 158, 11, 0.18)",
                      }}
                    />
                    <strong>{isOnline ? "Backend & Parser Connected" : "Local Rules Mode (Backend Offline)"}</strong>
                  </div>
                  <button type="button" className="kp-rules-btn-secondary" onClick={handleRefresh} disabled={checking}>
                    <RefreshCw size={12} style={{ marginRight: 5, verticalAlign: "-1px" }} />
                    {checking ? "Checking…" : "Refresh"}
                  </button>
                </div>
                <div style={{ marginTop: 10, fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.55 }}>
                  {isOnline ? (
                    <>
                      <div>Endpoint: <code>{backendHealth.url}</code></div>
                      <div>
                        Capabilities: Azure OpenAI {backendHealth.gptConfigured ? "Ready" : "Off"} · Anthropic {backendHealth.azureAnthropicConfigured ? "Ready" : "Off"} · OCR {backendHealth.ocrConfigured ? "Ready" : "Off"}
                      </div>
                    </>
                  ) : (
                    <div>
                      Reason: {backendHealth?.reason || "Not reachable"}. Run <code>.\start-local.ps1</code>, or start <code>uvicorn parse_file:app --port 8000</code> and check <code>PYTHON_API_URL</code> on the Next.js server.
                    </div>
                  )}
                </div>
              </div>

              <div className="kp-rules-section">
                <div className="kp-rules-section-title">Backend API URL</div>
                <input
                  type="text"
                  value={urlDraft}
                  onChange={(e) => setUrlDraft(e.target.value)}
                  placeholder={DEFAULT_LOCAL_INGESTION_API_URL}
                  className="apple-input"
                />
                <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 6, lineHeight: 1.5 }}>
                  Default: <code>{DEFAULT_LOCAL_INGESTION_API_URL}</code> (this app&apos;s secure proxy to the parser).
                  For local debugging only, a direct parser URL such as <code>{DIRECT_BACKEND_EXAMPLE_URL}</code> skips the proxy and its API key.
                </div>
              </div>

              <div className="kp-rules-section">
                <div className="kp-live-header">
                  <div className="kp-rules-section-title">Live data sources</div>
                  {snapshot.required ? <span className="kp-live-pill is-required">Live data required</span> : null}
                </div>
                {snapshot.gate?.blocked ? (
                  <div className="kp-live-banner is-blocked" role="status">
                    {snapshot.gate.message} People recommendations are paused until every source shows Live.
                  </div>
                ) : snapshot.gate?.sample?.length ? (
                  <div className="kp-live-banner is-info" role="status">
                    Development sample data is in use. Recommendations will be labeled as sample until every source shows Live.
                  </div>
                ) : null}
                <div className="kp-live-sources">
                  {LIVE_DATA_SOURCES.map((source) => {
                    const state = snapshot[source.key] || {};
                    const dataset = sharepoint?.datasets?.[source.key];
                    const meta = state.live
                      ? [formatSourceLabel(state.source), source.describe(state), state.updatedAt ? `updated ${formatDataTime(state.updatedAt)}` : ""].filter(Boolean).join(" · ")
                      : source.sampleText;
                    return (
                      <div className="kp-live-source" key={source.key}>
                        <div className="kp-live-source-main">
                          <div className="kp-live-source-name">
                            {source.label}
                            <span className={`kp-live-pill ${state.live ? "is-live" : "is-sample"}`}>{state.live ? "Live" : "Sample"}</span>
                          </div>
                          <div className="kp-live-source-meta">{meta}</div>
                          {dataset?.error ? <div className="kp-live-source-error">SharePoint: {dataset.error}</div> : null}
                        </div>
                        <div className="kp-live-source-actions">
                          <input
                            ref={(node) => { liveInputRefs.current[source.key] = node; }}
                            type="file"
                            accept=".xlsx,.xlsm"
                            style={{ display: "none" }}
                            onChange={handleLiveUpload(source)}
                          />
                          <button
                            type="button"
                            className="kp-rules-btn-secondary"
                            disabled={!isOnline || Boolean(liveBusy)}
                            onClick={() => liveInputRefs.current[source.key]?.click()}
                            title={isOnline ? `Upload the ${source.label.toLowerCase()} workbook` : "Start the backend to upload workbooks"}
                          >
                            <FileText size={12} style={{ marginRight: 5, verticalAlign: "-1px" }} />
                            {liveBusy === source.key ? "Updating…" : "Upload .xlsx"}
                          </button>
                          {state.live ? (
                            <button
                              type="button"
                              className="kp-rules-btn-secondary"
                              disabled={!isOnline || Boolean(liveBusy)}
                              onClick={() => handleLiveReset(source)}
                              title="Remove this live data and fall back to the development sample"
                            >
                              Reset
                            </button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="kp-live-sync">
                  <span>{isOnline ? describeSharePoint(sharepoint) : "Start the backend to load live data."}</span>
                  {isOnline && sharepoint?.configured ? (
                    <button
                      type="button"
                      className="kp-rules-btn-secondary"
                      disabled={Boolean(liveBusy) || sharepoint.syncing}
                      onClick={handleSync}
                    >
                      <RefreshCw size={12} style={{ marginRight: 5, verticalAlign: "-1px" }} />
                      {liveBusy === "sync" || sharepoint.syncing ? "Syncing…" : "Sync now"}
                    </button>
                  ) : null}
                </div>
                {liveMessage.text ? (
                  <div role="status" style={{ fontSize: 11.5, color: liveMessage.error ? "var(--kp-bad)" : "var(--kp-good)", marginTop: 8 }}>
                    {liveMessage.text}
                  </div>
                ) : null}
              </div>
            </div>

            <div className="kp-rules-footer">
              <button type="button" className="kp-rules-btn-secondary" onClick={handleResetLocal}>
                Use Default Proxy
              </button>
              <div className="kp-rules-actions">
                <button type="button" className="kp-rules-btn-secondary" onClick={onClose}>Cancel</button>
                <button type="button" className="kp-rules-btn-primary" onClick={handleSave}>Save &amp; Re-check</button>
              </div>
            </div>
          </motion.aside>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
