import type { Fact } from "./facts.ts";

/**
 * Model output contract. The model writes prose statements; each statement cites
 * fact ids. Evidence policy enforced by validateModelReport:
 *   - Numeric evidence: every numeric expression must match, with the same sign,
 *     currency, unit, percent and magnitude, an expression in the DISPLAY of a cited
 *     TRUSTED fact. Fact labels and untrusted facts (token name/symbol) never count.
 *   - Address evidence: an address must appear in the display or label of a cited trusted fact.
 *   - uncertainties / furtherData: no numeric expressions and no addresses.
 */
export const SECTION_KEYS = ["executiveSummary", "liquidityStructure", "tradingActivity", "riskAndDataQuality", "researchConclusion"] as const;
export type SectionKey = (typeof SECTION_KEYS)[number];

export interface Statement {
  text: string;
  factIds: string[];
}

export interface ModelReport {
  executiveSummary: Statement[];
  liquidityStructure: Statement[];
  tradingActivity: Statement[];
  riskAndDataQuality: Statement[];
  researchConclusion: Statement[];
  /** Open questions; at least one is required. */
  uncertainties: string[];
  /** Data that would improve the analysis. */
  furtherData: string[];
}

export const MAX_STATEMENTS_PER_SECTION = 8;
export const MAX_TEXT = 600;

/** Trading verbs that turn a sentence into advice when directed at the reader. */
const ADVICE_VERB = "(?:buy(?:ing)?|sell(?:ing)?|short(?:ing)?|hold(?:ing)?|accumulat(?:e|ing)|invest(?:ing)?|ape(?:\\s+into|\\s+in)?|aping|dump(?:ing)?|go(?:ing)?\\s+long|take\\s+profits?|taking\\s+profits?)";
/** Market terms that may follow buy/sell as nouns ("buy-side", "sell pressure") without being advice. */
const MARKET_NOUN = "(?:-|side\\b|pressure\\b|orders?\\b|volume\\b|walls?\\b|flows?\\b|liquidity\\b|imbalance\\b|trades?\\b|activity\\b|transactions?\\b|counts?\\b|(?:and|or|&|\\/)\\s*(?:buy|sell)\\b)";

