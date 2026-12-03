/**
 * IntakeRuleManager.js
 * Deterministic rule editor modal + natural-language chat rule parser for Intake & Assignment.
 */

import {
  DEFAULT_INTAKE_RULE_CONFIG,
  normalizeIntakeRuleConfig,
} from "./ruleConfig.js";
import { getActiveRoutes, normalizeCapsuleLabel } from "./routingData.js";
import { getRosterCapsules } from "./referenceData.js";
import { useEscapeKey } from "../components/useEscapeKey.js";

export const INTAKE_RULE_MARKETS = [
  "California",
  "Colorado",
  "Hawaii",
  "Mid-Atlantic",
  "Northwest",
  "Washington",
];

// Markets with a capsule route in the active (live or sample) routing table, plus any saved overrides.
export function getIntakeRuleMarkets(config = null) {
  const routed = getActiveRoutes().filter((route) => route.handling === "standard" && route.capsule).map((route) => route.market);
  const saved = Object.keys(normalizeIntakeRuleConfig(config || DEFAULT_INTAKE_RULE_CONFIG).assignment.marketCapsuleOverrides);
  return [...new Set([...routed, ...INTAKE_RULE_MARKETS, ...saved])];
}

export function getCapsuleOptions(config = null) {
  const saved = Object.values(config?.assignment?.marketCapsuleOverrides || {}).filter((value) => value && value !== "auto");
  const routed = getActiveRoutes().map((route) => route.capsule).filter(Boolean);
  return [...new Set([...getRosterCapsules(), ...routed, ...saved])].sort();
}

const cloneRuleConfig = (config) =>
  JSON.parse(JSON.stringify(normalizeIntakeRuleConfig(config || DEFAULT_INTAKE_RULE_CONFIG)));

