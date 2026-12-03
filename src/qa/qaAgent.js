/**
 * qaAgent.js
 * QA Style Review agent — everything the shared shell (AgentDesk) needs to know
 * about this agent: look & copy, file roles, session titles, follow-up prompts
 * and the chat result card. Registered in src/agents.js.
 */

import { FileCheck2, FileText, ShieldCheck, Sparkles } from "lucide-react";
import { parseQaSnapshot } from "../components/chatInteractions.js";
import { QaSummaryCard } from "./QaSummaryCard.js";

export const qaAgent = {
  key: "qa",
  step: "02",
  name: "QA Style Review",
  shortName: "QA Style Review",
  subtitle: "Kaiser Permanente terminology, voice & compliance",
  desc: "Manuscript & style checks",
  Icon: FileCheck2,
  color: "#0B7A5E",
  accentDark: "#065F46",
  accentSoft: "#E5F6F0",
  accentBorder: "#94D8C4",
  gradient: "linear-gradient(135deg, #065F46 0%, #0D9488 100%)",
  uploadTitle: "Drop draft proposal for QA review",
  uploadHint: "Word (.docx) · Excel (.xlsx) · PDF",
  placeholder: "Ask about style compliance, or type / for commands…",
  greeting: {
    badge: "Quality Assurance",
    headline: "Polish every response before submission.",
    body: "Upload a draft proposal to catch terminology, brand voice, placeholder, and compliance issues—then open the manuscript review for question-by-question rewrites and highlighted Word export.",
    headlineWithFile: "Draft loaded for QA review.",
    bodyWithFile: "is ready. Run a full audit here, or open the manuscript review to work question by question.",
    capabilities: [
      {
        Icon: FileCheck2,
        label: "Run Full QA Review",
        desc: "Readiness score, blockers & category breakdown",
        prompt: "Run full QA review",
      },
      {
        Icon: Sparkles,
        label: "Style Guide Quality Check",
        desc: "Kaiser Permanente terminology & active voice",
        prompt: "Run style guide quality check",
      },
      {
        Icon: ShieldCheck,
        label: "Compliance & Legal Scan",
        desc: "Guarantees, placeholders & regulatory flags",
        prompt: "Flag compliance & legal issues",
      },
    ],
  },
  suggestions: [
    { Icon: FileCheck2, text: "Run full QA review", command: "review" },
    { Icon: Sparkles, text: "Run style guide quality check", command: "style" },
    { Icon: ShieldCheck, text: "Flag compliance & legal issues", command: "compliance" },
    { Icon: FileText, text: "Summarize the content", command: "summary" },
  ],

  defaultFileRole(file, existingFiles = []) {
    return existingFiles.length === 0 ? "draft" : "companion";
  },

  roleBadge(file) {
    return file?.__cmatRole === "companion"
      ? { label: "Reference", bg: "#E0F2FE", color: "#0369A1", toggleHint: null }
      : { label: "Draft", bg: "#DCFCE7", color: "#166534", toggleHint: null };
  },

  smartTitle({ userText = "", entity = "" }) {
    if (/compliance|legal/i.test(userText)) return `${entity || "Proposal"} · Compliance Scan`.slice(0, 46);
    if (/style/i.test(userText)) return `${entity || "Proposal"} · Style Check`.slice(0, 46);
    return `${entity || "Proposal"} · QA Audit`.slice(0, 46);
  },

  followUpPrompts({ lower, add }) {
    if (lower.includes("high")) add("What should I fix first?");
    if (lower.includes("brand") || lower.includes("terminology") || lower.includes("style guide")) add("Draft suggested wording fixes");
    if (lower.includes("compliance") || lower.includes("legal")) add("Explain the compliance risks");
    if (lower.includes("readiness")) add("How do I improve readiness score?");
    if (lower.includes("placeholder") || lower.includes("unfinished")) add("Show only readiness blockers");
    add("Run full QA review");
    add("Run style guide quality check");
    add("Flag compliance & legal issues");
    add("Summarize the content");
  },

  renderResultCard(text, { hasFile, onOpenManuscript, onPromptClick }) {
    const snapshot = parseQaSnapshot(text);
    return snapshot ? (
      <QaSummaryCard
        snapshot={snapshot}
        canAct={hasFile}
        onOpenManuscript={onOpenManuscript}
        onPromptClick={onPromptClick}
      />
    ) : null;
  },
};
