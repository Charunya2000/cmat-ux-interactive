import { normalizeCapsuleLabel } from "./routingData.js";

export const INTAKE_RULE_CONFIG_STORAGE_KEY = "cmat_intake_rule_config_v1";

export const DEFAULT_INTAKE_RULE_CONFIG = {
  complexity: {
    volumeThresholds: [25, 50, 100, 200],
    weights: {
      content: 0.4,
      volume: 0.3,
      opportunity: 0.2,
      additional: 0.1,
    },
  },
  risk: {
    complianceHitsMedium: 8,
    seniorReviewMinLevel: 4,
  },
  assignment: {
    supportMinComplexityLevel: 3,
    supportMinQuestionVolume: 50,
    supportOnMultiMarket: true,
    marketCapsuleOverrides: {
      California: "auto",
      Colorado: "auto",
      Hawaii: "auto",
      "Mid-Atlantic": "auto",
      Northwest: "auto",
      Washington: "auto",
    },
  },
};

const toNumber = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

const MAX_MARKET_OVERRIDES = 100;

const normalizeCapsule = (value = "") => {
  const text = String(value || "").trim();
  if (!text || /^auto$/i.test(text)) return "auto";
  return normalizeCapsuleLabel(text);
};

export function normalizeIntakeRuleConfig(input = {}) {
  const base = DEFAULT_INTAKE_RULE_CONFIG;
  const next = {
    complexity: {
      volumeThresholds: [...base.complexity.volumeThresholds],
      weights: { ...base.complexity.weights },
    },
    risk: { ...base.risk },
    assignment: {
      ...base.assignment,
      marketCapsuleOverrides: { ...base.assignment.marketCapsuleOverrides },
    },
  };

  const thresholds = Array.isArray(input?.complexity?.volumeThresholds)
    ? input.complexity.volumeThresholds.slice(0, 4).map((value, index) => toNumber(value, next.complexity.volumeThresholds[index]))
    : next.complexity.volumeThresholds;
  next.complexity.volumeThresholds = thresholds
    .map((value, index) => clamp(Math.round(value), index === 0 ? 1 : thresholds[index - 1] + 1, 10000));

  const weightsInput = input?.complexity?.weights || {};
  const rawWeights = {
    content: clamp(toNumber(weightsInput.content, next.complexity.weights.content), 0, 1),
    volume: clamp(toNumber(weightsInput.volume, next.complexity.weights.volume), 0, 1),
    opportunity: clamp(toNumber(weightsInput.opportunity, next.complexity.weights.opportunity), 0, 1),
    additional: clamp(toNumber(weightsInput.additional, next.complexity.weights.additional), 0, 1),
  };
  const weightTotal = Object.values(rawWeights).reduce((sum, value) => sum + value, 0);
  if (weightTotal > 0) {
    next.complexity.weights = {
      content: Number((rawWeights.content / weightTotal).toFixed(4)),
      volume: Number((rawWeights.volume / weightTotal).toFixed(4)),
      opportunity: Number((rawWeights.opportunity / weightTotal).toFixed(4)),
      additional: Number((rawWeights.additional / weightTotal).toFixed(4)),
    };
  }

  next.risk.complianceHitsMedium = clamp(Math.round(toNumber(input?.risk?.complianceHitsMedium, next.risk.complianceHitsMedium)), 1, 100);
  next.risk.seniorReviewMinLevel = clamp(Math.round(toNumber(input?.risk?.seniorReviewMinLevel, next.risk.seniorReviewMinLevel)), 1, 5);

  next.assignment.supportMinComplexityLevel = clamp(
    Math.round(toNumber(input?.assignment?.supportMinComplexityLevel, next.assignment.supportMinComplexityLevel)),
    1,
    5
  );
  next.assignment.supportMinQuestionVolume = clamp(
    Math.round(toNumber(input?.assignment?.supportMinQuestionVolume, next.assignment.supportMinQuestionVolume)),
    1,
    10000
  );
  next.assignment.supportOnMultiMarket = input?.assignment?.supportOnMultiMarket !== false;

  // Live routing tables can add markets, so keep any market key (bounded) rather than only the defaults.
  const marketOverrides = input?.assignment?.marketCapsuleOverrides || {};
  Object.keys(marketOverrides).slice(0, MAX_MARKET_OVERRIDES).forEach((market) => {
    const key = String(market || "").trim().slice(0, 80);
    if (key && !(key in next.assignment.marketCapsuleOverrides)) next.assignment.marketCapsuleOverrides[key] = "auto";
  });
  Object.keys(next.assignment.marketCapsuleOverrides).forEach((market) => {
    next.assignment.marketCapsuleOverrides[market] = normalizeCapsule(marketOverrides[market]);
  });

  return next;
}

export function readStoredIntakeRuleConfig() {
  if (typeof window === "undefined") return normalizeIntakeRuleConfig();
  try {
    const raw = window.localStorage.getItem(INTAKE_RULE_CONFIG_STORAGE_KEY);
    if (!raw) return normalizeIntakeRuleConfig();
    return normalizeIntakeRuleConfig(JSON.parse(raw));
  } catch {
    return normalizeIntakeRuleConfig();
  }
}

export function serializeIntakeRuleConfig(config) {
  return JSON.stringify(normalizeIntakeRuleConfig(config));
}
