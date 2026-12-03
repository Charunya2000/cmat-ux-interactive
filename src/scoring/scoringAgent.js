/**
 * scoringAgent.js
 * RFP Scoring agent — everything the shared shell (AgentDesk) needs to know
 * about this agent: look & copy, file roles, session titles, follow-up prompts
 * and the chat result card. Registered in src/agents.js.
 */

import { AlertTriangle, MessageSquare, Target } from "lucide-react";
import { parseScoringSnapshot, ScoreSummaryCard } from "./ScoreSummaryCard.js";
import { parseRubricGuidePrompt, RubricGuideCard } from "./RubricGuideCard.js";

/** Filename heuristic for a client evaluation rubric. */
export const looksLikeRubric = (file) => {
  const name = (file?.name || "").toLowerCase();
  return /(rubric|scoring[-_ ]?(sheet|matrix|criteria|guide)|evaluation[-_ ]?(criteria|matrix|sheet)|weights?[-_ ]?sheet)/i.test(name);
};

export const scoringAgent = {
  key: "score",
  step: "03",
  name: "RFP Scoring",
  shortName: "RFP Scoring",
  subtitle: "Rubric-locked evaluation & win-readiness simulator",
  desc: "Rubric & gap evaluation",
  Icon: Target,
  color: "#1D4ED8",
  accentDark: "#1E3A8A",
  accentSoft: "#E9F0FE",
  accentBorder: "#A9C4FA",
  gradient: "linear-gradient(135deg, #1E3A8A 0%, #2563EB 100%)",
  uploadTitle: "Drop proposal draft (+ optional client rubric)",
  uploadHint: "Word · PDF · Excel · PowerPoint",
  placeholder: "Ask about rubric scores, gaps, or rewrites — or type / for commands…",
  greeting: {
    badge: "Win-Readiness Scoring",
    headline: "Evaluate proposals through the buyer's lens.",
    body: "Upload a completed proposal draft—alongside the client's evaluation rubric if available. Every criterion is scored deterministically from verified verbatim quotes and missing-item checks.",
    headlineWithFile: "Proposal packet ready for scoring.",
    bodyWithFile: "is loaded. Run the scorecard to see the interactive breakdown right here in the chat.",
    capabilities: [
      {
        Icon: Target,
        label: "Score This Proposal",
        desc: "Rubric-locked or 5-dimension match scorecard",
        prompt: "Score this proposal",
      },
      {
        Icon: AlertTriangle,
        label: "Find Critical Gaps",
        desc: "Weak questions, missing evidence & rewrites",
        prompt: "Find critical gaps",
      },
      {
        Icon: MessageSquare,
        label: "Suggested Follow-Ups",
        desc: "High-leverage questions for your review team",
        prompt: "What follow-up questions can I ask?",
      },
    ],
  },
  suggestions: [
    { Icon: Target, text: "Score this proposal", command: "score" },
    { Icon: AlertTriangle, text: "Find critical gaps", command: "gaps" },
    { Icon: MessageSquare, text: "What follow-up questions can I ask?", command: "followups" },
  ],

  defaultFileRole(file, existingFiles = []) {
    if (looksLikeRubric(file)) return "rubric";
    const hasPrimaryResponse = existingFiles.some((f) => f.__cmatRole === "response" || (!looksLikeRubric(f) && f.__cmatRole !== "rubric"));
    return hasPrimaryResponse ? "companion" : "response";
  },

  roleBadge(file) {
    const role = file?.__cmatRole || (looksLikeRubric(file) ? "rubric" : "");
    if (role === "rubric") return { label: "Rubric", bg: "#EDE9FE", color: "#5B21B6", toggleHint: "Click to switch role to Companion" };
    if (role === "companion") return { label: "Companion", bg: "#E0F2FE", color: "#0369A1", toggleHint: "Click to switch role to Rubric" };
    return { label: "Response", bg: "#DCFCE7", color: "#166534", toggleHint: "Click to switch role to Rubric" };
  },

  smartTitle({ userText = "", entity = "", scoreMatch = "" }) {
    if (scoreMatch && entity) return `${entity} · ${Math.round(Number(scoreMatch))}% Scorecard`.slice(0, 46);
    if (/gap/i.test(userText)) return `${entity || "Proposal"} · Gap Analysis`.slice(0, 46);
    return `${entity || "Proposal"} · Rubric Score`.slice(0, 46);
  },

  followUpPrompts({ add }) {
    add("Score this proposal");
    add("Find critical gaps");
    add("What follow-up questions can I ask?");
    add("Summarize the content");
  },

  renderResultCard(text, { canAct, onPromptClick, onOpenWeakQuestionsModal }) {
    const guide = parseRubricGuidePrompt(text);
    if (guide) {
      return <RubricGuideCard guide={guide} canAct={canAct} onPromptClick={onPromptClick} />;
    }
    const snapshot = parseScoringSnapshot(text);
    return snapshot ? (
      <ScoreSummaryCard
        snapshot={snapshot}
        canAct={canAct}
        onPromptClick={onPromptClick}
        onOpenWeakQuestionsModal={onOpenWeakQuestionsModal}
      />
    ) : null;
  },
};
