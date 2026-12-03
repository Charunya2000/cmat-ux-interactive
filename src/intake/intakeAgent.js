/**
 * intakeAgent.js
 * Intake & Assignment agent — everything the shared shell (AgentDesk) needs to know
 * about this agent: look & copy, file roles, session titles, follow-up prompts
 * and the chat result card. Registered in src/agents.js.
 */

import { AlertTriangle, FileText, Gauge, UserCheck } from "lucide-react";
import { IntakeResultCard, parseIntakeSnapshot } from "./IntakeResultCard.js";

export const intakeAgent = {
  key: "intake",
  step: "01",
  name: "Intake & Assignment",
  shortName: "Intake & Assignment",
  subtitle: "RFP triage, complexity scoring & consultant routing",
  desc: "Triage & consultant match",
  Icon: UserCheck,
  color: "#006BA6",
  accentDark: "#003B71",
  accentSoft: "#E6F2FB",
  accentBorder: "#9EC8EA",
  gradient: "linear-gradient(135deg, #003B71 0%, #006BA6 100%)",
  uploadTitle: "Drop RFP packet or assignment email",
  uploadHint: "PDF · Word · Excel · Outlook MSG · ZIP",
  placeholder: "Ask about scope, complexity, or consultant fit — or type / for commands…",
  greeting: {
    badge: "Intake & Routing",
    headline: "Assign the right consultant with confidence.",
    body: "Upload a client solicitation, questionnaire, or assignment email. I extract factual scope, calculate deterministic complexity (1–5), check PTO & Book-of-Business rules, and rank the best-fit Proposal Consultant.",
    headlineWithFile: "RFP packet ready for triage.",
    bodyWithFile: "is loaded in this workspace. Choose an action below or ask a specific question.",
    capabilities: [
      {
        Icon: UserCheck,
        label: "Recommend Proposal Consultant",
        desc: "Matches market, level, capacity, PTO & BoB",
        prompt: "Recommend a Proposal Consultant for this RFP",
      },
      {
        Icon: Gauge,
        label: "Score Complexity (1–5)",
        desc: "Weighted content, volume & operational rules",
        prompt: "Score complexity (1-5)",
      },
      {
        Icon: AlertTriangle,
        label: "Flag Risks & Red Flags",
        desc: "Deadlines, multi-market & compliance checks",
        prompt: "Flag risks and red flags",
      },
    ],
  },
  suggestions: [
    { Icon: UserCheck, text: "Recommend a Proposal Consultant for this RFP", command: "recommend" },
    { Icon: Gauge, text: "Score complexity (1-5)", command: "complexity" },
    { Icon: AlertTriangle, text: "Flag risks and red flags", command: "risks" },
    { Icon: FileText, text: "Summarize the content", command: "summary" },
  ],

  defaultFileRole(file, existingFiles = []) {
    return existingFiles.length === 0 ? "packet" : "companion";
  },

  roleBadge(file) {
    return file?.__cmatRole === "companion"
      ? { label: "Attachment", bg: "#E0F2FE", color: "#0369A1", toggleHint: null }
      : { label: "RFP Packet", bg: "#E6F2FB", color: "#003B71", toggleHint: null };
  },

  smartTitle({ userText = "", entity = "", leadMatch = "" }) {
    if (leadMatch && entity) return `${entity} · ${leadMatch.split(" ")[0]} Routing`.slice(0, 46);
    if (leadMatch) return `PC Assignment · ${leadMatch}`.slice(0, 46);
    if (/complexity/i.test(userText) && entity) return `${entity} · Complexity Triage`.slice(0, 46);
    if (/risk|red flag/i.test(userText) && entity) return `${entity} · Risk Review`.slice(0, 46);
    if (entity) return `${entity} · Intake Triage`.slice(0, 46);
    return null;
  },

  followUpPrompts({ lower, names, add }) {
    if (names.length >= 2 && (lower.includes(" vs ") || lower.includes("compare") || lower.includes("comparison"))) add(`Compare ${names[0]} and ${names[1]} in simpler terms`);
    if (names.length >= 1 && lower.includes("recommended")) add(`Why was ${names[0]} selected?`);
    if (names.length >= 1 && lower.includes("recommended")) add(`What risks should I check before assigning ${names[0]}?`);
    if (lower.includes("support rationale") && names.length >= 2) add(`Why is ${names[1]} needed as support?`);
    if (lower.includes("plain-english rationale") || lower.includes("what factors went into this")) add("Explain the assignment rationale in simpler terms");
    if (lower.includes("pto") || lower.includes("missing date") || lower.includes("availability")) add("Explain the PTO and availability impact");
    if (lower.includes("market") || lower.includes("multi-market")) add("What changes if the market is California only?");
    if (lower.includes("complexity level") || lower.includes("level 3") || lower.includes("level 4") || lower.includes("level 5")) add("Explain the complexity level in simple terms");
    if (lower.includes("response item") || lower.includes("question mark")) add("Explain response-item count");
    if (lower.includes("risk") || lower.includes("compliance") || lower.includes("rate")) add("What should I validate before final assignment?");
    if (lower.includes("excluded")) add("Show excluded scoring inputs");
    add("Score complexity (1-5)");
    add("Flag risks and red flags");
    add("Summarize the content");
    add("Recommend a Proposal Consultant for this RFP");
  },

  renderResultCard(text, { message, canAct, onPromptClick, onApproveAssignment, onOpenIntakeRules }) {
    const snapshot = parseIntakeSnapshot(text);
    return snapshot ? (
      <IntakeResultCard
        snapshot={snapshot}
        decision={message.assignmentDecision}
        canAct={canAct}
        onPromptClick={onPromptClick}
        onApprove={(snap) => onApproveAssignment?.(message.id, snap)}
        onOpenRules={onOpenIntakeRules}
      />
    ) : null;
  },
};
