// Market → capsule routing used by PC/QA assignment.
//
// DEFAULT_MARKET_ROUTES is a development sample transcribed from the PC
// Assignment Guidelines. In production the backend supplies the live routing
// table (SharePoint workbook sync or a Settings upload) and the app applies it
// with setLiveRoutes(); the sample is only used when no live table is loaded.

export const BUILTIN_MARKET_ALIASES = [
  ["California", /\b(california|kpca|ca large|ca strategic|covered ca)\b/i],
  ["Colorado", /\b(colorado|kpco|\bco\b)\b/i],
  ["Georgia", /\b(georgia|kpga|\bga\b)\b/i],
  ["Hawaii", /\b(hawaii|kphi|\bhi\b)\b/i],
  ["Mid-Atlantic", /\b(mid[- ]atlantic(?: states| region)?|mas|kpmas|maryland|virginia|district of columbia|washington\s*,?\s*d\.?c\.?)\b/i],
  ["Northwest", /\b(northwest|kpnw|oregon|portland)\b/i],
  ["Washington", /\b(washington(?!\s*(?:,?\s*d\.?c\.?|dc\b))|kpwa|\bwa\b)\b/i],
  ["Multi-State", /\b(multi[- ]state|multi[- ]market|multiple markets)\b/i],
  ["National Accounts", /\b(national accounts|\bna\b|kpna)\b/i],
  ["FEHB", /\bfehb|federal employee health benefit/i],
  ["KPOJ", /\bkpoj|kaiser permanente on the job|occupational health|occ health/i]
];

// Roster skill tags that mark a PC/QA as aligned to a market.
const BUILTIN_MARKET_TAGS = {
  California: "ca-large-strategic",
  Colorado: "colorado",
  Georgia: "georgia",
  Hawaii: "hawaii",
  "Mid-Atlantic": "mid-atlantic",
  Northwest: "northwest",
  Washington: "washington",
};

export const ROUTE_HANDLING = ["standard", "huddle", "bob-reference"];
const MAX_ROUTES = 200;

const clean = (value, max = 400) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const slug = (value) => clean(value).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const list = (value) => {
  const items = Array.isArray(value) ? value : String(value ?? "").split(/[;,|\n]/);
  return [...new Set(items.map((item) => clean(item, 120)).filter(Boolean))].slice(0, 30);
};

export function normalizeCapsuleLabel(value) {
  const text = clean(value, 80);
  if (!text) return "";
  const match = text.match(/^(?:capsule\s*)?(i{1,3}|iv|v|[1-5])$/i);
  if (!match) return text;
  const token = match[1].toUpperCase();
  const roman = { 1: "I", 2: "II", 3: "III", 4: "IV", 5: "V" }[token] || token;
  return `Capsule ${roman}`;
}

export function canonicalMarketName(value) {
  const text = clean(value, 120);
  if (!text) return "";
  return BUILTIN_MARKET_ALIASES.find(([, pattern]) => pattern.test(text))?.[0] || text;
}

export function normalizeRoute(raw = {}) {
  const market = canonicalMarketName(raw.market);
  if (!market) return null;
  const handling = ROUTE_HANDLING.includes(raw.handling) ? raw.handling : "standard";
  const original = clean(raw.market, 120);
  const aliases = list(raw.aliases).filter((alias) => alias.toLowerCase() !== market.toLowerCase());
  if (original && original !== market && !aliases.includes(original)) aliases.unshift(original);
  return {
    market,
    capsule: normalizeCapsuleLabel(raw.capsule),
    teamLead: clean(raw.teamLead, 120),
    preferredNames: list(raw.preferredNames),
    handling,
    directorReview: raw.directorReview === true || /^(true|yes|y|1)$/i.test(String(raw.directorReview ?? "")),
    aliases,
    rosterTag: clean(raw.rosterTag, 80) || BUILTIN_MARKET_TAGS[market] || slug(market),
    detail: clean(raw.detail, 600),
  };
}

