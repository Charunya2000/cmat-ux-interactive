"use client";

/**
 * AgentDesk.js
 * Kaiser Permanente · CMAT Agent for RFP Processing
 *
 * Modern glassmorphic UI with auto-greet flow.
 * Clicking an agent in the sidebar automatically opens a session
 * with a greeting message + quick prompt chips.
 * Rendered once by app/layout.js; the active agent follows the URL (see lib/agentRoutes.js).
 */

import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { usePathname, useRouter } from "next/navigation";
import { AnimatePresence, motion } from "framer-motion";
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  BookOpenCheck,
  CheckCircle2,
  FileText,
  Home,
  Link2,
  PanelLeft,
  Paperclip,
  Pencil,
  Pin,
  Plus,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  UploadCloud,
  X,
} from "lucide-react";
import { agentKeyFromPath, HOME_ROUTE, routeForAgent } from "../lib/agentRoutes.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { appConfirm, appNotify } from "./components/AppDialog.js";
import { useEscapeKey } from "./components/useEscapeKey.js";
import {
  APPLE_BLUR_TRANSITION,
  APPLE_SPRING,
  FileTypeBadge,
  ReasoningReceipt,
  SegmentedControl,
  SpotlightCard,
} from "./components/AppleMotionPrimitives.js";
import { QaManuscriptWorkbench } from "./components/StudioWorkbench.js";
import { HomePage } from "./components/HomePage.js";
import { MessageActions } from "./components/ChatResultCards.js";
import { matchSlashCommands } from "./components/chatInteractions.js";
import { createReasoningTracker, finalizeReasoning } from "./components/reasoningStream.js";
import { AGENT_CONFIG, AGENT_KEYS, runAgentTask } from "./agents.js";
import { computeQaContentHash, extractQaItems, normalizeQaItems, resolveQaRecord } from "./qa/qaReaderUtils.js";
import { looksLikeRubric } from "./scoring/scoringAgent.js";
import { getMarketOptions } from "./intake/rulesEngine.js";
import {
  DEFAULT_INTAKE_RULE_CONFIG,
  INTAKE_RULE_CONFIG_STORAGE_KEY,
  normalizeIntakeRuleConfig,
  readStoredIntakeRuleConfig,
  serializeIntakeRuleConfig,
} from "./intake/ruleConfig.js";
import {
  IntakeRuleManagerModal,
  tryApplyIntakeRuleEditFromChat,
} from "./intake/IntakeRuleManager.js";
import { setStoredIngestionApiUrl } from "./intake/config.js";
import { getTeamLeadNames } from "./intake/referenceData.js";
import { getLiveDataSnapshot, pollLiveReferenceData, refreshLiveReferenceData, subscribeLiveData } from "./intake/liveData.js";
import {
  isParserPasswordError,
  parseFilesWithBackend,
  loadQaSessions,
  saveQaSession,
  deleteQaSession,
  checkBackendHealth,
  generateSmartSessionTitle,
} from "./intake/llmClient.js";
import { hasCompoundFileHeader, parseUploadedFiles } from "./intake/fileParser.js";
import { QuestionGapModal } from "./scoring/QuestionGapModal.js";
import { WeakQuestionsModal } from "./scoring/WeakQuestionModal.js";
import {
  compactText,
  CriterionGapsRenderer,
  extractCriterionGapsFromMarkdown,
  extractScoringDeepDiveFromMarkdown,
  ScoringDeepDivePanel,
  stripCriterionGapsDataComment,
  stripScoringDeepDiveDataComment,
} from "./scoring/ScoringPanels.js";
import {
  FormattedLine,
  isTableRow,
  isTableSeparator,
  MarkdownTable,
} from "./components/MarkdownPrimitives.js";
import {
  FilePasswordPromptModal,
  PreQaUploadModal,
  RubricPromptModal,
  THINKING_STEPS_BY_AGENT,
  TypingIndicator,
  WorkspaceSettingsModal,
} from "./components/DeskModals.js";

// Agent definitions (look, copy, task runner, file roles, result cards) live in each
// agent's folder and are registered in ./agents.js.

// ─────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────
let _sessionCounter = 0;
const makeSessionId = () => `S${++_sessionCounter}_${Date.now()}`;
const timeLabel = () =>
  new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const titleFromFiles = (files = [], { preferNonRubric = false } = {}) => {
  if (!files.length) return null;
  const titleFile = preferNonRubric ? (files.find((file) => !looksLikeRubric(file)) || files[0]) : files[0];
  const base = titleFile.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
  const suffix = files.length > 1 ? ` +${files.length - 1}` : "";
  return `${base}${suffix}`.slice(0, 48);
};
const fileKey = (file) => `${file.name}:${file.size}:${file.lastModified}`;
const uniqueSessionTitle = (title, sessions = [], excludeId = null) => {
  if (!title) return title;
  const sameBaseCount = sessions.filter((s) => {
    if (s.id === excludeId) return false;
    const existing = (s.title || "").replace(/\s+#\d+$/, "");
    return existing === title;
  }).length;
  return sameBaseCount ? `${title} #${sameBaseCount + 1}` : title;
};

const cleanEntityFromFiles = (files = []) => {
  const primary = files.find((f) => f?.__cmatRole !== "rubric" && !looksLikeRubric(f)) || files[0];
  if (!primary?.name) return "";
  return primary.name
    .replace(/\.[^.]+$/, "")
    .replace(/^id\s*\d+[a-z0-9]*\s*[-–_]+\s*/i, "")
    .replace(/\b(20\d{2}|final|copy|protected|questionnaire|responses?|rfp|rfi|rfr|draft|scoring|rubric)\b/gi, " ")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .slice(0, 3)
    .join(" ");
};

const deriveHeuristicSmartTitle = ({ agentKey, userText = "", replyText = "", files = [] }) => {
  const cleanReply = String(replyText || "").replace(/<!--[\s\S]*?-->/g, "");
  const clientMatch =
    cleanReply.match(/\*\*Client(?:\s*\/\s*Group)?\*\*:\s*([^\n*]+)/i)?.[1]?.trim() ||
    cleanReply.match(/Scored against client rubric:\s*\*\*([^*]+)\*\*/i)?.[1]?.trim() ||
    "";
  const leadMatch = cleanReply.match(/\*\*Recommended Proposal Consultant:\s*([^*]+)\*\*/i)?.[1]?.trim() || "";
  const scoreMatch =
    cleanReply.match(/Scoreable match:\s*\*?\*?[0-9.]+\/[0-9.]+\s*\((\d+(?:\.\d+)?)%\)/i)?.[1] ||
    cleanReply.match(/(?:Overall(?:\s+Proposal)?\s+Score|Proposal Readiness Score)[^0-9]*(\d+)/i)?.[1] ||
    "";
  const entity = (clientMatch && !/not detected/i.test(clientMatch) ? clientMatch : cleanEntityFromFiles(files))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24);

  const agentTitle = AGENT_CONFIG[agentKey]?.smartTitle?.({ userText, entity, leadMatch, scoreMatch });
  if (agentTitle) return agentTitle;
  const cleanUser = String(userText || "").replace(/\s+/g, " ").trim();
  return cleanUser ? cleanUser.slice(0, 42) : "Workspace Session";
};

const tagFileRole = (file, agentKey, explicitRole = "", existingFiles = []) => {
  if (!file) return file;
  let role = explicitRole || file.__cmatRole || "";
  if (!role) {
    role = AGENT_CONFIG[agentKey]?.defaultFileRole(file, existingFiles) || (existingFiles.length === 0 ? "packet" : "companion");
  }
  try {
    file.__cmatRole = role;
  } catch {
    // Ignore read-only File prototypes if any
  }
  return file;
};

const isRubric = (file) => file.__cmatRole ? file.__cmatRole === "rubric" : looksLikeRubric(file);

const roleBadgeMeta = (file, agentKey) => (AGENT_CONFIG[agentKey] || AGENT_CONFIG.intake).roleBadge(file);

const fmtSize = (b) => {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
};

const escapeHtml = (value = "") =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");


// Team leads come from the active roster so live leads are recognized too.
const sanitizeDirectorNames = (text = "") => text;

const extractPersonNames = (text = "") => {
  const directorNames = new Set(getTeamLeadNames());
  const blocked = new Set([
    "Proposal Consultant",
    "Recommended Proposal",
    "Comparison Summary",
    "Practical Takeaway",
    "Missing Due",
    "Content Complexity",
    "Question Volume",
    "Opportunity Type",
    "Melody Dennis",
    "Keva Peairs",
    "Director Melody",
    "Director Keva",
  ]);
  return [...new Set(
    [...text.matchAll(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)\b/g)]
      .map((m) => m[1].trim())
      .filter((name) => !blocked.has(name) && !directorNames.has(name) && !/^(Level|Score|Capacity|PTO|RFP|RFR)\b/.test(name))
  )].slice(0, 4);
};

const normalizePrompt = (value = "") => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const SUGGESTED_PROMPT_TARGET = 5;
const SCORE_PROVIDER_STORAGE_KEY = "cmat.score-model-provider";
const addPrompt = (prompts, prompt) => {
  if (prompt && !prompts.some((existing) => normalizePrompt(existing) === normalizePrompt(prompt))) prompts.push(prompt);
};
const editablePromptDraft = (prompt = "") => {
  if (!/\[[^\]]+\]/.test(prompt)) return null;
  return `${prompt.replace(/\s*\[[^\]]+\]/g, " ").replace(/\s+/g, " ").trimEnd()} `;
};

const alreadyCovered = (prompt, history = []) => {
  const p = normalizePrompt(prompt);
  const userTurns = history.filter((m) => m.role === "user").map((m) => normalizePrompt(m.content));
  if (userTurns.some((turn) => turn === p || turn.includes(p) || p.includes(turn))) return true;
  const promptNames = extractPersonNames(prompt);
  return promptNames.length > 0 && userTurns.some((turn) => promptNames.every((name) => turn.includes(normalizePrompt(name))));
};

const parseSuggestedPrompts = (text = "") => {
  const marker = "**Suggested next prompts**";
  if (!text.includes(marker)) return [];
  return text
    .slice(text.indexOf(marker) + marker.length)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).trim())
    .filter(Boolean);
};

const outputAwarePrompts = (agentKey, text = "", history = []) => {
  const lower = text.toLowerCase();
  const names = extractPersonNames(text);
  const prompts = [];

  AGENT_CONFIG[agentKey]?.followUpPrompts({ text, lower, names, history, add: (prompt) => addPrompt(prompts, prompt) });

  return prompts;
};

const ensureSuggestedPrompts = (agentKey, text = "", history = []) => {
  const cleanText = sanitizeDirectorNames(text);
  const hasStructuredPrompts = cleanText.includes("**Suggested next prompts**");
  const body = hasStructuredPrompts ? cleanText.slice(0, cleanText.indexOf("**Suggested next prompts**")).trimEnd() : cleanText;
  if (
    /Please upload an RFP, RFI, or RFR file/i.test(body) ||
    /trained only to answer KP CMAT RFP related enquiries/i.test(body)
  ) {
    return body;
  }
  const contextualPrompts = outputAwarePrompts(agentKey, body, history);
  const sourcePrompts = hasStructuredPrompts
    ? [...parseSuggestedPrompts(cleanText), ...contextualPrompts]
    : contextualPrompts;
  const uniquePrompts = [];
  sourcePrompts.map(sanitizeDirectorNames).forEach((prompt) => addPrompt(uniquePrompts, prompt));
  const filteredPrompts = uniquePrompts.filter((prompt) => !alreadyCovered(prompt, history));
  const prompts = isClassificationDetailPrompt(body)
    ? [
        ...filteredPrompts.filter((prompt) => !/proceed with available information/i.test(prompt)),
        ...filteredPrompts.filter((prompt) => /proceed with available information/i.test(prompt)).slice(0, 1),
      ]
    : [
        ...filteredPrompts,
        ...uniquePrompts.filter((prompt) => !filteredPrompts.some((existing) => normalizePrompt(existing) === normalizePrompt(prompt))),
      ].slice(0, SUGGESTED_PROMPT_TARGET);
  if (!prompts.length) return body;
  return `${body}\n\n**Suggested next prompts**\n${prompts.map((p) => `- ${p}`).join("\n")}`;
};

const isClassificationDetailPrompt = (text = "") =>
  text.includes("I need a little more classification detail") && text.includes("Missing or weak fields:");

const hasOpenClassificationPrompt = (messages = []) => {
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  return !!lastAssistant && isClassificationDetailPrompt(lastAssistant.content);
};

const normalizeScoreProvider = (value = "") => (String(value || "").toLowerCase() === "anthropic" ? "anthropic" : "gpt");
const fileListSignature = (files = []) => (files || []).map((f) => `${f?.name || ""}:${f?.size || 0}`).join("|");
const hasLikelyProtectedContainer = async (files = []) => {
  for (const file of files || []) {
    const name = String(file?.name || "").toLowerCase();
    if (!/\.(xlsx|xlsm)$/.test(name) || !file?.arrayBuffer) continue;
    try {
      const buffer = await file.arrayBuffer();
      if (hasCompoundFileHeader(buffer)) return true;
    } catch {
      // Ignore local file-read failures and continue normal flow.
    }
  }
  return false;
};
const sanitizeErrorDetail = (detail = "") =>
  String(detail || "")
    .replace(/((?:api[-_ ]?key|token|secret|password)\s*[:=]\s*)([^,\n]+)/gi, "$1[redacted]")
    .slice(0, 300);

// Rate-limit and size messages from the backend are already plain and actionable.
const errorReplyContent = (err, detail) =>
  err?.status === 429 || err?.status === 413 || err?.allFilesFailed
    ? `**I couldn’t complete that request.**\n\n${detail}`
    : `**I couldn’t complete that request.**\n\nTechnical detail: ${detail}\n\nPlease try again. If this keeps happening, refresh the page and re-upload the file.`;

const readStoredScoreProvider = () => {
  if (typeof window === "undefined") return "gpt";
  try {
    return normalizeScoreProvider(window.localStorage.getItem(SCORE_PROVIDER_STORAGE_KEY) || "gpt");
  } catch {
    return "gpt";
  }
};

// ─────────────────────────────────────────────
// AGENT ORCHESTRATOR DISPATCH
// ─────────────────────────────────────────────
function callAgentAPI(agentKey, history, uploadedFiles, options = {}) {
  return runAgentTask(agentKey, history, uploadedFiles, options);
}

const cleanThinkingSnippet = (value = "") =>
  String(value || "")
    .replace(/\s+/g, " ")
    .replace(/^[\-•·\s]+/, "")
    .trim()
    .slice(0, 140);

// ─────────────────────────────────────────────
function KaiserLogo() {
  return (
    <svg
      width="20"
      height="19"
      viewBox="0 0 220 200"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-label="Kaiser Permanente logo"
    >
      <g fill="#FFFFFF">
        <polygon points="110,170 8,128 8,144" />
        <polygon points="110,170 16,158 22,170" />
        <polygon points="110,170 42,182 52,188" />
        <polygon points="110,170 212,128 212,144" />
        <polygon points="110,170 204,158 198,170" />
        <polygon points="110,170 178,182 168,188" />
      </g>
      <g fill="#FFFFFF">
        <circle cx="52" cy="58" r="17" />
        <path d="M 18 170 Q 18 90 52 80 Q 86 90 86 170 Z" />
        <circle cx="168" cy="58" r="17" />
        <path d="M 134 170 Q 134 90 168 80 Q 202 90 202 170 Z" />
        <circle cx="110" cy="38" r="19" />
        <path d="M 72 170 Q 72 68 110 58 Q 148 68 148 170 Z" />
      </g>
      <path d="M 78 170 Q 110 144 142 170 Z" fill="#003B71" />
    </svg>
  );
}