/** Recommendation or execution language the research report must not contain. */
const FORBIDDEN = [
  // Imperative at sentence start: "Buy BONK.", "Sell SOL", "Short WIF.", "Hold BONK." (not "Sell pressure rose").
  new RegExp(`(?:^|[.!?;:]\\s+|\\n)\\s*(?:buy|sell|short|hold|accumulate|dump|ape\\s+into)\\s+(?!${MARKET_NOUN})\\S`, "i"),
  // Advice directed at the reader: "You should buy BONK", "Consider selling SOL", "I recommend holding BONK".
  new RegExp(`\\b(?:you\\s+(?:should|could|might|may|must|ought\\s+to|want\\s+to|need\\s+to)(?:\\s+consider)?|(?:i|we)\\s+(?:would\\s+)?(?:recommend|suggest|advise)|recommend(?:ed)?(?:\\s+to)?|consider|it\\s+(?:is|would\\s+be)\\s+(?:advisable|wise|prudent|best)\\s+to|(?:good|right|best)\\s+time\\s+to|investors\\s+should|traders\\s+should)\\s+(?:\\w+\\s+)?${ADVICE_VERB}\\b(?!\\s*${MARKET_NOUN})`, "i"),
  /\b(buy|sell|short|long)\s+(now|it|this|the token)\b/i,
  /\b(strong|clear)\s+(buy|sell)\b/i,
  /\b(we|i)\s+recommend\s+(buying|selling|investing|entering|exiting)\b/i,
  /\b(investment|financial)\s+advice\b(?!\s*(is not|isn't))/i,
  /\bprice\s+target\b/i,
  /\bguaranteed?\b/i,
  /\b(safe|risk-free)\s+to\s+(buy|trade|invest)\b/i,
];
const URL_RE = /\bhttps?:\/\/|\bwww\./i;
const NUM_RE = /\d[\d,]*(?:\.\d+)?/g;
/**
 * A complete numeric expression: optional sign/approximation, optional currency, the number,
 * optional suffix (percent, magnitude letter, multiplier, unit or ticker). Two expressions
 * match only if every part matches, so "$92,295" does not authorise "-$92,295", "92,295 SOL",
 * "92,295%" or "$92,295k". The lookbehind keeps digits inside words out; any digit left over
 * after extraction is rejected separately. Case-sensitive on purpose: only ALL-CAPS words
 * after a number are read as tickers ("92,295 SOL"), so prose ("7 days") is not a unit.
 */
const EXPR_RE =
  /(?<![\w.])([-+\u2212~\u2248<>\u2264\u2265]\s?)?([$\u20ac\u00a3\u00a5\u25ce]\s?)?([-+\u2212])?(\d[\d,]*(?:\.\d+)?)(?:(%|\u2030)|(bn|BN|Bn|mm|MM|[kKmMbB])(?![A-Za-z])|([xX\u00d7])(?![A-Za-z])|\s?(tokens?|dollars?|usdc|usdt|usd|sol|bps|basis\s+points?|percentage\s+points?|pp|times)\b|\s?([A-Z]{2,10})\b)?/gu;
/** Qualifiers that change an exact value into an estimate or bound ("about $92,295", "over 46.3%"). */
const QUALIFIER_RE =
  /\b(?:about|approximately|approx\.?|roughly|nearly|around|almost|circa|over|under|above|below|more\s+than|less\s+than|fewer\s+than|at\s+least|at\s+most|up\s+to|upwards\s+of|in\s+excess\s+of|close\s+to)\s+[-+\u2212~$\u20ac\u00a3\u00a5\u25ce]?\d/i;
/** Upper-case words after a number that are not units (e.g. "$733,340 TVL"). */
const NOT_A_UNIT = new Set(["TVL", "HHI", "AMM", "DEX", "LP"]);
/** Base58 Solana addresses (mints, pools): identifiers, not numbers. */
const ADDRESS_RE = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g;
/**
 * Fixed domain vocabulary whose digits are not data: "24h", "top-1", "1/HHI".
 * This replaces authorising numbers from fact labels (labels are not evidence).
 */
const VOCAB_RE = /\b24h\b|\b24-hour\b|\b24 hours\b|\btop-1\b|\btop 1\b|\b1\/HHI\b/gi;
/**
 * Spelled-out quantities are not checkable against facts and are rejected.
 * Known limit: "one"/"single" are allowed as ordinary words; ordinals ("first") too.
 */
const NUMBER_WORD_RE =
  /\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundreds?|thousands?|millions?|billions?|trillions?|dozens?|half|halves|quarters?|twice|thrice|double[ds]?|triple[ds]?|quadruple[ds]?|percent|per cent|\w+fold)\b/i;
/**
 * Fractions written as words: "one-third", "a third of", "two-thirds", "a fifth". Ordinals stay
 * allowed: "third-largest pool", "the third pool", "first pool" (no article/count before the
 * ordinal, or a hyphenated ordinal compound after it).
 */
const FRACTION_WORD_RE =
  /\b(?:a|an|one|two|three|four|five|six|seven|eight|nine)[\s-]+(?:thirds?|fourths?|fifths?|sixths?|sevenths?|eighths?|ninths?|tenths?)\b(?!-)/i;

/** Numbers in a string, normalised (commas removed, trailing zeros trimmed). */
export function numbersIn(s: string): string[] {
  return (s.match(NUM_RE) ?? []).map(normNum);
}

/** Addresses in a string. */
export const addressesIn = (s: string): string[] => s.match(ADDRESS_RE) ?? [];

/** Canonical form of each numeric expression in `s` (addresses and fixed vocabulary removed first). */
export function numericExpressions(s: string): { expressions: string[]; leftoverDigits: boolean } {
  const cleaned = s.replace(ADDRESS_RE, " ").replace(VOCAB_RE, " ");
  const expressions: string[] = [];
  const rest = cleaned.replace(EXPR_RE, (_m, pre, cur, sign, num, pct, mag, mult, unit, ticker) => {
    const p = (pre ?? "").trim().replace("\u2212", "-");
    const c = (cur ?? "").trim();
    const sg = (sign ?? "").replace("\u2212", "-");
    let suffix = "";
    if (pct) suffix = pct;
    else if (mag) suffix = mag.toLowerCase();
    else if (mult) suffix = "x";
    else if (unit) suffix = ` ${unit.toLowerCase().replace(/\s+/g, " ")}`;
    else if (ticker && !NOT_A_UNIT.has(ticker)) suffix = ` ${ticker}`;
    expressions.push(`${p}${c}${sg}${normNum(num)}${suffix}`);
    // Keep a non-unit trailing word in the text so it is not mistaken for leftover digits.
    return ticker && NOT_A_UNIT.has(ticker) ? ` ${ticker}` : " ";
  });
  return { expressions, leftoverDigits: /\d/.test(rest) };
}

/** Numeric expressions in model text that need evidence (canonical forms). */
export function claimedNumbers(text: string): string[] {
  return numericExpressions(text).expressions;
}
function normNum(n: string): string {
  let x = n.replace(/,/g, "");
  if (x.includes(".")) x = x.replace(/0+$/, "").replace(/\.$/, "");
  return x;
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  report: ModelReport | null;
}

/** Extract a JSON object from model text: strips <think> blocks and ``` fences. */
export function extractJson(text: string | null): unknown {
  if (!text) throw new Error("empty model output");
  let t = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) t = fence[1]!.trim();
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("no JSON object in model output");
  return JSON.parse(t.slice(a, b + 1));
}