export const DEFAULT_MARKET_ROUTES = Object.freeze([
  {
    market: "Mid-Atlantic",
    capsule: "Capsule I",
    teamLead: "Melody Dennis",
    preferredNames: ["Eileen Hillman", "Celeste Polster"],
    directorReview: true,
    detail: "PC Assignment Guidelines list Mid-Atlantic States under Eileen Hillman / Celeste Polster and place Mid-Atlantic in Melody Dennis' Capsule I."
  },
  {
    market: "California",
    capsule: "Capsule I",
    teamLead: "Melody Dennis",
    detail: "PC Assignment Guidelines place California Large, California Strategic, and California KPOJ in Melody Dennis' Capsule I."
  },
  {
    market: "Colorado",
    capsule: "Capsule II",
    teamLead: "Keva Peairs",
    preferredNames: ["Cynthia Standley", "Angelique Westfall"],
    directorReview: true,
    detail: "PC Assignment Guidelines list Colorado under Cynthia Standley / Angelique Westfall in Keva Peairs' Capsule II."
  },
  {
    market: "Hawaii",
    capsule: "Capsule II",
    teamLead: "Keva Peairs",
    preferredNames: ["Karen Sela", "Jemalle Hebron"],
    detail: "PC Assignment Guidelines place Hawaii in Keva Peairs' Capsule II."
  },
  {
    market: "Northwest",
    capsule: "Capsule II",
    teamLead: "Keva Peairs",
    preferredNames: ["Joanna Raher", "Suzanne Badillo"],
    detail: "PC Assignment Guidelines list Northwest under Joanna Raher / Suzanne Badillo in Keva Peairs' Capsule II."
  },
  {
    market: "Washington",
    capsule: "Capsule II",
    teamLead: "Keva Peairs",
    preferredNames: ["Bonnie Benson", "Denee Levineau"],
    detail: "PC Assignment Guidelines place Washington in Keva Peairs' Capsule II."
  },
  {
    market: "Georgia",
    capsule: "",
    directorReview: true,
    detail: "Georgia requests at senior-review complexity should be routed to the Director."
  },
  {
    market: "FEHB",
    capsule: "Capsule II",
    teamLead: "Keva Peairs",
    handling: "bob-reference",
    aliases: ["federal employee", "military health"],
    detail: "PC Assignment Guidelines say FEHB/Military Health should refer to BOB assignments; Capsule II owns FEHB routing context."
  },
  {
    market: "Multi-State",
    capsule: "Capsule II",
    teamLead: "Keva Peairs",
    handling: "huddle",
    detail: "PC Assignment Guidelines place Multi-State in Keva Peairs' Capsule II and call for huddle review."
  },
].map(normalizeRoute));

let liveRouting = null;
let matcherCache = null;

export function normalizeRoutes(routes) {
  return (Array.isArray(routes) ? routes : []).slice(0, MAX_ROUTES).map(normalizeRoute).filter(Boolean);
}

// Accepts the backend GET /routing payload. Only a non-empty live table replaces the sample.
export function setLiveRoutes(payload = null) {
  const routes = payload?.custom ? normalizeRoutes(payload.routes) : [];
  liveRouting = routes.length
    ? { routes, source: clean(payload.source, 200) || "custom", updatedAt: payload.updatedAt || null }
    : null;
  matcherCache = null;
  return liveRouting;
}

export function getLiveRouting() {
  return liveRouting;
}

export function routesAreLive() {
  return Boolean(liveRouting);
}

export function getActiveRoutes() {
  return liveRouting?.routes || DEFAULT_MARKET_ROUTES;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function termsPattern(terms) {
  const parts = [...new Set(terms.map((term) => clean(term, 120)).filter(Boolean))]
    .map((term) => escapeRegex(term.toLowerCase()).replace(/[\s-]+/g, "[\\s-]+"));
  return parts.length ? new RegExp(`\\b(?:${parts.join("|")})\\b`, "i") : null;
}

// Built-in aliases always apply; live routes add new market names and any aliases
// the built-in patterns don't already cover.
export function getMarketMatchers() {
  if (matcherCache) return matcherCache;
  const matchers = [...BUILTIN_MARKET_ALIASES];
  if (liveRouting) {
    const extras = new Map();
    for (const route of liveRouting.routes) {
      const builtin = BUILTIN_MARKET_ALIASES.find(([name]) => name === route.market)?.[1];
      const terms = extras.get(route.market) || [];
      if (!builtin) terms.push(route.market);
      terms.push(...route.aliases.filter((alias) => !builtin?.test(alias)));
      if (terms.length) extras.set(route.market, terms);
    }
    for (const [market, terms] of extras) {
      const pattern = termsPattern(terms);
      if (pattern) matchers.push([market, pattern]);
    }
  }
  matcherCache = matchers;
  return matchers;
}

export function getMarketOptions() {
  return [...new Set([...BUILTIN_MARKET_ALIASES.map(([market]) => market), ...getActiveRoutes().map((route) => route.market)])];
}

// Only standard market routes contribute roster market tags; huddle/BOB routes
// (Multi-State, FEHB) are handled by routing and special-handling rules instead.
const standardRoutes = () => getActiveRoutes().filter((route) => route.handling === "standard" && route.rosterTag);

export function marketTagFor(market) {
  return standardRoutes().find((route) => route.market === market)?.rosterTag || BUILTIN_MARKET_TAGS[market] || null;
}

export function getMarketTagSet() {
  return new Set([...Object.values(BUILTIN_MARKET_TAGS), ...standardRoutes().map((route) => route.rosterTag)]);
}