// ─────────────────────────────────────────────
// STUDIO CHROME COMPONENTS
// ─────────────────────────────────────────────
function Topbar({ sidebarOpen, onToggleSidebar, onAvatarClick, backendHealth, onHome, showHome }) {
  const isBackendOnline = Boolean(backendHealth?.online);
  const llmReady = Boolean(backendHealth?.gptConfigured || backendHealth?.azureAnthropicConfigured);
  const topLabel = !backendHealth
    ? "Checking system…"
    : isBackendOnline
      ? (llmReady ? "AI & Parser Ready" : "Parser Ready · Local Rules")
      : "Local Rules Mode";
  const topTitle = !backendHealth
    ? "Checking backend connection…"
    : isBackendOnline
      ? `Connected to ${backendHealth.url}`
      : `Backend offline (${backendHealth.reason || "unreachable"}). Deterministic local checks remain active.`;

  return (
    <header className="kp-topbar">
      <div className="kp-brand">
        {!showHome && (
          <button
            type="button"
            className={`kp-icon-btn${sidebarOpen ? " active" : ""}`}
            onClick={onToggleSidebar}
            title={sidebarOpen ? "Hide sidebar (Ctrl+\\)" : "Show sidebar (Ctrl+\\)"}
            aria-label="Toggle sidebar"
          >
            <PanelLeft size={16} strokeWidth={1.85} />
          </button>
        )}
        <button
          type="button"
          className="kp-brand-home"
          onClick={onHome}
          title="Go to the CMAT Studio home page"
          aria-label="CMAT Studio home"
        >
          <div className="kp-logo-wrap">
            <KaiserLogo />
          </div>
          <div className="kp-brand-text">
            <span className="kp-brand-eyebrow">Kaiser Permanente</span>
            <span className="kp-brand-divider">/</span>
            <span className="kp-brand-wordmark">
              CMAT Studio
              <span className="kp-brand-wordmark-sub">RFP Proposal Intelligence</span>
            </span>
          </div>
        </button>
      </div>

      <div className="kp-topbar-right">
        <button
          type="button"
          className={`kp-status-pill${isBackendOnline ? "" : " local"}`}
          title={topTitle}
          onClick={onAvatarClick}
          style={{ cursor: "pointer" }}
        >
          <span className="kp-status-dot" />
          <span>{topLabel}</span>
        </button>
        <button
          type="button"
          className="kp-avatar"
          onClick={onAvatarClick}
          title="Workspace & system settings"
          aria-label="Workspace settings"
        >
          <Settings2 size={15} strokeWidth={1.85} />
        </button>
      </div>
    </header>
  );
}

function AgentCard({ agentKey, isActive, onClick }) {
  const cfg = AGENT_CONFIG[agentKey];
  const Icon = cfg.Icon;
  return (
    <div
      className={`kp-agent-card${isActive ? " active" : ""}`}
      style={{
        "--card-accent": cfg.color,
        "--card-dark": cfg.accentDark,
        "--card-soft": cfg.accentSoft,
        "--card-border": cfg.accentBorder,
        "--card-gradient": cfg.gradient,
      }}
      onClick={onClick}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick?.();
        }
      }}
    >
      {isActive && (
        <motion.div
          layoutId="active-cmat-agent-card"
          className="kp-agent-card-pill"
          transition={APPLE_SPRING}
        />
      )}
      <span className="kp-agent-step-num">{cfg.step}</span>
      <div className="kp-agent-icon-bubble">
        <Icon size={16} strokeWidth={1.95} />
      </div>
      <div className="kp-agent-info">
        <div className="kp-agent-name">{cfg.shortName}</div>
        <div className="kp-agent-desc">{cfg.desc}</div>
      </div>
    </div>
  );
}

function SessionItem({
  session,
  agentKey,
  isActive,
  onSelect,
  onDelete,
  onRename,
  onTogglePin,
  onMove,
  canMoveUp,
  canMoveDown,
  scopeIds,
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const cfg = AGENT_CONFIG[agentKey];
  const title = session.title || "New conversation";

  const beginEdit = (event) => {
    event.stopPropagation();
    setDraftTitle(title);
    setIsEditing(true);
  };

  const commitEdit = (event) => {
    event?.stopPropagation?.();
    const nextTitle = String(draftTitle || "").trim();
    onRename?.(session.id, nextTitle || "New conversation");
    setIsEditing(false);
  };

  const cancelEdit = (event) => {
    event?.stopPropagation?.();
    setIsEditing(false);
    setDraftTitle("");
  };

  return (
    <div
      className={`kp-session-item${isActive ? " active" : ""}`}
      onClick={() => onSelect(session.id)}
    >
      <div className="kp-session-dot" style={{ background: isActive ? cfg.color : "var(--border)" }} />
      <div className="kp-session-text">
        {isEditing ? (
          <input
            className="kp-session-inline-edit"
            value={draftTitle}
            autoFocus
            onClick={(event) => event.stopPropagation()}
            onChange={(event) => setDraftTitle(event.target.value)}
            onBlur={commitEdit}
            onKeyDown={(event) => {
              if (event.key === "Enter") commitEdit(event);
              if (event.key === "Escape") {
                event.stopPropagation();
                cancelEdit(event);
              }
            }}
          />
        ) : (
          <div className="kp-session-title" title={title}>{title}</div>
        )}
      </div>
      <div className="kp-session-actions">
        <button
          type="button"
          className={`kp-session-action-btn${session.pinned ? " pin-active" : ""}`}
          onClick={(event) => { event.stopPropagation(); onTogglePin?.(session.id); }}
          title={session.pinned ? "Unpin" : "Pin"}
          aria-label={session.pinned ? "Unpin session" : "Pin session"}
        >
          <Pin size={12} strokeWidth={1.9} />
        </button>
        <button
          type="button"
          className="kp-session-action-btn"
          onClick={(event) => { event.stopPropagation(); onMove?.(session.id, "up", scopeIds || []); }}
          title="Move up" aria-label="Move session up"
          disabled={!canMoveUp}
        >
          <ArrowUp size={12} strokeWidth={1.9} />
        </button>
        <button
          type="button"
          className="kp-session-action-btn"
          onClick={(event) => { event.stopPropagation(); onMove?.(session.id, "down", scopeIds || []); }}
          title="Move down" aria-label="Move session down"
          disabled={!canMoveDown}
        >
          <ArrowDown size={12} strokeWidth={1.9} />
        </button>
        <button
          type="button"
          className="kp-session-action-btn"
          onClick={beginEdit}
          title="Rename" aria-label="Rename session"
        >
          <Pencil size={12} strokeWidth={1.9} />
        </button>
      </div>
      <button
        type="button"
        className="kp-session-del"
        onClick={(e) => { e.stopPropagation(); onDelete(session.id); }}
        title="Delete conversation" aria-label="Delete conversation"
      >
        <Trash2 size={12.5} strokeWidth={1.9} />
      </button>
    </div>
  );
}

function FileList({ files, agentKey = "intake", onRemove, onToggleRole }) {
  if (files.length === 0) {
    return (
      <div className="kp-no-files">
        No files yet — use the <Paperclip size={11} strokeWidth={2} aria-hidden="true" /> in the chat bar or drop files anywhere.
      </div>
    );
  }
  return (
    <>
      {files.map((f, i) => {
        const badge = roleBadgeMeta(f, agentKey);
        return (
          <motion.div
            key={f.name + i}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={APPLE_SPRING}
            className="kp-file-item"
          >
            <FileTypeBadge filename={f.name} size={28} />
            <div className="kp-file-info">
              <div className="kp-file-name" title={f.name}>{f.name}</div>
              <div className="kp-file-meta-row">
                <span className="kp-file-size apple-tabular">{fmtSize(f.size)}</span>
                {badge && (
                  <button
                    type="button"
                    className={`kp-role-badge${badge.toggleHint ? " toggleable" : ""}`}
                    onClick={() => badge.toggleHint && onToggleRole?.(i)}
                    title={badge.toggleHint || badge.label}
                    style={{ "--badge-bg": badge.bg, "--badge-fg": badge.color }}
                  >
                    {badge.label}
                  </button>
                )}
              </div>
            </div>
            <button
              type="button"
              className="kp-file-remove"
              onClick={() => onRemove(i)}
              title="Remove file"
            >
              <X size={13} strokeWidth={2} />
            </button>
          </motion.div>
        );
      })}
    </>
  );
}

function Sidebar({
  currentAgent,
  onSelectAgent,
  onHome,
  onNewSession,
  sessions,
  currentSessionId,
  onSelectSession,
  onDeleteSession,
  onRenameSession,
  onTogglePinSession,
  onMoveSession,
  uploadedFiles,
  onAttach,
  onRemoveFile,
  onToggleFileRole,
}) {
  const [sessionSearch, setSessionSearch] = useState("");
  const normalizedQuery = String(sessionSearch || "").trim().toLowerCase();
  const filteredSessions = sessions.filter((session) => {
    if (!normalizedQuery) return true;
    const title = String(session.title || "New conversation").toLowerCase();
    return title.includes(normalizedQuery);
  });
  const pinnedSessions = filteredSessions.filter((session) => Boolean(session.pinned));
  const regularSessions = filteredSessions.filter((session) => !session.pinned);

  const renderSessionList = (items) => {
    const ids = items.map((session) => session.id);
    return items.map((session, index) => (
      <SessionItem
        key={session.id}
        session={session}
        agentKey={currentAgent}
        isActive={session.id === currentSessionId}
        onSelect={onSelectSession}
        onDelete={onDeleteSession}
        onRename={onRenameSession}
        onTogglePin={onTogglePinSession}
        onMove={onMoveSession}
        canMoveUp={index > 0}
        canMoveDown={index < items.length - 1}
        scopeIds={ids}
      />
    ));
  };

  return (
    <aside className="kp-sidebar">
      <div className="kp-sidebar-header">
        <div className="kp-sidebar-label" style={{ marginBottom: 0 }}>Agents</div>
        <button type="button" className="kp-sidebar-home-btn" onClick={onHome} title="Back to all agents">
          <Home size={13} strokeWidth={2} />
          <span>Home</span>
        </button>
      </div>
      <div className="kp-sidebar-scroll">
        <div className="kp-sidebar-top">
          {AGENT_KEYS.map((key) => (
            <AgentCard
              key={key}
              agentKey={key}
              isActive={currentAgent === key}
              onClick={() => onSelectAgent(key)}
            />
          ))}

          <button type="button" className="kp-new-chat-btn" onClick={onNewSession}>
            <Plus size={14} strokeWidth={2} />
            <span>New Session</span>
          </button>
        </div>

        <div className="kp-sidebar-files">
          <div className="kp-sidebar-divider" />
          <div className="kp-sidebar-label kp-sidebar-label-row">
            <span>Session Packet {uploadedFiles.length > 0 ? `(${uploadedFiles.length})` : ""}</span>
            <button
              type="button"
              className="kp-sidebar-add-btn"
              onClick={onAttach}
              title="Add files to this session"
              aria-label="Add files to this session"
            >
              <Plus size={13} strokeWidth={2.2} />
            </button>
          </div>
          <FileList
            files={uploadedFiles}
            agentKey={currentAgent}
            onRemove={onRemoveFile}
            onToggleRole={onToggleFileRole}
          />
        </div>

        <div className="kp-sessions-panel">
          <div className="kp-sidebar-divider" />
          <div className="kp-sidebar-label" style={{ padding: "0 2px" }}>
            History
          </div>
          <div className="kp-sessions-section">
            <input
              className="kp-session-search"
              value={sessionSearch}
              onChange={(event) => setSessionSearch(event.target.value)}
              placeholder="Filter sessions…"
            />
            {filteredSessions.length > 0 ? (
              <>
                {pinnedSessions.length > 0 && (
                  <>
                    <div className="kp-session-section-title">Pinned</div>
                    {renderSessionList(pinnedSessions)}
                  </>
                )}
                {regularSessions.length > 0 && (
                  <>
                    <div className="kp-session-section-title">Recent</div>
                    {renderSessionList(regularSessions)}
                  </>
                )}
              </>
            ) : (
              <div className="kp-empty-sessions">
                {sessions.length > 0 ? "No matching sessions" : "No sessions yet"}
              </div>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}

function ChatHeader({
  agentKey,
  manuscriptOpen,
  onToggleManuscript,
  hasFiles,
  scoreModelProvider,
  onScoreModelChange,
  intakeRuleConfig,
  onOpenIntakeRules,
}) {
  const cfg = AGENT_CONFIG[agentKey];
  const AgentIcon = cfg.Icon;
  const showScoringModelSwitch = agentKey === "score";
  const showIntakeRulesButton = agentKey === "intake";
  const showManuscriptToggle = agentKey === "qa" && (hasFiles || manuscriptOpen);
  const hasRuleEdits =
    JSON.stringify(normalizeIntakeRuleConfig(intakeRuleConfig || {})) !==
    JSON.stringify(DEFAULT_INTAKE_RULE_CONFIG);

  return (
    <div className="kp-chat-header">
      <div className="kp-chat-agent">
        <div className="kp-chat-agent-icon">
          <AgentIcon size={17} strokeWidth={1.9} />
        </div>
        <div>
          <div className="kp-chat-agent-name">{cfg.name}</div>
          <div className="kp-chat-agent-sub">{cfg.subtitle}</div>
        </div>
      </div>

      <div className="kp-chat-header-actions">
        {showIntakeRulesButton && (
          <button type="button" className="kp-rules-btn" onClick={() => onOpenIntakeRules?.()}>
            <SlidersHorizontal size={13} strokeWidth={1.9} />
            <span>Rules</span>
            {hasRuleEdits ? <span className="kp-rules-btn-badge">Edited</span> : null}
          </button>
        )}

        {showScoringModelSwitch && (
          <SegmentedControl
            id="score-model"
            size="sm"
            value={scoreModelProvider || "gpt"}
            onChange={onScoreModelChange}
            options={[
              { value: "gpt", label: "GPT", title: "Azure OpenAI GPT" },
              { value: "anthropic", label: "Sonnet", title: "Azure Anthropic Claude Sonnet" },
            ]}
          />
        )}

        {showManuscriptToggle && (
          <button
            type="button"
            className={`kp-manuscript-btn${manuscriptOpen ? " active" : ""}`}
            onClick={onToggleManuscript}
            aria-pressed={manuscriptOpen}
          >
            {manuscriptOpen ? (
              <>
                <ArrowLeft size={13} strokeWidth={2} />
                <span>Back to chat</span>
              </>
            ) : (
              <>
                <BookOpenCheck size={13} strokeWidth={1.9} />
                <span>Open manuscript review</span>
              </>
            )}
          </button>
        )}
      </div>
    </div>
  );
}

function GreetingMessage({
  agentKey,
  onPromptClick,
  onRunWithUpload,
  uploadedFile,
  uploadedFiles = [],
  onFiles,
  onAttach,
  compact = false,
  onOpenManuscript,
}) {
  const cfg = AGENT_CONFIG[agentKey];
  const g = cfg.greeting;
  const hasFile = Boolean(uploadedFile);
  const [dragOver, setDragOver] = useState(false);

  if (compact) {
    if (!hasFile) return null;
    return (
      <div className="kp-greeting-compact">
        <div className="kp-greeting-compact-left">
          <FileTypeBadge filename={uploadedFile.name} size={24} />
          <strong style={{ color: "var(--text)", fontWeight: 600 }}>{uploadedFile.name}</strong>
          {uploadedFiles.length > 1 ? (
            <span className="wb-chip neutral">+{uploadedFiles.length - 1} more</span>
          ) : (
            <span className="apple-tabular kp-greeting-compact-size">
              {fmtSize(uploadedFile.size)}
            </span>
          )}
        </div>
        {agentKey === "qa" && onOpenManuscript && (
          <button type="button" className="kp-greeting-compact-btn" onClick={onOpenManuscript}>
            <span>Open manuscript review</span>
            <ArrowUpRight size={13} />
          </button>
        )}
      </div>
    );
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 10, filter: "blur(4px)" }}
      animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
      transition={APPLE_BLUR_TRANSITION}
      className="kp-hero-empty"
    >
      <div>
        <div className="kp-hero-badge">
          <Sparkles size={12} strokeWidth={2} />
          <span>{g.badge}</span>
        </div>
        <h1 className="kp-hero-title" style={{ marginTop: 10 }}>
          {hasFile ? g.headlineWithFile : g.headline}
        </h1>
        <p className="kp-hero-subtitle">
          {hasFile ? (
            <>
              <strong style={{ color: "var(--text)" }}>{uploadedFile.name}</strong>
              {uploadedFiles.length > 1
                ? ` and ${uploadedFiles.length - 1} companion ${uploadedFiles.length === 2 ? "file" : "files"} `
                : " "}
              {uploadedFiles.length > 1 ? g.bodyWithFile.replace(/^is\b/, "are") : g.bodyWithFile}
            </>
          ) : (
            g.body
          )}
        </p>
      </div>

      <div
        className={`kp-hero-dropcard${dragOver ? " dragover" : ""}`}
        onClick={onAttach}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          onFiles?.(e.dataTransfer.files);
        }}
      >
        <div className="kp-hero-drop-left">
          <div className="kp-hero-drop-icon">
            {hasFile ? (
              <FileTypeBadge filename={uploadedFile.name} size={36} />
            ) : (
              <UploadCloud size={21} strokeWidth={1.8} />
            )}
          </div>
          <div>
            <div className="kp-hero-drop-title">
              {hasFile
                ? `${uploadedFiles.length} ${uploadedFiles.length === 1 ? "file" : "files"} staged in packet`
                : cfg.uploadTitle}
            </div>
            <div className="kp-hero-drop-hint">
              {hasFile
                ? uploadedFiles.map((f) => f.name).join(" · ")
                : `${cfg.uploadHint} — or drag & drop anywhere`}
            </div>
          </div>
        </div>
        <span className="kp-hero-drop-cta">{hasFile ? "Add Files" : "Browse Files"}</span>
      </div>

      <div>
        <div className="kp-quick-prompts-label">
          {hasFile ? "Select an action to begin" : "Pick an action — I'll ask for the file, then run it"}
        </div>
        <div className="kp-action-bento-grid">
          {g.capabilities.map((cap) => {
            const CapIcon = cap.Icon;
            return (
              <SpotlightCard
                key={cap.label}
                className="kp-action-bento-item"
                onClick={() => {
                  if (hasFile) {
                    onPromptClick?.(cap.prompt);
                  } else {
                    onRunWithUpload?.(cap.prompt);
                  }
                }}
              >
                <div className="kp-action-bento-top">
                  <div className="kp-action-bento-icon">
                    <CapIcon size={16} strokeWidth={1.95} />
                  </div>
                  <ArrowUpRight size={14} strokeWidth={1.9} className="kp-action-bento-arrow" />
                </div>
                <div className="kp-action-bento-label">{cap.label}</div>
                <div className="kp-action-bento-desc">{cap.desc}</div>
              </SpotlightCard>
            );
          })}
        </div>
      </div>
    </motion.div>
  );
}