const parseRuleNumber = (value = "") => {
  const match = String(value || "").match(/-?\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : null;
};

const parseWeightValue = (raw = "") => {
  const match = String(raw || "").match(/(\d+(?:\.\d+)?)(\s*%?)/);
  if (!match) return null;
  const numeric = Number(match[1]);
  if (!Number.isFinite(numeric)) return null;
  return match[2].includes("%") || numeric > 1 ? numeric / 100 : numeric;
};

export const formatIntakeRuleSnapshot = (config) => {
  const cfg = normalizeIntakeRuleConfig(config || DEFAULT_INTAKE_RULE_CONFIG);
  return [
    "Current intake rules:",
    `- Complexity weights: content ${cfg.complexity.weights.content.toFixed(2)}, volume ${cfg.complexity.weights.volume.toFixed(2)}, opportunity ${cfg.complexity.weights.opportunity.toFixed(2)}, additional ${cfg.complexity.weights.additional.toFixed(2)}`,
    `- Volume thresholds: L1 <= ${cfg.complexity.volumeThresholds[0]}, L2 <= ${cfg.complexity.volumeThresholds[1]}, L3 <= ${cfg.complexity.volumeThresholds[2]}, L4 <= ${cfg.complexity.volumeThresholds[3]}`,
    `- Risk: compliance hits >= ${cfg.risk.complianceHitsMedium}, senior review min complexity ${cfg.risk.seniorReviewMinLevel}`,
    `- Assignment: support min complexity ${cfg.assignment.supportMinComplexityLevel}, support min response items ${cfg.assignment.supportMinQuestionVolume}, multi-market support ${cfg.assignment.supportOnMultiMarket ? "on" : "off"}`,
  ].join("\n");
};

export const tryApplyIntakeRuleEditFromChat = (text, currentConfig) => {
  const message = String(text || "").trim();
  if (!message) return { handled: false };

  const normalizedCurrent = normalizeIntakeRuleConfig(currentConfig || DEFAULT_INTAKE_RULE_CONFIG);
  const lower = message.toLowerCase();

  const looksLikeRuleIntent =
    /^\/rules\b/.test(lower) ||
    (/(rule|rules|threshold|weight|capsule|multi\s*-?\s*market|support|compliance|senior review|assignment)/.test(lower) &&
      /(set|change|update|adjust|increase|decrease|raise|lower|make|turn|enable|disable|reset|default|override|show|list)/.test(lower));

  if (!looksLikeRuleIntent) return { handled: false };

  const wantsStatus =
    /(^\/rules\s+(show|list|status|current)\b)/.test(lower) ||
    /\b(show|list)\b.*\b(rule|rules)\b/.test(lower) ||
    /\bcurrent\b.*\b(rule|rules|thresholds|weights)\b/.test(lower);

  if (wantsStatus) {
    return {
      handled: true,
      applied: false,
      reply: formatIntakeRuleSnapshot(normalizedCurrent),
    };
  }

  const wantsReset =
    /^\/rules\s+reset\b/.test(lower) ||
    /\b(reset|revert|restore)\b.*\b(rule|rules)\b/.test(lower) ||
    /\bdefault\b.*\b(rule|rules|thresholds|weights)\b/.test(lower);

  if (wantsReset) {
    return {
      handled: true,
      applied: true,
      nextConfig: normalizeIntakeRuleConfig(DEFAULT_INTAKE_RULE_CONFIG),
      changeLines: ["- Reset all intake rules to defaults."],
      reply: "Applied. Intake rules are reset to defaults.",
    };
  }

  const next = cloneRuleConfig(normalizedCurrent);
  const changeLines = [];
  const addChange = (label, beforeValue, afterValue) => {
    if (beforeValue === afterValue) return;
    changeLines.push(`- ${label}: ${beforeValue} -> ${afterValue}`);
  };

  const captureNumber = (patterns = []) => {
    for (const pattern of patterns) {
      const match = lower.match(pattern);
      if (match) {
        const parsed = parseRuleNumber(match[1]);
        if (parsed !== null) return parsed;
      }
    }
    return null;
  };

  const supportMinQuestionExplicit = captureNumber([
    /support(?:\s+min)?\s+(?:question|response)\s*(?:items?|volume)?(?:\s+threshold)?\s*(?:to|=|as)?\s*(-?\d+(?:\.\d+)?)/,
    /support(?:\s+threshold)?\s*(?:to|=|as)\s*(-?\d+(?:\.\d+)?)/,
  ]);
  if (supportMinQuestionExplicit !== null) {
    const before = next.assignment.supportMinQuestionVolume;
    next.assignment.supportMinQuestionVolume = Math.round(supportMinQuestionExplicit);
    addChange("Support min response items", before, next.assignment.supportMinQuestionVolume);
  } else if (/support/.test(lower) && /(response|question)/.test(lower) && /(stricter|higher|increase|raise)/.test(lower)) {
    const before = next.assignment.supportMinQuestionVolume;
    next.assignment.supportMinQuestionVolume = before + 10;
    addChange("Support min response items", before, next.assignment.supportMinQuestionVolume);
  } else if (/support/.test(lower) && /(response|question)/.test(lower) && /(looser|lower|decrease|reduce)/.test(lower)) {
    const before = next.assignment.supportMinQuestionVolume;
    next.assignment.supportMinQuestionVolume = before - 10;
    addChange("Support min response items", before, next.assignment.supportMinQuestionVolume);
  }

  const supportMinComplexity = captureNumber([
    /support(?:\s+min)?\s+complexity(?:\s+level)?\s*(?:to|=|as)?\s*(-?\d+(?:\.\d+)?)/,
    /min(?:imum)?\s+complexity(?:\s+level)?\s+for\s+support\s*(?:to|=|as)?\s*(-?\d+(?:\.\d+)?)/,
  ]);
  if (supportMinComplexity !== null) {
    const before = next.assignment.supportMinComplexityLevel;
    next.assignment.supportMinComplexityLevel = Math.round(supportMinComplexity);
    addChange("Support min complexity", before, next.assignment.supportMinComplexityLevel);
  }

  const complianceHits = captureNumber([
    /compliance(?:\s+heavy)?(?:\s+trigger)?\s+hits\s*(?:to|=|as)?\s*(-?\d+(?:\.\d+)?)/,
    /compliance(?:\s+risk)?\s+threshold\s*(?:to|=|as)?\s*(-?\d+(?:\.\d+)?)/,
  ]);
  if (complianceHits !== null) {
    const before = next.risk.complianceHitsMedium;
    next.risk.complianceHitsMedium = Math.round(complianceHits);
    addChange("Compliance-heavy trigger hits", before, next.risk.complianceHitsMedium);
  } else if (/compliance/.test(lower) && /sensitivity/.test(lower) && /(reduce|lower|less)/.test(lower)) {
    const before = next.risk.complianceHitsMedium;
    next.risk.complianceHitsMedium = before + 2;
    addChange("Compliance-heavy trigger hits", before, next.risk.complianceHitsMedium);
  } else if (/compliance/.test(lower) && /sensitivity/.test(lower) && /(increase|higher|more)/.test(lower)) {
    const before = next.risk.complianceHitsMedium;
    next.risk.complianceHitsMedium = before - 2;
    addChange("Compliance-heavy trigger hits", before, next.risk.complianceHitsMedium);
  }

  const seniorReviewMin = captureNumber([
    /senior\s+review(?:\s+min)?(?:\s+complexity|\s+level)?\s*(?:to|=|as)?\s*(-?\d+(?:\.\d+)?)/,
    /senior\s+review\s+threshold\s*(?:to|=|as)?\s*(-?\d+(?:\.\d+)?)/,
  ]);
  if (seniorReviewMin !== null) {
    const before = next.risk.seniorReviewMinLevel;
    next.risk.seniorReviewMinLevel = Math.round(seniorReviewMin);
    addChange("Senior review min complexity", before, next.risk.seniorReviewMinLevel);
  }

  if (/multi\s*-?\s*market/.test(lower)) {
    const before = next.assignment.supportOnMultiMarket;
    if (/(disable|off|false|without|do\s+not|don't)/.test(lower)) {
      next.assignment.supportOnMultiMarket = false;
    } else if (/(enable|on|true|require|with)/.test(lower)) {
      next.assignment.supportOnMultiMarket = true;
    }
    addChange("Multi-market support requirement", before ? "on" : "off", next.assignment.supportOnMultiMarket ? "on" : "off");
  }

  const weightFields = {
    content: "Content weight",
    volume: "Volume weight",
    opportunity: "Opportunity weight",
    additional: "Additional factors weight",
  };
  Object.entries(weightFields).forEach(([key, label]) => {
    const regex = new RegExp(`${key}\\s*(?:weight)?\\s*(?:to|=|as)?\\s*(-?\\d+(?:\\.\\d+)?\\s*%?)`, "i");
    const match = message.match(regex);
    if (!match) return;
    const parsed = parseWeightValue(match[1]);
    if (parsed === null) return;
    const before = next.complexity.weights[key];
    next.complexity.weights[key] = parsed;
    addChange(label, before.toFixed(2), parsed.toFixed(2));
  });

  Array.from(message.matchAll(/level\s*([1-4])\s*(?:upper\s*bound|max|threshold)\s*(?:to|=|as)?\s*(-?\d+(?:\.\d+)?)/gi)).forEach((match) => {
    const level = Math.max(1, Math.min(4, Number(match[1]))) - 1;
    const parsed = parseRuleNumber(match[2]);
    if (parsed === null) return;
    const before = next.complexity.volumeThresholds[level];
    next.complexity.volumeThresholds[level] = Math.round(parsed);
    addChange(`Level ${level + 1} upper bound`, before, next.complexity.volumeThresholds[level]);
  });

  getIntakeRuleMarkets(next).forEach((market) => {
    const regex = new RegExp(`${market.toLowerCase().replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}[^\\n,.]{0,30}(capsule\\s*(?:iii|ii|iv|v|i|[1-5])\\b|auto|default|\\b(?:iii|ii|i|[1-3])\\b)`, "i");
    const match = lower.match(regex);
    if (!match) return;
    const token = match[1].trim();
    const nextValue = /^(auto|default)$/.test(token) ? "auto" : normalizeCapsuleLabel(token);
    const before = next.assignment.marketCapsuleOverrides[market] || "auto";
    next.assignment.marketCapsuleOverrides[market] = nextValue;
    addChange(`${market} capsule override`, before, nextValue);
  });

  const normalizedNext = normalizeIntakeRuleConfig(next);
  const didChange = JSON.stringify(normalizedNext) !== JSON.stringify(normalizedCurrent);
  if (!didChange) {
    return {
      handled: true,
      applied: false,
      reply: [
        "I could not map that request to a supported intake rule update.",
        "Try examples:",
        "- `Set support min response items to 75`",
        "- `Increase volume weight to 40% and lower content weight to 30%`",
        "- `Set California to Capsule II`",
        "- `/rules show`",
      ].join("\n"),
    };
  }

  return {
    handled: true,
    applied: true,
    nextConfig: normalizedNext,
    changeLines,
    reply: [
      "Parsed intake rule updates:",
      ...(changeLines.length ? changeLines : ["- Updated rule configuration."]),
    ].join("\n"),
  };
};

export function IntakeRuleManagerModal({
  open,
  draftConfig,
  onChange,
  onReset,
  onCancel,
  onSave,
}) {
  useEscapeKey(open, () => onCancel?.());
  if (!open) return null;

  const update = (path, value) => {
    const next = JSON.parse(JSON.stringify(draftConfig || DEFAULT_INTAKE_RULE_CONFIG));
    let cursor = next;
    for (let i = 0; i < path.length - 1; i += 1) cursor = cursor[path[i]];
    cursor[path[path.length - 1]] = value;
    onChange?.(normalizeIntakeRuleConfig(next));
  };

  const cfg = normalizeIntakeRuleConfig(draftConfig || DEFAULT_INTAKE_RULE_CONFIG);
  const weights = cfg.complexity.weights;
  const thresholds = cfg.complexity.volumeThresholds;

  return (
    <div className="kp-rules-overlay" role="dialog" aria-modal="true" aria-labelledby="intake-rules-title" onClick={onCancel}>
      <div className="kp-rules-modal" onClick={(event) => event.stopPropagation()}>
        <div className="kp-rules-header">
          <div>
            <div id="intake-rules-title" role="heading" aria-level="2" className="kp-rules-title">Intake and Assignment Rule Manager</div>
            <div className="kp-rules-sub">Update deterministic rule settings and reassess directly in chat.</div>
          </div>
          <button className="kp-rules-close" onClick={onCancel}>Close</button>
        </div>

        <div className="kp-rules-body">
          <div className="kp-rules-section">
            <div className="kp-rules-section-title">Complexity Weights</div>
            <div className="kp-rules-grid">
              <div className="kp-rules-field"><label>Content weight</label><input type="number" step="0.01" min="0" max="1" value={weights.content} onChange={(e) => update(["complexity", "weights", "content"], Number(e.target.value || 0))} /></div>
              <div className="kp-rules-field"><label>Volume weight</label><input type="number" step="0.01" min="0" max="1" value={weights.volume} onChange={(e) => update(["complexity", "weights", "volume"], Number(e.target.value || 0))} /></div>
              <div className="kp-rules-field"><label>Opportunity weight</label><input type="number" step="0.01" min="0" max="1" value={weights.opportunity} onChange={(e) => update(["complexity", "weights", "opportunity"], Number(e.target.value || 0))} /></div>
              <div className="kp-rules-field"><label>Additional factors weight</label><input type="number" step="0.01" min="0" max="1" value={weights.additional} onChange={(e) => update(["complexity", "weights", "additional"], Number(e.target.value || 0))} /></div>
            </div>
          </div>

          <div className="kp-rules-section">
            <div className="kp-rules-section-title">Volume Thresholds (Response Items)</div>
            <div className="kp-rules-grid">
              <div className="kp-rules-field"><label>Level 1 upper bound</label><input type="number" min="1" value={thresholds[0]} onChange={(e) => update(["complexity", "volumeThresholds", 0], Number(e.target.value || 1))} /></div>
              <div className="kp-rules-field"><label>Level 2 upper bound</label><input type="number" min="1" value={thresholds[1]} onChange={(e) => update(["complexity", "volumeThresholds", 1], Number(e.target.value || 1))} /></div>
              <div className="kp-rules-field"><label>Level 3 upper bound</label><input type="number" min="1" value={thresholds[2]} onChange={(e) => update(["complexity", "volumeThresholds", 2], Number(e.target.value || 1))} /></div>
              <div className="kp-rules-field"><label>Level 4 upper bound</label><input type="number" min="1" value={thresholds[3]} onChange={(e) => update(["complexity", "volumeThresholds", 3], Number(e.target.value || 1))} /></div>
            </div>
          </div>

          <div className="kp-rules-section">
            <div className="kp-rules-section-title">Risk Thresholds</div>
            <div className="kp-rules-grid">
              <div className="kp-rules-field"><label>Compliance-heavy trigger hits</label><input type="number" min="1" value={cfg.risk.complianceHitsMedium} onChange={(e) => update(["risk", "complianceHitsMedium"], Number(e.target.value || 1))} /></div>
              <div className="kp-rules-field"><label>Senior review min complexity</label><input type="number" min="1" max="5" value={cfg.risk.seniorReviewMinLevel} onChange={(e) => update(["risk", "seniorReviewMinLevel"], Number(e.target.value || 1))} /></div>
            </div>
          </div>

          <div className="kp-rules-section">
            <div className="kp-rules-section-title">Assignment Rules</div>
            <div className="kp-rules-grid">
              <div className="kp-rules-field"><label>Support min complexity</label><input type="number" min="1" max="5" value={cfg.assignment.supportMinComplexityLevel} onChange={(e) => update(["assignment", "supportMinComplexityLevel"], Number(e.target.value || 1))} /></div>
              <div className="kp-rules-field"><label>Support min response items</label><input type="number" min="1" value={cfg.assignment.supportMinQuestionVolume} onChange={(e) => update(["assignment", "supportMinQuestionVolume"], Number(e.target.value || 1))} /></div>
            </div>
            <label className="kp-rules-checkbox">
              <input
                type="checkbox"
                checked={cfg.assignment.supportOnMultiMarket}
                onChange={(e) => update(["assignment", "supportOnMultiMarket"], Boolean(e.target.checked))}
              />
              Require support automatically for multi-market requests
            </label>
          </div>

          <div className="kp-rules-section">
            <div className="kp-rules-section-title">Market Capsule Overrides</div>
            <div className="kp-rules-grid">
              {getIntakeRuleMarkets(cfg).map((market) => (
                <div className="kp-rules-field" key={market}>
                  <label>{market}</label>
                  <select
                    value={cfg.assignment.marketCapsuleOverrides?.[market] || "auto"}
                    onChange={(e) => update(["assignment", "marketCapsuleOverrides", market], e.target.value)}
                  >
                    <option value="auto">Auto (routing rules)</option>
                    {getCapsuleOptions(cfg).map((capsule) => (
                      <option key={capsule} value={capsule}>{capsule}</option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="kp-rules-footer">
          <div className="kp-rules-help">Changes apply to future intake reassessments in this browser after you save.</div>
          <div className="kp-rules-actions">
            <button className="kp-rules-btn-danger" onClick={onReset}>Reset to defaults</button>
            <button className="kp-rules-btn-secondary" onClick={onCancel}>Cancel</button>
            <button className="kp-rules-btn-primary" onClick={onSave}>Save rules</button>
          </div>
        </div>
      </div>
    </div>
  );
}