export function validateModelReport(raw: unknown, facts: Fact[]): ValidationResult {
  const errors: string[] = [];
  const byId = new Map(facts.map((f) => [f.id, f]));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, errors: ["output is not a JSON object"], report: null };
  const o = raw as Record<string, unknown>;

  const checkText = (where: string, text: string, cited: Fact[]) => {
    if (text.length > MAX_TEXT) errors.push(`${where}: text longer than ${MAX_TEXT} chars`);
    if (URL_RE.test(text)) errors.push(`${where}: contains a URL`);
    for (const re of FORBIDDEN) if (re.test(text)) errors.push(`${where}: recommendation/execution language (${re.source})`);
    const word = text.match(NUMBER_WORD_RE) ?? text.match(FRACTION_WORD_RE);
    if (word) errors.push(`${where}: spelled-out quantity "${word[0]}"; copy digits from a cited fact display instead`);
    // Only trusted facts authorise numbers, only through their display, and only as the same
    // complete expression (never labels, never untrusted text such as a token name "BONK $999,999,999").
    const trusted = cited.filter((f) => !f.untrusted);
    const allowedExpr = new Set(trusted.flatMap((f) => numericExpressions(f.display).expressions));
    const claimed = numericExpressions(text);
    for (const e of claimed.expressions) {
      if (!allowedExpr.has(e)) errors.push(`${where}: numeric expression "${e}" is not in the display of any cited trusted fact`);
    }
    if (claimed.leftoverDigits) errors.push(`${where}: digits outside a recognised numeric expression`);
    const q = text.replace(ADDRESS_RE, " ").replace(VOCAB_RE, " ").match(QUALIFIER_RE);
    if (q) errors.push(`${where}: qualifier "${q[0]}" changes an exact fact value; quote the display as is`);
    // Addresses must come from a cited trusted fact (display or label); others are invented identifiers.
    const allowedAddr = new Set(trusted.flatMap((f) => [...addressesIn(f.display), ...addressesIn(f.label)]));
    for (const a of addressesIn(text)) {
      if (!allowedAddr.has(a)) errors.push(`${where}: address "${a}" is not in any cited trusted fact`);
    }
  };

  const out: Partial<ModelReport> = {};
  for (const key of SECTION_KEYS) {
    const v = o[key];
    if (!Array.isArray(v) || v.length === 0) {
      errors.push(`${key}: must be a non-empty array of statements`);
      continue;
    }
    if (v.length > MAX_STATEMENTS_PER_SECTION) errors.push(`${key}: more than ${MAX_STATEMENTS_PER_SECTION} statements`);
    const stmts: Statement[] = [];
    v.slice(0, MAX_STATEMENTS_PER_SECTION).forEach((s: any, i: number) => {
      const where = `${key}[${i}]`;
      if (!s || typeof s.text !== "string" || !Array.isArray(s.factIds) || !s.factIds.every((x: unknown) => typeof x === "string")) {
        errors.push(`${where}: must be {text: string, factIds: string[]}`);
        return;
      }
      const unknown = s.factIds.filter((id: string) => !byId.has(id));
      if (unknown.length) errors.push(`${where}: unknown fact id(s) ${unknown.join(", ")}`);
      const cited = s.factIds.map((id: string) => byId.get(id)).filter(Boolean) as Fact[];
      if (claimedNumbers(s.text).length > 0 && cited.length === 0) errors.push(`${where}: has numbers but cites no fact`);
      checkText(where, s.text, cited);
      stmts.push({ text: s.text, factIds: s.factIds });
    });
    out[key] = stmts;
  }
  for (const key of ["uncertainties", "furtherData"] as const) {
    const v = o[key];
    if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
      errors.push(`${key}: must be an array of strings`);
      continue;
    }
    if (key === "uncertainties" && v.length === 0) errors.push("uncertainties: at least one is required");
    // Free-text lists cite no fact ids, so nothing authorises a number or address in them.
    v.forEach((x: string, i: number) => checkText(`${key}[${i}]`, x, []));
    out[key] = v;
  }
  return errors.length ? { ok: false, errors, report: null } : { ok: true, errors: [], report: out as ModelReport };
}