function extractSuggestedPrompts(text = "") {
  const marker = "**Suggested next prompts**";
  const idx = text.indexOf(marker);
  if (idx < 0) return { body: text, prompts: [] };
  const body = text.slice(0, idx).trimEnd();
  const promptText = text.slice(idx + marker.length);
  const prompts = promptText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).trim())
    .filter(Boolean);
  return { body, prompts };
}

function parseClassificationBody(body = "") {
  const missingMatch = body.match(/Missing or weak fields:\n([\s\S]*?)\n\n\*\*Detected so far\*\*/);
  const detectedMatch = body.match(/\*\*Detected so far\*\*\n([\s\S]*?)(?:\n\nPlease provide|$)/);
  const missingFields = (missingMatch?.[1] || "")
    .split("\n")
    .map((line) => line.replace(/^-\s+/, "").replace(/\*\*/g, "").trim())
    .filter(Boolean);
  const detectedFields = (detectedMatch?.[1] || "")
    .split("\n")
    .map((line) => line.replace(/^-\s+/, "").replace(/\*\*/g, "").trim())
    .filter(Boolean)
    .map((line) => {
      const [label, ...value] = line.split(":");
      return { label: label?.trim(), value: value.join(":").trim() || "Not detected" };
    })
    .filter((field) => field.label);
  return { missingFields, detectedFields };
}

const CLASSIFICATION_FIELD_OPTIONS = [
  { match: /market|location/i, prompt: "Update market region to", get options() { return getMarketOptions(); } },
  { match: /business/i, prompt: "Update business line to", options: ["Large Group", "National Accounts", "Small Group"] },
  { match: /opportunity/i, prompt: "Update opportunity type to", options: ["Renewal", "New business"] },
  { match: /request/i, prompt: "Update request type to", options: ["RFP", "RFR", "RFI"] },
  { match: /product|funding/i, prompt: "Update product/funding type to", options: ["Fully insured medical", "Self-funded medical"] },
];

const classificationOptionsFor = (fieldLabel = "") =>
  CLASSIFICATION_FIELD_OPTIONS.find((entry) => entry.match.test(fieldLabel)) || null;

function ClassificationPromptCard({ body, prompts, hasFile, onPromptClick }) {
  const { missingFields, detectedFields } = parseClassificationBody(body);
  const sortedPrompts = [...prompts].sort((a, b) => {
    const aProceed = /proceed with available information/i.test(a);
    const bProceed = /proceed with available information/i.test(b);
    return Number(aProceed) - Number(bProceed);
  });
  return (
    <div className="kp-classification-card">
      <div className="kp-classification-header">
        <div className="kp-classification-icon">
          <AlertTriangle size={16} strokeWidth={2} />
        </div>
        <div>
          <div className="kp-classification-title">Additional classification context recommended</div>
          <div className="kp-classification-note">
            Confirm or update any missing fields below for higher-confidence consultant routing, or continue with the detected packet fields.
          </div>
        </div>
      </div>
      <div className="kp-classification-columns">
        <div className="kp-classification-section missing">
          <div className="kp-classification-section-title">Missing / Weak · pick an answer</div>
          {missingFields.map((field) => {
            const choice = classificationOptionsFor(field);
            return (
              <div key={field} className="kp-classification-missing">
                <div className="kp-classification-field">
                  <AlertTriangle size={12.5} strokeWidth={2} className="kp-classification-warn-icon" />
                  <span className="kp-classification-field-label">{field}</span>
                </div>
                {choice && (
                  <div className="kp-option-chips" role="group" aria-label={`Choose ${field}`}>
                    {choice.options.map((option) => (
                      <button
                        key={option}
                        type="button"
                        className="kp-option-chip"
                        disabled={!hasFile}
                        onClick={() => hasFile && onPromptClick?.(`${choice.prompt} ${option}`)}
                      >
                        {option}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="kp-option-chip other"
                      disabled={!hasFile}
                      onClick={() => hasFile && onPromptClick?.(`${choice.prompt} [value]`)}
                    >
                      Other…
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className="kp-classification-section">
          <div className="kp-classification-section-title">Detected So Far</div>
          {detectedFields.map((field) => (
            <div key={field.label} className="kp-classification-field">
              <span className="kp-classification-field-label">{field.label}:</span>
              <span className="kp-classification-field-value">{field.value}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="kp-quick-prompts-label" style={{ marginTop: 2, marginBottom: 8 }}>
        Next Steps
        {!hasFile && <span className="kp-gating-badge">File needed</span>}
      </div>
      <div className="kp-suggested-prompts">
        {sortedPrompts.map((prompt) => {
          const isProceed = /proceed with available information/i.test(prompt);
          return (
            <button
              key={prompt}
              type="button"
              className={`kp-suggested-prompt-btn${isProceed ? " proceed" : ""}`}
              onClick={() => hasFile && onPromptClick?.(prompt)}
              disabled={!hasFile}
              title={!hasFile ? "Re-upload or select a session file first" : ""}
            >
              {isProceed ? "Continue with available fields" : prompt}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function MessageBubble({
  agentKey,
  message,
  onPromptClick,
  hasFile,
  isLatestAssistant = false,
  isBusy = false,
  fileBaseName = "",
  onRegenerate,
  onApproveAssignment,
  onOpenIntakeRules,
  onOpenManuscript,
  onCriterionGapClick,
  onOpenWeakQuestionsModal,
}) {
  const isUser = message.role === "user";
  const canAct = hasFile && !isBusy;

  const renderResultCard = (text) =>
    AGENT_CONFIG[agentKey]?.renderResultCard?.(text, {
      message,
      canAct,
      hasFile,
      onPromptClick,
      onApproveAssignment,
      onOpenIntakeRules,
      onOpenManuscript,
      onOpenWeakQuestionsModal,
    }) ?? null;

  const renderContent = (text) => {
    const criterionGaps = extractCriterionGapsFromMarkdown(text);
    const scoringDeepDive = extractScoringDeepDiveFromMarkdown(text);
    const cleanText = stripScoringDeepDiveDataComment(stripCriterionGapsDataComment(text));

    const { body, prompts } = extractSuggestedPrompts(cleanText);
    if (isClassificationDetailPrompt(body)) {
      return <ClassificationPromptCard body={body} prompts={prompts} hasFile={hasFile} onPromptClick={onPromptClick} />;
    }

    const resultCard = renderResultCard(text);
    const lines = body.split("\n");
    const rendered = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const dropdownStartPattern = /^\[\[dropdown:(.+)\]\]$/i;
      const dropdownEndPattern = /^\[\[\/dropdown\]\]$/i;
      const dropdownMatch = line.trim().match(dropdownStartPattern);
      if (dropdownMatch) {
        const title = dropdownMatch[1].trim();
        const dropdownLines = [];
        i += 1;
        while (i < lines.length && !dropdownEndPattern.test(lines[i].trim())) {
          dropdownLines.push(lines[i]);
          i += 1;
        }
        rendered.push(
          <details key={`dd-${i}-${title}`} className="kp-dropdown-block">
            <summary className="kp-dropdown-summary"><FormattedLine text={title} /></summary>
            <div className="kp-dropdown-content">
              {dropdownLines.map((entry, idx) => {
                if (entry.startsWith("• ") || entry.startsWith("- ")) {
                  return (
                    <div key={`dd-line-${idx}`} style={{ display: "flex", gap: 7, alignItems: "flex-start", margin: "2px 0" }}>
                      <span style={{ color: "var(--kp-blue)", opacity: 0.75 }}>•</span>
                      <span><FormattedLine text={entry.slice(2)} /></span>
                    </div>
                  );
                }
                return entry.trim() === ""
                  ? <div key={`dd-space-${idx}`} style={{ height: 6 }} />
                  : <div key={`dd-text-${idx}`}><FormattedLine text={entry} /></div>;
              })}
            </div>
          </details>
        );
        continue;
      }
      if (dropdownEndPattern.test(line.trim())) continue;
      if (isTableRow(line) && isTableSeparator(lines[i + 1])) {
        const tableLines = [line, lines[i + 1]];
        i += 2;
        while (i < lines.length && isTableRow(lines[i])) {
          tableLines.push(lines[i]);
          i += 1;
        }
        i -= 1;
        rendered.push(<MarkdownTable key={`table-${i}`} lines={tableLines} />);
        continue;
      }
      if (line.trim().startsWith("```")) {
        const codeLines = [];
        i += 1;
        while (i < lines.length && !lines[i].trim().startsWith("```")) {
          codeLines.push(lines[i]);
          i += 1;
        }
        rendered.push(
          <pre key={`code-${i}`} className="kp-md-codeblock">
            <code>{codeLines.join("\n")}</code>
          </pre>
        );
        continue;
      }
      const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const cls = level === 1 ? "kp-md-h1" : level === 2 ? "kp-md-h2" : "kp-md-h3";
        rendered.push(<div key={`h-${i}`} className={cls}><FormattedLine text={headingMatch[2]} /></div>);
        continue;
      }
      if (line.startsWith("> ")) {
        rendered.push(<div key={i} className="kp-rec-context"><FormattedLine text={line.slice(2)} /></div>);
        continue;
      }
      if (line.startsWith("• ") || line.startsWith("- ")) {
        rendered.push(
          <div key={i} style={{ display: "flex", gap: 8, alignItems: "flex-start", margin: "3px 0" }}>
            <span style={{ color: "var(--kp-blue)", opacity: 0.75 }}>•</span>
            <span><FormattedLine text={line.slice(2)} /></span>
          </div>
        );
        continue;
      }
      const orderedMatch = line.match(/^\s*(\d+)[\.\)]\s+(.+)$/);
      if (orderedMatch) {
        rendered.push(
          <div key={`ol-${i}`} style={{ display: "flex", gap: 8, alignItems: "flex-start", margin: "3px 0" }}>
            <span className="apple-tabular" style={{ fontWeight: 600, color: "var(--kp-blue)", minWidth: 18 }}>{orderedMatch[1]}.</span>
            <span><FormattedLine text={orderedMatch[2]} /></span>
          </div>
        );
        continue;
      }
      if (/Document-level issues/i.test(line)) {
        rendered.push(
          <div
            key={i}
            style={{
              margin: "16px 0 8px",
              padding: "10px 14px",
              border: "1px solid var(--border)",
              borderLeft: "3px solid var(--kp-blue)",
              borderRadius: 10,
              background: "var(--surface-subtle)",
              fontSize: 13.5,
              fontWeight: 600,
            }}
          >
            <FormattedLine text={line} />
          </div>
        );
        continue;
      }
      rendered.push(line.trim() === "" ? <div key={i} style={{ height: 6 }} /> : <div key={i}><FormattedLine text={line} /></div>);
    }

    const gapsElement = criterionGaps && (
      <CriterionGapsRenderer
        gaps={criterionGaps}
        onQuestionClick={(gap, criterion) => {
          onCriterionGapClick?.(gap, criterion);
        }}
        onOpenWeakQuestionsModal={onOpenWeakQuestionsModal}
      />
    );

    const collapseBody = Boolean(resultCard) && agentKey !== "qa";

    return (
      <>
        {resultCard}
        {collapseBody ? (
          <details className="kp-fulltext">
            <summary className="kp-fulltext-summary">
              <FileText size={13} strokeWidth={1.9} />
              <span>{agentKey === "intake" ? "Full assignment brief" : "Full scoring write-up"}</span>
            </summary>
            <div className="kp-fulltext-body">{rendered}</div>
          </details>
        ) : (
          rendered
        )}
        <ScoringDeepDivePanel data={scoringDeepDive} onQuestionClick={onCriterionGapClick} />
        {gapsElement}
        {prompts.length > 0 && (
          <div className="kp-followups">
            <div className="kp-quick-prompts-label kp-followups-label">
              Suggested Follow-Ups
            </div>
            <div className="kp-suggested-prompts">
              {prompts.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  className="kp-suggested-prompt-btn"
                  onClick={() => hasFile && onPromptClick?.(prompt)}
                  disabled={!hasFile}
                  title={!hasFile ? "Attach a file to run this follow-up" : ""}
                >
                  <span>{prompt}</span>
                  <ArrowUpRight size={12} strokeWidth={1.9} style={{ opacity: 0.65 }} />
                </button>
              ))}
            </div>
          </div>
        )}
      </>
    );
  };

  const traceSteps = message.traceSteps || THINKING_STEPS_BY_AGENT[agentKey] || [];

  return (
    <motion.div
      initial={{ opacity: 0, y: 6, filter: "blur(3px)" }}
      animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
      transition={APPLE_BLUR_TRANSITION}
      className={`kp-msg ${isUser ? "user" : "assistant"}`}
    >
      <div className="kp-msg-content">
        {!isUser && (message.elapsedMs || message.reasoning) ? (
          <ReasoningReceipt
            steps={traceSteps}
            snippets={message.traceSnippets || []}
            elapsedMs={message.elapsedMs || message.reasoningMs || 0}
            reasoning={typeof message.reasoning === "string" ? message.reasoning : ""}
            isLive={false}
          />
        ) : null}
        <div className="kp-bubble">
          {isUser ? <div className="kp-user-text">{message.content}</div> : renderContent(message.content)}
        </div>
        {!isUser && message.content ? (
          <MessageActions
            text={message.content}
            agentKey={agentKey}
            fileBaseName={fileBaseName}
            onRegenerate={isLatestAssistant ? onRegenerate : undefined}
          />
        ) : null}
      </div>
    </motion.div>
  );
}

function MessageList({
  agentKey,
  messages,
  isLoading,
  isBusy = false,
  thinkingSnippets,
  thinkingReasoning = "",
  onPromptClick,
  onRunWithUpload,
  uploadedFile,
  uploadedFiles,
  onFiles,
  onAttach,
  hasFile,
  onOpenManuscript,
  onRegenerate,
  onApproveAssignment,
  onOpenIntakeRules,
  onCriterionGapClick,
  onOpenWeakQuestionsModal,
}) {
  const bottomRef = useRef(null);
  const containerRef = useRef(null);
  const visibleMessages = messages.filter((m) => !m.hidden);
  const lastVisible = visibleMessages[visibleMessages.length - 1];
  const latestAssistantId = lastVisible?.role === "assistant" ? lastVisible.id : null;
  const fileBaseName = uploadedFiles?.[0]?.name || "";

  const regenerateFrom = (assistantId) => {
    const idx = visibleMessages.findIndex((m) => m.id === assistantId);
    const prevUser = [...visibleMessages.slice(0, idx)].reverse().find((m) => m.role === "user");
    if (prevUser) onRegenerate?.(prevUser.content);
  };

  useEffect(() => {
    if (containerRef.current) {
      containerRef.current.scrollTop = 0;
    }
  }, [agentKey]);

  useEffect(() => {
    if (isLoading) {
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [isLoading]);

  return (
    <div className="kp-messages" ref={containerRef}>
      <div className="kp-messages-inner">
        <GreetingMessage
          agentKey={agentKey}
          onPromptClick={onPromptClick}
          onRunWithUpload={onRunWithUpload}
          uploadedFile={uploadedFile}
          uploadedFiles={uploadedFiles}
          onFiles={onFiles}
          onAttach={onAttach}
          compact={visibleMessages.length > 0}
          onOpenManuscript={onOpenManuscript}
        />
        {visibleMessages.map((m, idx) => {
          const isLatestAssistant = m.id === latestAssistantId && !isBusy;
          const hasPrevUser = visibleMessages.slice(0, idx).some((x) => x.role === "user");
          return (
            <MessageBubble
              key={m.id}
              agentKey={agentKey}
              message={m}
              onPromptClick={onPromptClick}
              hasFile={hasFile}
              isLatestAssistant={isLatestAssistant}
              isBusy={isBusy}
              fileBaseName={fileBaseName}
              onRegenerate={isLatestAssistant && hasPrevUser && m.kind !== "handoff" ? () => regenerateFrom(m.id) : undefined}
              onApproveAssignment={onApproveAssignment}
              onOpenIntakeRules={onOpenIntakeRules}
              onOpenManuscript={onOpenManuscript}
              onCriterionGapClick={onCriterionGapClick}
              onOpenWeakQuestionsModal={onOpenWeakQuestionsModal}
            />
          );
        })}
        {isLoading && <TypingIndicator agentKey={agentKey} thinkingSnippets={thinkingSnippets} reasoning={thinkingReasoning} />}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}

function OmniComposer({
  agentKey,
  isLoading,
  onSend,
  onAttach,
  onPromptClick,
  uploadedFiles = [],
  hasMessages = false,
  onRemoveFile,
  hasValidatedState = true,
  promptDraft,
  onPromptDraftConsumed,
  slashCommands = [],
}) {
  const cfg = AGENT_CONFIG[agentKey];
  const [text, setText] = useState("");
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const textareaRef = useRef(null);
  const hasFile = uploadedFiles.length > 0;
  const quickEnabled = hasFile && hasValidatedState;
  const slashMatches = slashDismissed ? [] : matchSlashCommands(slashCommands, text);
  const slashOpen = slashMatches.length > 0;
  const activeSlashIndex = Math.min(slashIndex, Math.max(0, slashMatches.length - 1));

  const autoResize = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 140) + "px";
  };

  useEffect(() => {
    if (!promptDraft?.id) return;
    onPromptDraftConsumed?.();
    setText(promptDraft.text);
    requestAnimationFrame(() => {
      autoResize();
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const pos = promptDraft.text.length;
      el.setSelectionRange(pos, pos);
    });
  }, [promptDraft]);

  const resetText = () => {
    setText("");
    setSlashIndex(0);
    setSlashDismissed(false);
    if (textareaRef.current) textareaRef.current.style.height = "auto";
  };

  const runSlashCommand = (command) => {
    if (!command) return;
    resetText();
    command.run();
  };

  const handleSend = () => {
    const val = text.trim();
    if (!val || isLoading) return;
    const exact = val.startsWith("/") && slashCommands.find((c) => `/${c.name}` === val.toLowerCase());
    if (exact) {
      runSlashCommand(exact);
      return;
    }
    onSend(val);
    resetText();
  };

  const handleKey = (e) => {
    if (slashOpen) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        setSlashIndex((activeSlashIndex + delta + slashMatches.length) % slashMatches.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        runSlashCommand(slashMatches[activeSlashIndex]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setSlashDismissed(true);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  return (
    <div className="kp-omni-dock">
      {hasFile && !hasMessages && (
        <div className="kp-omni-quick-strip">
          {cfg.suggestions.map((s) => {
            const ChipIcon = s.Icon;
            return (
              <button
                key={s.text}
                type="button"
                className="kp-omni-chip"
                disabled={!quickEnabled || isLoading}
                onClick={() => quickEnabled && onPromptClick?.(s.text)}
                title={!hasValidatedState ? "Provide missing classification details first" : s.text}
              >
                <ChipIcon size={12.5} strokeWidth={1.9} />
                <span>{s.text}</span>
              </button>
            );
          })}
        </div>
      )}

      <div className="kp-omni-pill">
        {slashOpen && (
          <div className="kp-slash-menu" role="listbox" id={`kp-slash-${agentKey}`} aria-label="Commands">
            {slashMatches.map((c, i) => (
              <button
                key={c.name}
                type="button"
                role="option"
                id={`kp-slash-${agentKey}-${c.name}`}
                aria-selected={i === activeSlashIndex}
                className={`kp-slash-item${i === activeSlashIndex ? " active" : ""}`}
                onMouseEnter={() => setSlashIndex(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => runSlashCommand(c)}
              >
                <span className="kp-slash-name">/{c.name}</span>
                <span className="kp-slash-label">{c.label}</span>
              </button>
            ))}
          </div>
        )}
        {uploadedFiles.length > 0 && !hasMessages && (
          <div className="kp-omni-files-row">
            {uploadedFiles.map((file, idx) => {
              const badge = roleBadgeMeta(file, agentKey);
              return (
                <div key={`${file.name}-${idx}`} className="kp-omni-file-token">
                  <FileTypeBadge filename={file.name} size={18} />
                  <span>{file.name}</span>
                  {badge ? (
                    <span
                      style={{
                        fontSize: 9,
                        fontWeight: 700,
                        padding: "1px 5px",
                        borderRadius: 999,
                        background: badge.bg,
                        color: badge.color,
                      }}
                    >
                      {badge.label}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className="kp-omni-file-remove"
                    onClick={() => onRemoveFile?.(idx)}
                    title="Remove file"
                  >
                    <X size={11} strokeWidth={2.2} />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        <div className="kp-omni-input-row">
          <button
            type="button"
            className="kp-attach-btn"
            onClick={onAttach}
            title="Attach RFP or companion files" aria-label="Attach files"
          >
            <Paperclip size={16} strokeWidth={1.85} />
          </button>
          <textarea
            ref={textareaRef}
            className="kp-textarea"
            rows={1}
            placeholder={cfg.placeholder}
            value={text}
            aria-label={`Message ${cfg.name}`}
            aria-autocomplete="list"
            aria-expanded={slashOpen}
            aria-controls={slashOpen ? `kp-slash-${agentKey}` : undefined}
            aria-activedescendant={slashOpen ? `kp-slash-${agentKey}-${slashMatches[activeSlashIndex]?.name}` : undefined}
            onChange={(e) => {
              setText(e.target.value);
              setSlashIndex(0);
              setSlashDismissed(false);
              autoResize();
            }}
            onKeyDown={handleKey}
          />
          <div className="kp-input-actions">
            <button
              type="button"
              className="kp-send-btn"
              onClick={handleSend}
              disabled={isLoading || !text.trim()}
              title="Send message" aria-label="Send message"
            >
              <ArrowUp size={16} strokeWidth={2.3} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function AttachmentLinksBanner({ uploadedFiles, backendOnline, filePassword = "", onAttach }) {
  const [scanResult, setScanResult] = useState({ attachments: [], unresolvedLinks: [], sig: "" });
  const [dismissedSig, setDismissedSig] = useState("");
  const sig = fileListSignature(uploadedFiles || []);

  useEffect(() => {
    let cancelled = false;
    if (!uploadedFiles?.length) {
      setScanResult({ attachments: [], unresolvedLinks: [], sig: "" });
      return () => { cancelled = true; };
    }
    const runScan = async () => {
      if (backendOnline) {
        try {
          const res = await parseFilesWithBackend({ files: uploadedFiles, filePassword });
          if (!cancelled) {
            setScanResult({
              attachments: Array.isArray(res?.attachments) ? res.attachments : [],
              unresolvedLinks: Array.isArray(res?.unresolvedLinks) ? res.unresolvedLinks : [],
              sig,
            });
          }
          return;
        } catch {
          // Fall back to client-side link scan below.
        }
      }
      try {
        const local = await parseUploadedFiles(uploadedFiles);
        if (!cancelled) {
          setScanResult({
            attachments: Array.isArray(local?.attachments) ? local.attachments : [],
            unresolvedLinks: Array.isArray(local?.unresolvedLinks) ? local.unresolvedLinks : [],
            sig,
          });
        }
      } catch {
        if (!cancelled) setScanResult({ attachments: [], unresolvedLinks: [], sig });
      }
    };

    runScan();
    return () => { cancelled = true; };
  }, [uploadedFiles, sig, backendOnline, filePassword]);

  if (!uploadedFiles?.length || dismissedSig === sig || scanResult.sig !== sig) return null;
  const { attachments, unresolvedLinks } = scanResult;
  if (!attachments.length && !unresolvedLinks.length) return null;

  const hasUnresolved = unresolvedLinks.length > 0;

  return (
    <div style={{ padding: "8px 20px 0", flexShrink: 0 }}>
      <div className={`kp-attachment-banner${hasUnresolved ? "" : " resolved"}`}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, fontWeight: 600, color: hasUnresolved ? "var(--kp-warn)" : "var(--kp-good)" }}>
            {hasUnresolved ? <Link2 size={14} strokeWidth={2} /> : <CheckCircle2 size={14} strokeWidth={2} />}
            <span>
              {hasUnresolved
                ? `${unresolvedLinks.length} linked ${unresolvedLinks.length === 1 ? "document" : "documents"} referenced inside packet`
                : `${attachments.length} embedded / companion ${attachments.length === 1 ? "attachment" : "attachments"} unpacked`}
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {hasUnresolved && (
              <button
                type="button"
                onClick={onAttach}
                className="wb-action-pill"
                style={{ padding: "4px 10px", fontSize: 11.5 }}
              >
                <Plus size={12} />
                <span>Attach referenced file</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setDismissedSig(sig)}
              title="Dismiss notice"
              className="apple-icon-close"
              style={{ width: 22, height: 22 }}
            >
              <X size={12} />
            </button>
          </div>
        </div>

        {attachments.length > 0 && (
          <div style={{ fontSize: 11, color: "var(--kp-good)", display: "flex", flexWrap: "wrap", gap: 6 }}>
            {attachments.slice(0, 6).map((att, idx) => (
              <span
                key={`${att.name}-${idx}`}
                style={{
                  background: "rgba(16, 185, 129, 0.10)",
                  border: "1px solid rgba(16, 185, 129, 0.22)",
                  borderRadius: 999,
                  padding: "2px 8px",
                  fontWeight: 500,
                }}
              >
                {att.name} ({att.source})
              </span>
            ))}
          </div>
        )}

        {unresolvedLinks.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5, color: "var(--kp-warn)" }}>
            {unresolvedLinks.slice(0, 4).map((lnk, idx) => (
              <div key={`${lnk.url}-${idx}`} style={{ display: "flex", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}>
                <span
                  style={{
                    fontSize: 9.5,
                    fontWeight: 700,
                    textTransform: "uppercase",
                    padding: "1px 6px",
                    borderRadius: 999,
                    background: lnk.isSharePoint ? "var(--kp-blue-soft)" : "var(--kp-warn-soft)",
                    color: lnk.isSharePoint ? "var(--kp-blue)" : "var(--kp-warn)",
                  }}
                >
                  {lnk.isSharePoint ? "SharePoint" : "Linked doc"}
                </span>
                <strong>{lnk.displayName}</strong>
                {lnk.parentFile ? <span style={{ color: "var(--text-muted)", fontSize: 11 }}>in {lnk.parentFile}</span> : null}
                {lnk.context ? <span style={{ color: "var(--text-muted)", fontSize: 11 }}>— {compactText(lnk.context, 70)}</span> : null}
                {lnk.reason ? <span style={{ color: "var(--text-muted)", fontSize: 11, fontWeight: 400 }}>· {compactText(lnk.reason, 80)}</span> : null}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function ChatMain({
  agentKey,
  currentSession,
  isLoading,
  isStreaming,
  thinkingSnippets,
  thinkingReasoning = "",
  onSendMessage,
  onFiles,
  onAttach,
  onPromptClick,
  onRunWithUpload,
  uploadedFile,
  uploadedFiles,
  onRemoveFile,
  promptDraft,
  onPromptDraftConsumed,
  manuscriptOpen,
  onToggleManuscript,
  slashCommands,
  onRegenerate,
  onApproveAssignment,
  scoreModelProvider,
  onScoreModelChange,
  intakeRuleConfig,
  onOpenIntakeRules,
  backendHealth,
  filePassword = "",
  onCriterionGapClick,
  onOpenWeakQuestionsModal,
}) {
  const messages = currentSession?.messages ?? [];
  const hasFile = Boolean(uploadedFile);
  const hasValidatedState = agentKey !== "intake" || !hasOpenClassificationPrompt(messages);
  const showManuscript = agentKey === "qa" && manuscriptOpen;
  const cfg = AGENT_CONFIG[agentKey];

  return (
    <main
      className={`kp-chat agent-${agentKey}`}
      style={{
        "--agent-accent": cfg.color,
        "--agent-dark": cfg.accentDark,
        "--agent-soft": cfg.accentSoft,
        "--agent-border": cfg.accentBorder,
        "--agent-gradient": cfg.gradient,
      }}
    >
      <ChatHeader
        agentKey={agentKey}
        manuscriptOpen={showManuscript}
        onToggleManuscript={onToggleManuscript}
        hasFiles={uploadedFiles.length > 0}
        scoreModelProvider={scoreModelProvider}
        onScoreModelChange={onScoreModelChange}
        intakeRuleConfig={intakeRuleConfig}
        onOpenIntakeRules={onOpenIntakeRules}
      />

      <AttachmentLinksBanner
        uploadedFiles={uploadedFiles}
        backendOnline={Boolean(backendHealth?.online)}
        filePassword={filePassword}
        onAttach={onAttach}
      />

      <div className="kp-studio-stage">
        {showManuscript ? (
          <div className="kp-workbench-pane">
            <QaManuscriptWorkbench
              uploadedFiles={uploadedFiles}
              sessionKey={currentSession?.id || "qa"}
              filePassword={filePassword}
              onAttach={onAttach}
            />
          </div>
        ) : (
          <div className="kp-conversation-pane">
            <MessageList
              agentKey={agentKey}
              messages={messages}
              isLoading={isLoading && !isStreaming}
              isBusy={isLoading || isStreaming}
              thinkingSnippets={thinkingSnippets}
              thinkingReasoning={thinkingReasoning}
              onPromptClick={onPromptClick}
              onRunWithUpload={onRunWithUpload}
              uploadedFile={uploadedFile}
              uploadedFiles={uploadedFiles}
              onFiles={onFiles}
              onAttach={onAttach}
              hasFile={hasFile}
              onOpenManuscript={() => onToggleManuscript?.(true)}
              onRegenerate={onRegenerate}
              onApproveAssignment={onApproveAssignment}
              onOpenIntakeRules={onOpenIntakeRules}
              onCriterionGapClick={onCriterionGapClick}
              onOpenWeakQuestionsModal={onOpenWeakQuestionsModal}
            />
            <OmniComposer
              agentKey={agentKey}
              isLoading={isLoading || isStreaming}
              onSend={onSendMessage}
              onAttach={onAttach}
              onPromptClick={onPromptClick}
              uploadedFiles={uploadedFiles}
              hasMessages={messages.filter((m) => !m.hidden).length > 0}
              onRemoveFile={onRemoveFile}
              hasValidatedState={hasValidatedState}
              promptDraft={promptDraft}
              onPromptDraftConsumed={onPromptDraftConsumed}
              slashCommands={slashCommands}
            />
          </div>
        )}
      </div>
    </main>
  );
}

// ─────────────────────────────────────────────
// ROOT
// ─────────────────────────────────────────────
export default function AgentDesk() {
  const [sessions, setSessions] = useState({ intake: [], qa: [], score: [] });
  const router = useRouter();
  const pathname = usePathname();
  const [currentAgent, setCurrentAgent] = useState(() => agentKeyFromPath(pathname) || "intake");
  const [showHome, setShowHomeState] = useState(() => agentKeyFromPath(pathname) === null);
  const showHomeRef = useRef(showHome);
  const setShowHome = useCallback((value) => {
    showHomeRef.current = value;
    setShowHomeState(value);
  }, []);
  const navigateTo = useCallback((route) => {
    if (typeof window !== "undefined" && window.location.pathname !== route) router.push(route);
  }, [router]);
  const [currentSessionId, setCurrentSessionId] = useState(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [qaManuscriptOpen, setQaManuscriptOpen] = useState(false);
  const [windowDragActive, setWindowDragActive] = useState(false);
  const runsRef = useRef({});
  const [runs, setRuns] = useState({});
  const currentRunKey = `${currentAgent}:${currentSessionId}`;
  const activeRun = runs[currentRunKey];
  const isLoading = activeRun?.phase === "loading";
  const isStreamingReply = activeRun?.phase === "streaming";
  const thinkingSnippets = activeRun?.snippets || [];
  const thinkingReasoning = activeRun?.reasoning || "";
  const updateRun = useCallback((key, patch) => {
    const next = { ...runsRef.current };
    if (patch === null) delete next[key];
    else next[key] = { ...next[key], ...patch };
    runsRef.current = next;
    setRuns(next);
  }, []);
  const addRunSnippet = useCallback((key, snippet) => {
    const prev = runsRef.current[key]?.snippets || [];
    if (!prev.some((s) => s.toLowerCase() === snippet.toLowerCase())) {
      updateRun(key, { snippets: [...prev.slice(-5), snippet] });
    }
  }, [updateRun]);
  const [promptDraft, setPromptDraft] = useState(null);
  const clearPromptDraft = useCallback(() => setPromptDraft(null), []);
  const [scoreModelProvider, setScoreModelProvider] = useState(() => readStoredScoreProvider());
  const [intakeRuleConfig, setIntakeRuleConfig] = useState(() => readStoredIntakeRuleConfig());
  const [intakeRuleDraft, setIntakeRuleDraft] = useState(() => readStoredIntakeRuleConfig());
  const [intakeRuleModalOpen, setIntakeRuleModalOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [backendHealth, setBackendHealth] = useState(null);
  const [liveData, setLiveData] = useState(() => getLiveDataSnapshot());
  const qaUploadRef = useRef(null);
  const [uploadPreQaSaving, setUploadPreQaSaving] = useState(false);
  const [uploadPreQaDialog, setUploadPreQaDialog] = useState(null);
  const [uploadPreQaSelectedRef, setUploadPreQaSelectedRef] = useState(null);
  const [uploadPreQaDeletingRef, setUploadPreQaDeletingRef] = useState(null);
  const [rubricPrompt, setRubricPrompt] = useState({ open: false, sessionId: null });
  const [gapModalOpen, setGapModalOpen] = useState(false);
  const [selectedGap, setSelectedGap] = useState(null);
  const [selectedCriterion, setSelectedCriterion] = useState(null);
  const [weakQuestionsModalOpen, setWeakQuestionsModalOpen] = useState(false);
  const [selectedCriterionForQuestions, setSelectedCriterionForQuestions] = useState(null);
  const [selectedCriterionQuestions, setSelectedCriterionQuestions] = useState([]);
  useEscapeKey(gapModalOpen || weakQuestionsModalOpen, () => {
    if (gapModalOpen) {
      setGapModalOpen(false);
      setSelectedGap(null);
      setSelectedCriterion(null);
    } else {
      setWeakQuestionsModalOpen(false);
      setSelectedCriterionForQuestions(null);
      setSelectedCriterionQuestions([]);
    }
  });
  const filePasswordPrompt = activeRun?.passwordPrompt;
  const [filePasswordDraft, setFilePasswordDraft] = useState("");
  const rubricSkippedSessions = useRef(new Set());
  const rubricUploadSessionRef = useRef(null);
  useEffect(() => { setFilePasswordDraft(""); }, [currentRunKey]);
  const passwordPromptBypassRef = useRef(new Set());
  // In-memory only (keyed by `${agentKey}:${sessionId}`); never persisted to storage or logged.
  const verifiedPasswordsRef = useRef(new Map());
  const pendingIntakeRuleChangeRef = useRef(null);
  const pendingUploadPromptRef = useRef(null);
  const windowDragDepthRef = useRef(0);
  const fileInputRef = useRef(null);
  const rubricFileInputRef = useRef(null);
  const sessionsRef = useRef(sessions);
  const currentAgentRef = useRef(currentAgent);
  const currentSessionIdRef = useRef(currentSessionId);

  useEffect(() => { sessionsRef.current = sessions; }, [sessions]);
  useEffect(() => { currentAgentRef.current = currentAgent; }, [currentAgent]);
  useEffect(() => { currentSessionIdRef.current = currentSessionId; }, [currentSessionId]);

  useEffect(() => {
    const onKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        setSidebarOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(SCORE_PROVIDER_STORAGE_KEY, normalizeScoreProvider(scoreModelProvider));
    } catch {
      // Ignore storage write issues.
    }
  }, [scoreModelProvider]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(INTAKE_RULE_CONFIG_STORAGE_KEY, serializeIntakeRuleConfig(intakeRuleConfig));
    } catch {
      // Ignore storage write issues.
    }
  }, [intakeRuleConfig]);

  const updateSessionsState = useCallback((updater) => {
    const next = typeof updater === "function" ? updater(sessionsRef.current) : updater;
    sessionsRef.current = next;
    setSessions(next);
    return next;
  }, []);

  const setActiveSessionId = useCallback((sessionId) => {
    if (qaUploadRef.current && (qaUploadRef.current.sessionId !== sessionId || qaUploadRef.current.agentKey !== currentAgentRef.current)) {
      qaUploadRef.current = null;
      setUploadPreQaDialog(null);
    }
    currentSessionIdRef.current = sessionId;
    setCurrentSessionId(sessionId);
  }, []);

  const addAssistantMessage = useCallback((agentKey, sessionId, initialContent = "", meta = {}) => {
    const msgId = `m_${Date.now()}_a_${Math.random().toString(36).slice(2, 8)}`;
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].map((s) =>
        s.id === sessionId
          ? {
              ...s,
              messages: [
                ...s.messages,
                {
                  id: msgId,
                  role: "assistant",
                  content: String(initialContent || ""),
                  time: timeLabel(),
                  ...meta,
                },
              ],
            }
          : s
      ),
    }));
    return msgId;
  }, [updateSessionsState]);

  const setAssistantMessageContent = useCallback((agentKey, sessionId, messageId, content, extraMeta = null) => {
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].map((s) => {
        if (s.id !== sessionId) return s;
        return {
          ...s,
          messages: s.messages.map((m) =>
            m.id === messageId
              ? { ...m, content: String(content || ""), ...(extraMeta || {}) }
              : m
          ),
        };
      }),
    }));
  }, [updateSessionsState]);

  const removeMessageById = useCallback((agentKey, sessionId, messageId) => {
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].map((s) => {
        if (s.id !== sessionId) return s;
        return { ...s, messages: s.messages.filter((m) => m.id !== messageId) };
      }),
    }));
  }, [updateSessionsState]);

  const appendAssistantReplyStreaming = useCallback(async ({ agentKey, sessionId, content, meta = {} }) => {
    const fullText = String(content || "");
    const msgId = addAssistantMessage(agentKey, sessionId, "", meta);

    if (!fullText) return msgId;

    let cursor = 0;
    const chunkSize = Math.max(12, Math.ceil(fullText.length / 72));

    await new Promise((resolve) => {
      const step = () => {
        cursor = Math.min(fullText.length, cursor + chunkSize);
        const partial = fullText.slice(0, cursor);
        setAssistantMessageContent(agentKey, sessionId, msgId, partial);
        if (cursor >= fullText.length) {
          resolve();
        } else {
          requestAnimationFrame(step);
        }
      };
      requestAnimationFrame(step);
    });
    return msgId;
  }, [addAssistantMessage, setAssistantMessageContent]);

  const currentSession = currentSessionId
    ? sessions[currentAgent].find((s) => s.id === currentSessionId) ?? null
    : null;
  const uploadedFiles = currentSession?.files ?? [];

  useEffect(() => {
    if (currentAgent !== "score") return;
    const sessionProvider = normalizeScoreProvider(currentSession?.scoreModelProvider || scoreModelProvider);
    if (sessionProvider !== scoreModelProvider) setScoreModelProvider(sessionProvider);
  }, [currentAgent, currentSession?.id, currentSession?.scoreModelProvider, scoreModelProvider]);

  const handleToggleManuscript = useCallback((next) => {
    setQaManuscriptOpen((prev) => (typeof next === "boolean" ? next : !prev));
  }, []);

  useEffect(() => {
    if (currentAgent !== "qa" || uploadedFiles.length === 0) setQaManuscriptOpen(false);
  }, [currentAgent, uploadedFiles.length]);

  /** Selecting an isolated agent — opens its most recent session or empty greeting */
  const selectAgentState = useCallback((agentKey) => {
    pendingUploadPromptRef.current = null;
    currentAgentRef.current = agentKey;
    setCurrentAgent(agentKey);
    const existing = sessionsRef.current[agentKey] ?? [];
    if (agentKey === "score") {
      const recentSession = existing.length > 0 ? existing[existing.length - 1] : null;
      setScoreModelProvider(normalizeScoreProvider(recentSession?.scoreModelProvider || readStoredScoreProvider()));
    }
    setActiveSessionId(existing.length > 0 ? existing[existing.length - 1].id : null);
  }, [setActiveSessionId]);

  const handleSelectAgent = useCallback((agentKey) => {
    selectAgentState(agentKey);
    navigateTo(routeForAgent(agentKey));
  }, [navigateTo, selectAgentState]);

  const handleSelectSession = useCallback((sessionId) => {
    pendingUploadPromptRef.current = null;
    if (currentAgentRef.current === "score") {
      const selected = (sessionsRef.current.score ?? []).find((s) => s.id === sessionId);
      setScoreModelProvider(normalizeScoreProvider(selected?.scoreModelProvider || readStoredScoreProvider()));
    }
    setActiveSessionId(sessionId);
  }, [setActiveSessionId]);

  const handleDeleteSession = useCallback((sessionId) => {
    const agentKey = currentAgentRef.current;
    verifiedPasswordsRef.current.delete(`${agentKey}:${sessionId}`);
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].filter((s) => s.id !== sessionId),
    }));
    if (currentSessionIdRef.current === sessionId) setActiveSessionId(null);
  }, [setActiveSessionId, updateSessionsState]);

  const handleRenameSession = useCallback((sessionId, nextTitle) => {
    const agentKey = currentAgentRef.current;
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].map((session) =>
        session.id === sessionId
          ? {
              ...session,
              title: String(nextTitle || "").trim().slice(0, 80) || "New conversation",
              userRenamed: true,
              autoTitled: false,
            }
          : session
      ),
    }));
  }, [updateSessionsState]);

  const autoRenameSessionLikeChatGpt = useCallback(({ agentKey, sessionId, userText, replyText, files = [] }) => {
    const currentList = sessionsRef.current[agentKey] || [];
    const sess = currentList.find((s) => s.id === sessionId);
    if (!sess || sess.userRenamed || sess.autoTitled) return;

    const heuristicTitle = deriveHeuristicSmartTitle({ agentKey, userText, replyText, files });
    if (heuristicTitle) {
      updateSessionsState((prev) => {
        const list = prev[agentKey] || [];
        return {
          ...prev,
          [agentKey]: list.map((s) => {
            if (s.id !== sessionId || s.userRenamed) return s;
            return {
              ...s,
              title: uniqueSessionTitle(heuristicTitle, list, sessionId),
              autoTitled: true,
            };
          }),
        };
      });
    }

    generateSmartSessionTitle({
      agentKey,
      userMessage: userText,
      assistantReply: replyText,
      fileNames: (files || []).map((f) => f.name).filter(Boolean),
    }).then((llmTitle) => {
      if (!llmTitle) return;
      updateSessionsState((prev) => {
        const list = prev[agentKey] || [];
        return {
          ...prev,
          [agentKey]: list.map((s) => {
            if (s.id !== sessionId || s.userRenamed) return s;
            return {
              ...s,
              title: uniqueSessionTitle(llmTitle, list, sessionId),
              autoTitled: true,
            };
          }),
        };
      });
    });
  }, [updateSessionsState]);

  const handleTogglePinSession = useCallback((sessionId) => {
    const agentKey = currentAgentRef.current;
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].map((session) =>
        session.id === sessionId ? { ...session, pinned: !session.pinned } : session
      ),
    }));
  }, [updateSessionsState]);

  const handleMoveSession = useCallback((sessionId, direction, scopeIds = []) => {
    const agentKey = currentAgentRef.current;
    if (!Array.isArray(scopeIds) || scopeIds.length < 2) return;
    const visibleIndex = scopeIds.indexOf(sessionId);
    if (visibleIndex < 0) return;
    const targetVisibleIndex = direction === "up" ? visibleIndex - 1 : visibleIndex + 1;
    if (targetVisibleIndex < 0 || targetVisibleIndex >= scopeIds.length) return;
    const targetId = scopeIds[targetVisibleIndex];
    updateSessionsState((prev) => {
      const nextList = [...(prev[agentKey] || [])];
      const sourceIndex = nextList.findIndex((session) => session.id === sessionId);
      const targetIndex = nextList.findIndex((session) => session.id === targetId);
      if (sourceIndex < 0 || targetIndex < 0) return prev;
      const [sourceSession] = nextList.splice(sourceIndex, 1);
      nextList.splice(targetIndex, 0, sourceSession);
      return { ...prev, [agentKey]: nextList };
    });
  }, [updateSessionsState]);

  const handleNewSession = useCallback(() => {
    const agentKey = currentAgentRef.current;
    pendingUploadPromptRef.current = null;
    const id = makeSessionId();
    const provider = normalizeScoreProvider(scoreModelProvider);
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: [...prev[agentKey], {
        id,
        title: null,
        createdAt: Date.now(),
        messages: [],
        files: [],
        ...(agentKey === "score" ? { scoreModelProvider: provider } : {}),
      }],
    }));
    setActiveSessionId(id);
  }, [scoreModelProvider, setActiveSessionId, updateSessionsState]);

  const refreshBackendHealth = useCallback(async () => {
    const status = await checkBackendHealth();
    setBackendHealth(status);
    if (status?.online) refreshLiveReferenceData().catch(() => {});
    return status;
  }, []);

  useEffect(() => subscribeLiveData(setLiveData), []);

  useEffect(() => {
    let cancelled = false;
    checkBackendHealth().then((status) => {
      if (!cancelled) {
        setBackendHealth(status);
        if (status?.online) refreshLiveReferenceData().catch(() => {});
      }
    });
    const interval = setInterval(() => {
      checkBackendHealth().then((status) => {
        if (cancelled) return;
        setBackendHealth(status);
        if (status?.online) pollLiveReferenceData().catch(() => {});
      });
    }, 30000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, []);

  const handleAvatarClick = useCallback(() => {
    setSettingsModalOpen(true);
  }, []);

  const handleSaveBackendUrl = useCallback(async (nextUrl) => {
    setStoredIngestionApiUrl(nextUrl);
    await refreshBackendHealth();
    setSettingsModalOpen(false);
  }, [refreshBackendHealth]);

  const commitFiles = useCallback((fileList, options = {}) => {
    const incoming = Array.from(fileList || []);
    if (!incoming.length) return null;
    const agentKey = options.agentKey || currentAgentRef.current;
    const explicitRole = options.fileRole || "";
    let sessionId = options.sessionId || currentSessionIdRef.current;
    if (!sessionId) {
      sessionId = makeSessionId();
      setActiveSessionId(sessionId);
    }
    const targetSessionId = sessionId;
    if (currentSessionIdRef.current !== targetSessionId) {
      setActiveSessionId(targetSessionId);
    }

    let hadMessages = false;
    let addedNames = [];

    updateSessionsState((prev) => {
      const existingSessions = prev[agentKey] ?? [];
      const existingSession = existingSessions.find((s) => s.id === targetSessionId);
      if (!existingSession) {
        const running = [];
        const taggedIncoming = incoming.map((file) => {
          const tagged = tagFileRole(file, agentKey, explicitRole, running);
          running.push(tagged);
          return tagged;
        });
        const title = titleFromFiles(taggedIncoming, { preferNonRubric: agentKey === "score" });
        const uniqueTitle = uniqueSessionTitle(title, existingSessions, targetSessionId);
        return {
          ...prev,
          [agentKey]: [...existingSessions, {
            id: targetSessionId,
            title: uniqueTitle,
            createdAt: Date.now(),
            messages: [],
            files: taggedIncoming,
            ...(agentKey === "score" ? {
              scoreModelProvider: normalizeScoreProvider(scoreModelProvider),
            } : {}),
          }],
        };
      }

      hadMessages = (existingSession.messages || []).some((m) => !m.hidden);
      return {
        ...prev,
        [agentKey]: existingSessions.map((s) => {
          if (s.id !== targetSessionId) return s;
          const currentFiles = s.files ?? [];
          const existing = new Set(currentFiles.map(fileKey));
          const freshFiles = incoming.filter((f) => !existing.has(fileKey(f)));
          const running = [...currentFiles];
          const taggedFresh = freshFiles.map((file) => {
            const tagged = tagFileRole(file, agentKey, explicitRole, running);
            running.push(tagged);
            return tagged;
          });
          addedNames = taggedFresh.map((f) => `${f.name} (${roleBadgeMeta(f, agentKey)?.label || "File"})`);
          const selectedKeys = explicitRole ? new Set(incoming.map(fileKey)) : null;
          const nextFiles = [...currentFiles.map((file) => selectedKeys?.has(fileKey(file))
            ? tagFileRole(file, agentKey, explicitRole) : file), ...taggedFresh];
          const nextTitle =
            s.userRenamed || s.autoTitled
              ? s.title
              : s.title || uniqueSessionTitle(titleFromFiles(nextFiles, { preferNonRubric: agentKey === "score" }), existingSessions, targetSessionId);
          return {
            ...s,
            files: nextFiles,
            title: nextTitle,
            ...(agentKey === "score" ? {
              scoreModelProvider: normalizeScoreProvider(s.scoreModelProvider || scoreModelProvider),
            } : {}),
          };
        }),
      };
    });

    if (hadMessages && addedNames.length > 0) {
      updateSessionsState((prev) => ({
        ...prev,
        [agentKey]: (prev[agentKey] || []).map((s) => {
          if (s.id !== targetSessionId) return s;
          const hasRubricNow = agentKey === "score" && (s.files || []).some((f) => f.__cmatRole === "rubric" || looksLikeRubric(f));
          const cleanHint =
            agentKey === "score"
              ? hasRubricNow
                ? "\n\n**Suggested next prompts**\n- Score this proposal\n- Find critical gaps"
                : "\n\n**Suggested next prompts**\n- Score this proposal\n- What follow-up questions can I ask?"
              : agentKey === "qa"
                ? "\n\n**Suggested next prompts**\n- Run full QA review\n- Flag compliance & legal issues"
                : "\n\n**Suggested next prompts**\n- Recommend a Proposal Consultant for this RFP\n- Score complexity (1-5)";
          const noticeMsg = {
            id: `m_${Date.now()}_attach`,
            role: "assistant",
            content: `**Packet updated in this session** — attached ${addedNames.map((n) => `\`${n}\``).join(", ")}.\n\nAll upcoming questions and actions in this thread now include the updated packet automatically.${
              agentKey === "score" ? " *(Tip: click any file's role badge in the left Session Packet list if you want to switch it between Response, Companion, or Rubric.)*" : ""
            }${cleanHint}`,
            time: timeLabel(),
          };
          return { ...s, messages: [...s.messages, noticeMsg] };
        }),
      }));
    }

    return targetSessionId;
  }, [scoreModelProvider, setActiveSessionId, updateSessionsState]);

  const handleToggleFileRole = useCallback((index) => {
    const agentKey = currentAgentRef.current;
    const sessionId = currentSessionIdRef.current;
    if (!sessionId || agentKey !== "score") return;
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].map((s) => {
        if (s.id !== sessionId) return s;
        const nextFiles = (s.files ?? []).map((f, i) => {
          if (i !== index) return f;
          const cur = f.__cmatRole || (looksLikeRubric(f) ? "rubric" : "response");
          const nextRole = cur === "rubric" ? "companion" : cur === "companion" ? "response" : "rubric";
          try {
            f.__cmatRole = nextRole;
          } catch {
            // ignore
          }
          return f;
        });
        return { ...s, files: [...nextFiles] };
      }),
    }));
  }, [updateSessionsState]);

  const handleFiles = useCallback((fileList, options = {}) => {
    const incoming = Array.from(fileList || []);
    if (!incoming.length) return;
    const agentKey = options.agentKey || currentAgentRef.current;

    if (agentKey === "qa" && !options.suppressPreQaDialog) {
      const sessionId = options.sessionId || currentSessionIdRef.current || makeSessionId();
      const target = { agentKey, sessionId };
      qaUploadRef.current = target;
      setUploadPreQaSaving(false);
      loadQaSessions()
        .then((allSessions) => {
          if (qaUploadRef.current !== target) return;
          const fileName = incoming[0]?.name || "";
          const normalize = (value) => String(value || "").toLowerCase().replace(/[_\-\s\.]+/g, " ").replace(/\.(docx?|xlsx?|pdf|txt)$/i, "").trim();
          const fileNameNorm = normalize(fileName);
          const candidates = Object.keys(allSessions || {})
            .filter((key) => Object.keys(allSessions[key] || {}).some((item) => !item.startsWith("__")))
            .map((key) => {
              const keyNorm = normalize(key.replace(/\s*\[[0-9a-f-]+\]$/i, ""));
              const fileWords = fileNameNorm.split(" ").filter(Boolean);
              const keyWords = keyNorm.split(" ").filter(Boolean);
              const shared = fileWords.filter((word) => keyWords.includes(word)).length;
              return { filename: key, score: shared / Math.max(fileWords.length, keyWords.length, 1) };
            })
            .filter((candidate) => candidate.score > 0.2)
            .sort((a, b) => b.score - a.score);
          setUploadPreQaDialog({ target, files: incoming, allSessions, candidates });
          setUploadPreQaSelectedRef(null);
        })
        .catch(() => {
          if (qaUploadRef.current !== target) return;
          setUploadPreQaDialog({ target, files: incoming, allSessions: {}, candidates: [] });
          setUploadPreQaSelectedRef(null);
        });
      return;
    }

    const targetSessionId = commitFiles(incoming, options);

    // ── Score agent: prompt for rubric if none uploaded ───────────────────────
    // Opened in the same render as the new files so a pending "Score this proposal" waits for the rubric choice.
    if (agentKey === "score" && !options.suppressRubricPrompt && !rubricSkippedSessions.current.has(targetSessionId)) {
      const targetFiles = (sessionsRef.current.score ?? []).find((s) => s.id === targetSessionId)?.files ?? [];
      if (!targetFiles.some(isRubric)) {
        setRubricPrompt({ open: true, sessionId: targetSessionId });
      }
    }
  }, [commitFiles]);

  const handleRemoveFile = useCallback((index) => {
    const agentKey = currentAgentRef.current;
    const sessionId = currentSessionIdRef.current;
    if (!sessionId) return;
    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].map((s) => {
        if (s.id !== sessionId) return s;
        const nextFiles = (s.files ?? []).filter((_, i) => i !== index);
        return { ...s, files: nextFiles, title: nextFiles.length && !s.userRenamed && !s.autoTitled ? titleFromFiles(nextFiles, { preferNonRubric: agentKey === "score" }) : s.title };
      }),
    }));
  }, [updateSessionsState]);

  const handleAttach = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const finishQaUpload = useCallback((dialog) => {
    if (!dialog || qaUploadRef.current !== dialog.target) return;
    qaUploadRef.current = null;
    setUploadPreQaDialog(null);
    setUploadPreQaSelectedRef(null);
    commitFiles(dialog.files, dialog.target);
  }, [commitFiles]);

  const saveUploadBaseline = async (refKey = null) => {
    const dialog = uploadPreQaDialog;
    if (!dialog || qaUploadRef.current !== dialog.target || uploadPreQaSaving) return;
    setUploadPreQaSaving(true);
    try {
      const existing = sessionsRef.current.qa.find((s) => s.id === dialog.target.sessionId)?.files || [];
      const keys = new Set(existing.map(fileKey));
      const packet = [...existing, ...dialog.files.filter((f) => !keys.has(fileKey(f)))];
      const filePassword = verifiedPasswordsRef.current.get(`${dialog.target.agentKey}:${dialog.target.sessionId}`) || "";
      const { rawText } = await parseFilesWithBackend({ files: packet, filePassword });
      if (qaUploadRef.current !== dialog.target) return;
      const hash = computeQaContentHash(rawText);
      const { key, entry } = resolveQaRecord(packet[0].name, hash, dialog.allSessions);
      if (refKey === key) throw new Error("This is the current packet. Select another baseline or skip the comparison");
      const baselineRows = !refKey ? Object.fromEntries(normalizeQaItems(extractQaItems(rawText)).map((item) => [item.id, {
        questionNumber: item.displayNumber, question: item.question, responses: item.responses,
        ...entry?.[item.id],
      }])) : {};
      await saveQaSession({ filename: key, sessionData: {
        ...baselineRows, __contentHash: hash, __preQaTag: !refKey,
        __preQaRef: refKey, __preQaRefData: refKey ? dialog.allSessions[refKey] : null,
      } });
      finishQaUpload(dialog);
    } catch (err) {
      if (qaUploadRef.current === dialog.target) {
        if (isParserPasswordError(err)) {
          appNotify({
            title: "Password-protected file",
            message: "This file is password-protected and can't be saved as a Pre-QA baseline yet. Select Skip to attach it and unlock it in the chat first.",
            tone: "error",
          });
        } else {
          appNotify({ title: "Baseline not saved", message: `${err.message}. Try the baseline action again.`, tone: "error" });
        }
      }
    } finally {
      if (qaUploadRef.current === dialog.target) setUploadPreQaSaving(false);
    }
  };

  const handleUploadDialogDeleteRef = useCallback(async (filename) => {
    if (!uploadPreQaDialog || !filename) return;
    const confirmed = await appConfirm({
      title: "Delete saved Pre-QA reference?",
      message: `"${filename}" will be removed from QA session history. This cannot be undone.`,
      confirmLabel: "Delete",
      tone: "danger",
    });
    if (!confirmed || qaUploadRef.current !== uploadPreQaDialog.target) return;
    setUploadPreQaDeletingRef(filename);
    try {
      await deleteQaSession(filename);
      if (qaUploadRef.current !== uploadPreQaDialog.target) return;
      setUploadPreQaDialog((prev) => {
        if (!prev) return prev;
        const nextAllSessions = { ...(prev.allSessions || {}) };
        delete nextAllSessions[filename];
        const nextCandidates = (prev.candidates || []).filter((candidate) => candidate.filename !== filename);
        return {
          ...prev,
          allSessions: nextAllSessions,
          candidates: nextCandidates,
        };
      });
      setUploadPreQaSelectedRef((prev) => (prev === filename ? null : prev));
    } catch (err) {
      appNotify({
        title: "Could not delete Pre-QA reference",
        message: err?.message || "The parser server did not respond. Try again in a moment.",
        tone: "error",
      });
    } finally {
      setUploadPreQaDeletingRef(null);
    }
  }, [uploadPreQaDialog]);

  const handleSendMessage = useCallback(async (text) => {
    let agentKey = currentAgentRef.current;
    let sessionId = currentSessionIdRef.current;

    // Auto-create session on first message
    if (!sessionId) {
      const id = makeSessionId();
      updateSessionsState((prev) => ({
        ...prev,
        [agentKey]: [...prev[agentKey], {
          id,
          title: null,
          createdAt: Date.now(),
          messages: [],
          files: [],
          ...(agentKey === "score" ? {
            scoreModelProvider: normalizeScoreProvider(scoreModelProvider),
          } : {}),
        }],
      }));
      sessionId = id;
      setActiveSessionId(id);
    }

    const runKey = `${agentKey}:${sessionId}`;
    if (runsRef.current[runKey]) return;
    const sessionBeforeSend = sessionsRef.current[agentKey].find((s) => s.id === sessionId);
    const filePayload = [...(sessionBeforeSend?.files ?? [])];
    const userMsg = { id: `m_${Date.now()}`, role: "user", content: text, time: timeLabel() };
    const history = sessionBeforeSend ? [...sessionBeforeSend.messages, userMsg] : [userMsg];

    updateSessionsState((prev) => ({
      ...prev,
      [agentKey]: prev[agentKey].map((s) => {
        if (s.id !== sessionId) return s;
        const updated = { ...s, messages: [...s.messages, userMsg] };
        if (!s.title && s.messages.filter((m) => m.role === "user").length === 0) {
          updated.title = text.slice(0, 38) + (text.length > 38 ? "…" : "");
        }
        return updated;
      }),
    }));

    if (agentKey === "intake") {
      const normalizedText = String(text || "").trim().toLowerCase();
      const pendingRuleChange = pendingIntakeRuleChangeRef.current;
      const isConfirmRules = /^(\/rules\s+confirm|confirm\s+rules|confirm|apply\s+rules|apply)$/i.test(normalizedText);
      const isCancelRules = /^(\/rules\s+cancel|cancel\s+rules|cancel\s+rule\s+changes|discard\s+rules|cancel)$/i.test(normalizedText);

      if (pendingRuleChange?.sessionId === sessionId && isConfirmRules) {
        const nextConfig = normalizeIntakeRuleConfig(pendingRuleChange.nextConfig || intakeRuleConfig);
        setIntakeRuleConfig(nextConfig);
        setIntakeRuleDraft(nextConfig);
        pendingIntakeRuleChangeRef.current = null;
        const assistantMsg = {
          id: `m_${Date.now()}_rule_confirmed`,
          role: "assistant",
          content: [
            "Applied intake rule updates:",
            ...(pendingRuleChange.changeLines?.length ? pendingRuleChange.changeLines : ["- Updated rule configuration."]),
            "",
            "These settings are now active for upcoming intake reassessments.",
          ].join("\n"),
          time: timeLabel(),
        };
        updateSessionsState((prev) => ({
          ...prev,
          [agentKey]: prev[agentKey].map((s) =>
            s.id === sessionId ? { ...s, messages: [...s.messages, assistantMsg] } : s
          ),
        }));
        return;
      }

      if (pendingRuleChange?.sessionId === sessionId && isCancelRules) {
        pendingIntakeRuleChangeRef.current = null;
        const assistantMsg = {
          id: `m_${Date.now()}_rule_cancelled`,
          role: "assistant",
          content: "Cancelled pending intake rule changes. No updates were applied.",
          time: timeLabel(),
        };
        updateSessionsState((prev) => ({
          ...prev,
          [agentKey]: prev[agentKey].map((s) =>
            s.id === sessionId ? { ...s, messages: [...s.messages, assistantMsg] } : s
          ),
        }));
        return;
      }

      const ruleEditResult = tryApplyIntakeRuleEditFromChat(text, intakeRuleConfig);
      if (ruleEditResult.handled) {
        let content = ruleEditResult.reply;
        if (ruleEditResult.applied && ruleEditResult.nextConfig) {
          pendingIntakeRuleChangeRef.current = {
            sessionId,
            nextConfig: ruleEditResult.nextConfig,
            changeLines: ruleEditResult.changeLines || [],
          };
          content = [
            "Proposed intake rule updates (pending confirmation):",
            ...(ruleEditResult.changeLines?.length ? ruleEditResult.changeLines : ["- Updated rule configuration."]),
            "",
            "Reply `confirm rules` to apply, or `cancel rules` to discard.",
          ].join("\n");
        }
        const assistantMsg = {
          id: `m_${Date.now()}_rule`,
          role: "assistant",
          content,
          time: timeLabel(),
        };
        updateSessionsState((prev) => ({
          ...prev,
          [agentKey]: prev[agentKey].map((s) =>
            s.id === sessionId ? { ...s, messages: [...s.messages, assistantMsg] } : s
          ),
        }));
        return;
      }
    }

    updateRun(runKey, { phase: "loading", snippets: [], reasoning: "" });
    const fileSig = fileListSignature(filePayload);
    const rememberedPassword = verifiedPasswordsRef.current.get(runKey) || "";
    const likelyProtectedByContainer = await hasLikelyProtectedContainer(filePayload);
    if (
      agentKey === "score" &&
      filePayload.length &&
      !rememberedPassword &&
      !passwordPromptBypassRef.current.has(fileSig) &&
      likelyProtectedByContainer
    ) {
      updateRun(runKey, { phase: "password", passwordPrompt: {
        agentKey, sessionId, history, filePayload,
        scoreModelProvider: normalizeScoreProvider(sessionBeforeSend?.scoreModelProvider || scoreModelProvider),
        detail: "This file looks encrypted. Enter the file password to continue.",
      } });
      return;
    }


    const runStartedAt = performance.now();
    const collectedSnippets = [];
    let streamedMessageId = null;
    let streamedText = "";

    const pushThinkingSnippet = (snippet) => {
      const nextSnippet = cleanThinkingSnippet(snippet);
      if (!nextSnippet) return;
      if (!collectedSnippets.some((item) => item.toLowerCase() === nextSnippet.toLowerCase())) {
        collectedSnippets.push(nextSnippet);
      }
      addRunSnippet(runKey, nextSnippet);
    };

    const reasoningTracker = createReasoningTracker((reasoning) => updateRun(runKey, { reasoning }));
    const onThinking = (delta) => reasoningTracker.push(delta);

    const onToken = (token) => {
      const chunk = String(token || "");
      if (!chunk) return;
      if (!streamedMessageId) {
        const reasoning = finalizeReasoning(reasoningTracker.text);
        streamedMessageId = addAssistantMessage(
          agentKey,
          sessionId,
          "",
          reasoning ? { reasoning, reasoningMs: Math.max(100, Math.round(performance.now() - runStartedAt)) } : {}
        );
        updateRun(runKey, { phase: "streaming" });
      }
      streamedText += chunk;
      setAssistantMessageContent(agentKey, sessionId, streamedMessageId, streamedText);
    };

    try {
      const reply = ensureSuggestedPrompts(
        agentKey,
        await callAgentAPI(agentKey, history, filePayload, {
          llmEnabled: true,
          scoreModelProvider: normalizeScoreProvider(sessionBeforeSend?.scoreModelProvider || scoreModelProvider),
          scoreSessionId: sessionId,
          intakeRuleConfig,
          filePassword: rememberedPassword,
          onToken,
          onThinking,
          onProgress: pushThinkingSnippet,
        }),
        history
      );
      reasoningTracker.dispose();

      const elapsedMs = Math.max(150, Math.round(performance.now() - runStartedAt));
      const reasoning = finalizeReasoning(reasoningTracker.text);
      const traceMeta = {
        elapsedMs,
        traceSnippets: collectedSnippets.slice(-3),
        traceSteps: THINKING_STEPS_BY_AGENT[agentKey] || [],
        ...(reasoning ? { reasoning } : {}),
      };

      if (streamedMessageId) {
        setAssistantMessageContent(agentKey, sessionId, streamedMessageId, reply, traceMeta);
      } else {
        updateRun(runKey, { phase: "streaming" });
        await appendAssistantReplyStreaming({ agentKey, sessionId, content: reply, meta: traceMeta });
      }
      autoRenameSessionLikeChatGpt({
        agentKey,
        sessionId,
        userText: text,
        replyText: reply,
        files: filePayload,
      });
    } catch (err) {
      reasoningTracker.dispose();
      console.error("[CMAT] API error:", err);
      const rawDetail = String(err?.message || err || "Unknown frontend error");
      const detail = sanitizeErrorDetail(rawDetail);
      if (isParserPasswordError(rawDetail) && filePayload.length) {
        verifiedPasswordsRef.current.delete(runKey);
        updateRun(runKey, { phase: "password", snippets: [], passwordPrompt: {
          agentKey, sessionId, history, filePayload, detail,
          scoreModelProvider: normalizeScoreProvider(sessionBeforeSend?.scoreModelProvider || scoreModelProvider),
        } });
        if (streamedMessageId) removeMessageById(agentKey, sessionId, streamedMessageId);
        return;
      }
      if (streamedMessageId) removeMessageById(agentKey, sessionId, streamedMessageId);
      const errorMsg = {
        id: `m_${Date.now()}_err`,
        role: "assistant",
        content: errorReplyContent(err, detail),
        time: timeLabel(),
      };
      updateSessionsState((prev) => ({
        ...prev,
        [agentKey]: prev[agentKey].map((s) =>
          s.id === sessionId ? { ...s, messages: [...s.messages, errorMsg] } : s
        ),
      }));
    }

    updateRun(runKey, null);
  }, [addAssistantMessage, appendAssistantReplyStreaming, autoRenameSessionLikeChatGpt, intakeRuleConfig, updateRun, addRunSnippet, removeMessageById, scoreModelProvider, setActiveSessionId, setAssistantMessageContent, setIntakeRuleConfig, setIntakeRuleDraft, updateSessionsState]);

  const handlePromptClick = useCallback((text) => {
    const agentKey = currentAgentRef.current;
    const sessionId = currentSessionIdRef.current;
    const activeSession = sessionId ? sessionsRef.current[agentKey].find((s) => s.id === sessionId) : null;
    const activeFiles = activeSession?.files ?? [];
    // Prompt chips always operate on the active session only.
    if (activeFiles.length === 0) return;
    if (agentKey === "intake" && hasOpenClassificationPrompt(activeSession?.messages ?? [])) {
      const isClassificationAction = /^(update|proceed with available information)/i.test(text);
      if (!isClassificationAction) return;
    }
    const draft = editablePromptDraft(text);
    if (draft) {
      setPromptDraft({ id: Date.now(), text: draft });
      return;
    }
    handleSendMessage(text);
  }, [handleSendMessage]);

  const closeRubricPrompt = useCallback(() => {
    setRubricPrompt({ open: false, sessionId: null });
  }, []);

  const handleRubricUpload = useCallback(() => {
    const sid = rubricPrompt.sessionId;
    rubricUploadSessionRef.current = sid || null;
    rubricFileInputRef.current?.click();
  }, [rubricPrompt.sessionId]);

  const handleRubricUseDefault = useCallback(() => {
    const sid = rubricPrompt.sessionId;
    closeRubricPrompt();
    if (sid) {
      rubricSkippedSessions.current.add(sid);
      // Inject a hidden directive so runScoringTask.userOptedToSkipRubric() returns true.
      updateSessionsState((prev) => ({
        ...prev,
        score: (prev.score ?? []).map((s) =>
          s.id === sid
            ? { ...s, messages: [...s.messages, { id: `m_${Date.now()}_skip`, role: "user", content: "use default metrics", hidden: true, time: timeLabel() }] }
            : s
        ),
      }));
    }
  }, [rubricPrompt.sessionId, closeRubricPrompt, updateSessionsState]);

  const handleCriterionGapClick = useCallback((gap, criterion) => {
    setSelectedGap(gap);
    setSelectedCriterion(criterion);
    setGapModalOpen(true);
  }, []);

  const handleOpenWeakQuestionsModal = useCallback((criterion, questions) => {
    setSelectedCriterionForQuestions(criterion);
    setSelectedCriterionQuestions(questions || []);
    setWeakQuestionsModalOpen(true);
  }, []);

  const closeFilePasswordPrompt = useCallback(() => {
    // Let the next send reach the backend; it reports PASSWORD_REQUIRED if the file really is locked.
    const pending = runsRef.current[currentRunKey]?.passwordPrompt;
    if (pending?.filePayload?.length) passwordPromptBypassRef.current.add(fileListSignature(pending.filePayload));
    updateRun(currentRunKey, null);
    setFilePasswordDraft("");
  }, [currentRunKey, updateRun]);

  const handleFilePasswordRetry = useCallback(async () => {
    const runKey = currentRunKey;
    const pending = runsRef.current[runKey]?.passwordPrompt;
    // Spaces can be part of a password, so only reject a blank entry.
    const password = filePasswordDraft;
    if (!pending || !password.trim()) return;

    // Close the modal immediately once password submission starts.
    updateRun(runKey, { phase: "loading", snippets: [], reasoning: "", passwordPrompt: null });
    setFilePasswordDraft("");
    const fileSig = fileListSignature(pending.filePayload);
    let streamedMessageId = null;
    let streamedText = "";
    const pushThinkingSnippet = (snippet) => {
      const nextSnippet = cleanThinkingSnippet(snippet);
      if (!nextSnippet) return;
      addRunSnippet(runKey, nextSnippet);
    };
    const retryStartedAt = performance.now();
    const reasoningTracker = createReasoningTracker((reasoning) => updateRun(runKey, { reasoning }));
    const onThinking = (delta) => reasoningTracker.push(delta);
    const onToken = (token) => {
      const chunk = String(token || "");
      if (!chunk) return;
      if (!streamedMessageId) {
        const reasoning = finalizeReasoning(reasoningTracker.text);
        streamedMessageId = addAssistantMessage(
          pending.agentKey,
          pending.sessionId,
          "",
          reasoning ? { reasoning, reasoningMs: Math.max(100, Math.round(performance.now() - retryStartedAt)) } : {}
        );
        updateRun(runKey, { phase: "streaming" });
      }
      streamedText += chunk;
      setAssistantMessageContent(pending.agentKey, pending.sessionId, streamedMessageId, streamedText);
    };
    try {
      const reply = ensureSuggestedPrompts(
        pending.agentKey,
        await callAgentAPI(pending.agentKey, pending.history, pending.filePayload, {
          llmEnabled: true,
          scoreModelProvider: normalizeScoreProvider(pending.scoreModelProvider || scoreModelProvider),
          scoreSessionId: pending.sessionId,
          intakeRuleConfig,
          filePassword: password,
          onToken,
          onThinking,
          onProgress: pushThinkingSnippet,
        }),
        pending.history
      );
      reasoningTracker.dispose();
      const reasoning = finalizeReasoning(reasoningTracker.text);
      const reasoningMeta = reasoning
        ? { reasoning, reasoningMs: Math.max(150, Math.round(performance.now() - retryStartedAt)) }
        : null;

      if (streamedMessageId) {
        if (reply !== streamedText || reasoningMeta) {
          setAssistantMessageContent(pending.agentKey, pending.sessionId, streamedMessageId, reply, reasoningMeta);
        }
      } else {
        updateRun(runKey, { phase: "streaming" });
        await appendAssistantReplyStreaming({
          agentKey: pending.agentKey,
          sessionId: pending.sessionId,
          content: reply,
          ...(reasoningMeta ? { meta: reasoningMeta } : {}),
        });
      }

      autoRenameSessionLikeChatGpt({
        agentKey: pending.agentKey,
        sessionId: pending.sessionId,
        userText: pending.history?.[pending.history.length - 1]?.content || "",
        replyText: reply,
        files: pending.filePayload || [],
      });

      verifiedPasswordsRef.current.set(`${pending.agentKey}:${pending.sessionId}`, password);
      passwordPromptBypassRef.current.add(fileSig);
    } catch (err) {
      reasoningTracker.dispose();
      const rawDetail = String(err?.message || err || "Unknown frontend error");
      const detail = sanitizeErrorDetail(rawDetail);
      if (isParserPasswordError(rawDetail)) {
        verifiedPasswordsRef.current.delete(`${pending.agentKey}:${pending.sessionId}`);
        if (streamedMessageId) removeMessageById(pending.agentKey, pending.sessionId, streamedMessageId);
        updateRun(runKey, { phase: "password", snippets: [], passwordPrompt: { ...pending, detail } });
        return;
      } else {
        if (streamedMessageId) removeMessageById(pending.agentKey, pending.sessionId, streamedMessageId);
        const errorMsg = {
          id: `m_${Date.now()}_err`,
          role: "assistant",
          content: errorReplyContent(err, detail),
          time: timeLabel(),
        };
        updateSessionsState((prev) => ({
          ...prev,
          [pending.agentKey]: prev[pending.agentKey].map((s) =>
            s.id === pending.sessionId ? { ...s, messages: [...s.messages, errorMsg] } : s
          ),
        }));
      }
    }
    updateRun(runKey, null);
  }, [addAssistantMessage, appendAssistantReplyStreaming, autoRenameSessionLikeChatGpt, currentRunKey, updateRun, addRunSnippet, filePasswordDraft, intakeRuleConfig, removeMessageById, scoreModelProvider, setAssistantMessageContent, updateSessionsState]);

  const handleScoreModelChange = useCallback((value) => {
    const nextProvider = normalizeScoreProvider(value);
    setScoreModelProvider(nextProvider);
    if (currentAgentRef.current !== "score") return;
    const sessionId = currentSessionIdRef.current;
    if (!sessionId) return;
    updateSessionsState((prev) => ({
      ...prev,
      score: (prev.score ?? []).map((s) => (s.id === sessionId ? { ...s, scoreModelProvider: nextProvider } : s)),
    }));
  }, [updateSessionsState]);

  const handleOpenIntakeRules = useCallback(() => {
    setIntakeRuleDraft(normalizeIntakeRuleConfig(intakeRuleConfig));
    setIntakeRuleModalOpen(true);
  }, [intakeRuleConfig]);

  const handleCancelIntakeRules = useCallback(() => {
    setIntakeRuleModalOpen(false);
    setIntakeRuleDraft(normalizeIntakeRuleConfig(intakeRuleConfig));
  }, [intakeRuleConfig]);

  const handleResetIntakeRules = useCallback(() => {
    setIntakeRuleDraft(normalizeIntakeRuleConfig(DEFAULT_INTAKE_RULE_CONFIG));
  }, []);

  const handleSaveIntakeRules = useCallback(() => {
    const normalized = normalizeIntakeRuleConfig(intakeRuleDraft);
    setIntakeRuleConfig(normalized);
    setIntakeRuleDraft(normalized);
    setIntakeRuleModalOpen(false);
  }, [intakeRuleDraft]);

  const enterHomeState = useCallback(() => {
    qaUploadRef.current = null;
    setUploadPreQaDialog(null);
    pendingUploadPromptRef.current = null;
    setShowHome(true);
  }, [setShowHome]);

  const handleHome = useCallback(() => {
    enterHomeState();
    navigateTo(HOME_ROUTE);
  }, [enterHomeState, navigateTo]);

  const handleRunWithUpload = useCallback((prompt) => {
    pendingUploadPromptRef.current = { agentKey: currentAgentRef.current, prompt };
    handleAttach();
  }, [handleAttach]);

  const handleOpenAgentFromHome = useCallback((agentKey) => {
    handleSelectAgent(agentKey);
    setShowHome(false);
  }, [handleSelectAgent, setShowHome]);

  // Keep the workspace in step with the URL (direct links, back/forward). Navigation started inside the
  // app has already updated state synchronously, so this is a no-op for it and keeps pending uploads intact.
  useEffect(() => {
    const target = agentKeyFromPath(pathname);
    if (!target) {
      if (!showHomeRef.current) enterHomeState();
      return;
    }
    if (showHomeRef.current || currentAgentRef.current !== target) {
      selectAgentState(target);
      setShowHome(false);
    }
  }, [pathname, enterHomeState, selectAgentState, setShowHome]);

  // handleSelectAgent updates currentAgentRef synchronously, so the pending prompt is tagged with the new agent.
  // Clearing the active session makes the upcoming upload start a fresh session instead of running on old files.
  const handleRunActionFromHome = useCallback((agentKey, prompt) => {
    handleOpenAgentFromHome(agentKey);
    setActiveSessionId(null);
    handleRunWithUpload(prompt);
  }, [handleOpenAgentFromHome, handleRunWithUpload, setActiveSessionId]);

  const homeAgents = useMemo(() => AGENT_KEYS.map((key) => AGENT_CONFIG[key]), []);
  const homeSessionCounts = useMemo(
    () => Object.fromEntries(AGENT_KEYS.map((key) => [key, (sessions[key] ?? []).length])),
    [sessions],
  );

  // Capability cards / slash commands chosen before a file exists run once the upload lands.
  useEffect(() => {
    const pending = pendingUploadPromptRef.current;
    if (!pending || pending.agentKey !== currentAgent) return;
    if (uploadedFiles.length === 0 || uploadPreQaDialog || rubricPrompt.open || activeRun) return;
    if (currentAgent === "score" && !uploadedFiles.some(isRubric) && !rubricSkippedSessions.current.has(currentSessionId)) return;
    pendingUploadPromptRef.current = null;
    handlePromptClick(pending.prompt);
  }, [currentAgent, currentSessionId, uploadedFiles, uploadPreQaDialog, rubricPrompt.open, activeRun, handlePromptClick]);

  useEffect(() => {
    const input = fileInputRef.current;
    if (!input) return undefined;
    const onCancel = () => { pendingUploadPromptRef.current = null; };
    input.addEventListener("cancel", onCancel);
    return () => input.removeEventListener("cancel", onCancel);
  }, []);

  const handleRegenerate = useCallback((userText) => {
    if (isLoading || isStreamingReply || !userText) return;
    handleSendMessage(userText);
  }, [handleSendMessage, isLoading, isStreamingReply]);

  const handleApproveAssignment = useCallback((messageId, snapshot) => {
    const agentKey = currentAgentRef.current;
    const sessionId = currentSessionIdRef.current;
    if (agentKey !== "intake" || !sessionId || !snapshot) return;
    updateSessionsState((prev) => ({
      ...prev,
      intake: prev.intake.map((s) =>
        s.id === sessionId
          ? { ...s, messages: s.messages.map((m) => (m.id === messageId ? { ...m, assignmentDecision: "approved" } : m)) }
          : s
      ),
    }));
    const lead = snapshot.leadCapsule ? `${snapshot.leadName} (${snapshot.leadCapsule})` : snapshot.leadName;
    const opportunity = [snapshot.businessLine, snapshot.opportunityType].filter(Boolean).join(" · ");
    const handoff = [
      snapshot.client && `Client: ${snapshot.client}`,
      `Lead Proposal Consultant: ${lead}`,
      `Support: ${snapshot.supportText || "None assigned"}`,
      snapshot.complexityLevel != null && `Complexity: Level ${snapshot.complexityLevel}`,
      snapshot.markets && `Market: ${snapshot.markets}`,
      opportunity && `Opportunity: ${opportunity}`,
      snapshot.responseItems && `Response items: ${snapshot.responseItems}`,
    ].filter(Boolean).join("\n");
    addAssistantMessage(
      agentKey,
      sessionId,
      `**Assignment approved** — ${lead} is confirmed as lead for this request. Copy the hand-off note below into the assignment email or tracker.\n\n\`\`\`\n${handoff}\n\`\`\``,
      { kind: "handoff" }
    );
  }, [addAssistantMessage, updateSessionsState]);

  const slashCommands = useMemo(() => {
    const cfg = AGENT_CONFIG[currentAgent];
    const hasFiles = uploadedFiles.length > 0;
    const promptCommands = (cfg.suggestions || [])
      .filter((s) => s.command)
      .map((s) => ({
        name: s.command,
        label: s.text,
        run: () => (hasFiles ? handlePromptClick(s.text) : handleRunWithUpload(s.text)),
      }));
    const actions = [
      { name: "upload", label: "Attach files to this conversation", run: handleAttach },
      { name: "new", label: "Start a new conversation", run: handleNewSession },
    ];
    if (currentAgent === "intake") {
      actions.push({ name: "rules", label: "Open assignment rules", run: handleOpenIntakeRules });
    }
    if (currentAgent === "qa" && hasFiles) {
      actions.push({ name: "manuscript", label: "Open the manuscript review", run: () => setQaManuscriptOpen(true) });
    }
    return [...promptCommands, ...actions];
  }, [currentAgent, uploadedFiles.length, handlePromptClick, handleRunWithUpload, handleAttach, handleNewSession, handleOpenIntakeRules]);

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        style={{ display: "none" }}
        multiple
        accept=".pdf,.doc,.docx,.pptx,.xls,.xlsx,.xlsm,.csv,.txt,.md,.msg,.eml,.zip,.png,.jpg,.jpeg,.tif,.tiff,.bmp,.webp,.gif"
        onChange={(e) => {
          handleFiles(e.target.files);
          e.target.value = "";
        }}
      />
      <input
        ref={rubricFileInputRef}
        type="file"
        style={{ display: "none" }}
        accept=".pdf,.doc,.docx,.pptx,.xls,.xlsx,.xlsm,.csv,.txt,.md,.png,.jpg,.jpeg,.tif,.tiff,.bmp,.webp,.gif"
        onChange={(e) => {
          handleFiles(e.target.files, {
            agentKey: "score",
            sessionId: rubricUploadSessionRef.current,
            fileRole: "rubric",
            suppressRubricPrompt: true,
          });
          if (e.target.files?.length) closeRubricPrompt();
          rubricUploadSessionRef.current = null;
          e.target.value = "";
        }}
      />
      <RubricPromptModal
        open={rubricPrompt.open}
        onUpload={handleRubricUpload}
        onUseDefault={handleRubricUseDefault}
        onClose={() => { pendingUploadPromptRef.current = null; closeRubricPrompt(); }}
      />
      <FilePasswordPromptModal
        open={Boolean(filePasswordPrompt) && !showHome}
        detail={filePasswordPrompt?.detail}
        password={filePasswordDraft}
        onPasswordChange={setFilePasswordDraft}
        onSubmit={handleFilePasswordRetry}
        onClose={closeFilePasswordPrompt}
        isLoading={isLoading}
        agentKey={currentAgent}
        thinkingSnippets={thinkingSnippets}
      />
      <IntakeRuleManagerModal
        open={intakeRuleModalOpen}
        draftConfig={intakeRuleDraft}
        onChange={setIntakeRuleDraft}
        onReset={handleResetIntakeRules}
        onCancel={handleCancelIntakeRules}
        onSave={handleSaveIntakeRules}
      />
      <WorkspaceSettingsModal
        open={settingsModalOpen}
        backendHealth={backendHealth}
        liveData={liveData}
        onRefreshHealth={refreshBackendHealth}
        onSaveBackendUrl={handleSaveBackendUrl}
        onClose={() => setSettingsModalOpen(false)}
      />
      <PreQaUploadModal
        open={Boolean(uploadPreQaDialog)}
        candidates={uploadPreQaDialog?.candidates || []}
        selectedRef={uploadPreQaSelectedRef}
        deletingRef={uploadPreQaDeletingRef}
        onSelectRef={setUploadPreQaSelectedRef}
        onDeleteRef={handleUploadDialogDeleteRef}
        saving={uploadPreQaSaving}
        onConfirmPreQa={() => saveUploadBaseline()}
        onUseReference={() => saveUploadBaseline(uploadPreQaSelectedRef)}
        onSkip={() => finishQaUpload(uploadPreQaDialog)}
        onClose={() => {
          pendingUploadPromptRef.current = null;
          qaUploadRef.current = null;
          setUploadPreQaDialog(null);
          setUploadPreQaSelectedRef(null);
        }}
      />
      {gapModalOpen && (
        <QuestionGapModal
          gap={selectedGap}
          criterion={selectedCriterion}
          onBack={weakQuestionsModalOpen ? () => {
            setGapModalOpen(false);
            setSelectedGap(null);
            setSelectedCriterion(null);
          } : null}
          onClose={() => {
            setGapModalOpen(false);
            setSelectedGap(null);
            setSelectedCriterion(null);
          }}
        />
      )}
      {weakQuestionsModalOpen && (
        <WeakQuestionsModal
          criterion={selectedCriterionForQuestions}
          questions={selectedCriterionQuestions}
          onQuestionClick={handleCriterionGapClick}
          onClose={() => {
            setWeakQuestionsModalOpen(false);
            setSelectedCriterionForQuestions(null);
            setSelectedCriterionQuestions([]);
          }}
        />
      )}
      <div
        style={{ display: "flex", flexDirection: "column", height: "100vh" }}
        onDragEnter={(e) => {
          if (showHome) return;
          if (e.dataTransfer?.types?.includes("Files")) {
            windowDragDepthRef.current += 1;
            setWindowDragActive(true);
          }
        }}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes("Files")) {
            e.preventDefault();
          }
        }}
        onDragLeave={() => {
          windowDragDepthRef.current = Math.max(0, windowDragDepthRef.current - 1);
          if (windowDragDepthRef.current === 0) setWindowDragActive(false);
        }}
        onDrop={(e) => {
          windowDragDepthRef.current = 0;
          setWindowDragActive(false);
          if (showHome) {
            // Keep the browser from opening the file; uploads need an agent selected first.
            e.preventDefault();
            return;
          }
          if (e.dataTransfer?.files?.length) {
            e.preventDefault();
            handleFiles(e.dataTransfer.files);
          }
        }}
      >
        <AnimatePresence>
          {windowDragActive && (
            <motion.div
              initial={{ opacity: 0, scale: 0.99 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.16 }}
              className="kp-window-drop-veil"
            >
              <UploadCloud size={32} strokeWidth={1.7} />
              <div style={{ fontSize: 16, fontWeight: 600 }}>
                Drop files into {AGENT_CONFIG[currentAgent].shortName}
              </div>
              <div style={{ fontSize: 12.5, opacity: 0.75 }}>
                {AGENT_CONFIG[currentAgent].uploadHint}
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <Topbar
          sidebarOpen={sidebarOpen}
          onToggleSidebar={() => setSidebarOpen((prev) => !prev)}
          onAvatarClick={handleAvatarClick}
          backendHealth={backendHealth}
          onHome={handleHome}
          showHome={showHome}
        />

        <div className={`kp-body${showHome ? " kp-body--home" : ""}`}>
          {showHome ? (
            <HomePage
              agents={homeAgents}
              sessionCounts={homeSessionCounts}
              onOpenAgent={handleOpenAgentFromHome}
              onRunAction={handleRunActionFromHome}
            />
          ) : (
          <>
          <AnimatePresence initial={false}>
            {sidebarOpen && (
              <motion.div
                key="cmat-sidebar"
                initial={{ width: 0, opacity: 0 }}
                animate={{ width: 284, opacity: 1 }}
                exit={{ width: 0, opacity: 0 }}
                transition={APPLE_SPRING}
                style={{ display: "flex", overflow: "hidden", flexShrink: 0 }}
              >
                <Sidebar
                  currentAgent={currentAgent}
                  onSelectAgent={handleSelectAgent}
                  onHome={handleHome}
                  onNewSession={handleNewSession}
                  sessions={sessions[currentAgent]}
                  currentSessionId={currentSessionId}
                  onSelectSession={handleSelectSession}
                  onDeleteSession={handleDeleteSession}
                  onRenameSession={handleRenameSession}
                  onTogglePinSession={handleTogglePinSession}
                  onMoveSession={handleMoveSession}
                  uploadedFiles={uploadedFiles}
                  onAttach={handleAttach}
                  onRemoveFile={handleRemoveFile}
                  onToggleFileRole={handleToggleFileRole}
                />
              </motion.div>
            )}
          </AnimatePresence>

          <ChatMain
            agentKey={currentAgent}
            currentSession={currentSession}
            isLoading={isLoading}
            isStreaming={isStreamingReply}
            thinkingSnippets={thinkingSnippets}
            thinkingReasoning={thinkingReasoning}
            onSendMessage={handleSendMessage}
            onFiles={handleFiles}
            onAttach={handleAttach}
            onPromptClick={handlePromptClick}
            onRunWithUpload={handleRunWithUpload}
            uploadedFile={uploadedFiles[uploadedFiles.length - 1] || null}
            uploadedFiles={uploadedFiles}
            onRemoveFile={handleRemoveFile}
            promptDraft={promptDraft}
            onPromptDraftConsumed={clearPromptDraft}
            manuscriptOpen={qaManuscriptOpen}
            onToggleManuscript={handleToggleManuscript}
            slashCommands={slashCommands}
            onRegenerate={handleRegenerate}
            onApproveAssignment={handleApproveAssignment}
            scoreModelProvider={scoreModelProvider}
            onScoreModelChange={handleScoreModelChange}
            intakeRuleConfig={intakeRuleConfig}
            onOpenIntakeRules={handleOpenIntakeRules}
            backendHealth={backendHealth}
            filePassword={verifiedPasswordsRef.current.get(currentRunKey) || ""}
            onCriterionGapClick={handleCriterionGapClick}
            onOpenWeakQuestionsModal={handleOpenWeakQuestionsModal}
          />
          </>
          )}
        </div>
      </div>
    </>
  );
}
