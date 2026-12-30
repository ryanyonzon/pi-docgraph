import type { BudgetMode, BudgetReport } from "./types.js";

/**
 * Conservative token estimation without an extra tokenizer dependency.
 * Estimates are explicitly labelled; they are not tokenizer measurements.
 */
export const TOKEN_ESTIMATOR = "chars/4 (estimate, not a tokenizer)";

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

export function normalizeBudgetMode(value: unknown, fallback: BudgetMode = "soft"): BudgetMode {
  return value === "hard" || value === "soft" ? value : fallback;
}

export interface BudgetReportInput {
  requestedBudget: number;
  estimatedTokens: number;
  budgetMode: BudgetMode;
  truncated: boolean;
  omitted?: number;
  omittedChars?: number;
  contentPreserved?: boolean;
  recoverable?: boolean;
  recovery?: string;
}

/** Build explicit budget accounting metadata. Counts are estimates, never tokenizer measurements. */
export function createBudgetReport(input: BudgetReportInput): BudgetReport {
  const omitted = input.omitted ?? 0;
  const omittedChars = input.omittedChars ?? 0;
  const overBudget = input.estimatedTokens > input.requestedBudget;
  const contentPreserved =
    input.contentPreserved ?? (!input.truncated && omitted === 0 && omittedChars === 0);
  const recoverable =
    input.recoverable ?? (input.truncated || omitted > 0 || omittedChars > 0 || overBudget);
  const report: BudgetReport = {
    requestedBudget: input.requestedBudget,
    estimatedTokens: input.estimatedTokens,
    estimator: TOKEN_ESTIMATOR,
    budgetMode: input.budgetMode,
    overBudget,
    contentPreserved,
    truncated: input.truncated,
    omitted,
    omittedChars,
    recoverable,
  };
  if (input.recovery && recoverable) report.recovery = input.recovery;
  return report;
}

export interface BudgetFitResult {
  text: string;
  estimatedTokens: number;
  truncated: boolean;
  omittedChars: number;
}

export interface FitTextOptions {
  /**
   * Leading generated framing characters in the text (for example a document
   * header). Excluded from omitted source character accounting.
   */
  prefixChars?: number;
  /**
   * Trailing generated framing characters in the text (for example an omission
   * or navigation footer). Excluded from omitted source character accounting.
   */
  suffixChars?: number;
}

function clampChars(value: number | undefined, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(Math.floor(value), max));
}

/**
 * Trim text to a token budget at a line boundary, appending an explicit
 * omission marker so omitted content remains recoverable. The returned text
 * is guaranteed to fit the requested budget whenever a minimal marker fits.
 *
 * `omittedChars` counts omitted source/content characters, excluding generated
 * framing specified via `options`.
 */
export function fitTextToBudget(
  text: string,
  budget: number,
  recoveryHint: string,
  options: FitTextOptions = {},
): BudgetFitResult {
  const prefixChars = clampChars(options.prefixChars, text.length);
  const suffixChars = clampChars(options.suffixChars, text.length - prefixChars);
  const sourceStart = prefixChars;
  const sourceEnd = text.length - suffixChars;
  const sourceLen = Math.max(0, sourceEnd - sourceStart);
  const omittedSourceFor = (cutLen: number): number => {
    if (sourceLen === 0) return 0;
    const keptSource = Math.max(0, Math.min(cutLen, sourceEnd) - sourceStart);
    return sourceLen - keptSource;
  };

  const fullEstimate = estimateTokens(text);
  if (fullEstimate <= budget) {
    return { text, estimatedTokens: fullEstimate, truncated: false, omittedChars: 0 };
  }
  if (budget <= 0) {
    return {
      text: "",
      estimatedTokens: 0,
      truncated: text.length > 0,
      omittedChars: sourceLen,
    };
  }

  const marker = (cutLen: number, hint: string): string => {
    const suffix = hint.trim() ? ` ${hint.trim()}` : "";
    const omittedSource = omittedSourceFor(cutLen);
    const totalOmitted = text.length - cutLen;
    const detail =
      omittedSource > 0
        ? `${omittedSource} chars omitted`
        : `${totalOmitted} chars omitted from response`;
    return `\n\n... ${detail} (estimated).${suffix}`;
  };
  const assemble = (cutLen: number, hint: string) =>
    text.slice(0, cutLen) + marker(cutLen, hint);
  const fits = (cutLen: number, hint: string) =>
    estimateTokens(assemble(cutLen, hint)) <= budget;

  let hint = recoveryHint;
  let markerFits = fits(0, hint);
  if (!markerFits) {
    const shortHint = "Use a larger budget or narrower request.";
    if (fits(0, shortHint)) {
      hint = shortHint;
      markerFits = true;
    } else if (fits(0, "")) {
      hint = "";
      markerFits = true;
    }
  }

  if (!markerFits) {
    // The budget is smaller than a full omission notice. Keep a minimal
    // marker while still respecting the hard estimate.
    const minimal = budget >= 1 ? "\u2026" : "";
    return {
      text: minimal,
      estimatedTokens: estimateTokens(minimal),
      truncated: true,
      omittedChars: sourceLen,
    };
  }

  // Only keep source/framing up to the end of the source region; generated
  // trailing framing is dropped when trimming rather than partially emitted.
  let low = 0;
  let high = sourceEnd;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid, hint)) low = mid;
    else high = mid - 1;
  }
  let cutLen = low;
  while (cutLen > 0 && !fits(cutLen, hint)) cutLen--;
  const lastNewline = text.lastIndexOf("\n", Math.max(0, cutLen - 1));
  if (lastNewline > cutLen * 0.5 && lastNewline < cutLen && fits(lastNewline, hint)) {
    cutLen = lastNewline;
  }
  // Never split a UTF-16 surrogate pair at the truncation boundary.
  if (
    cutLen > 0 &&
    cutLen < text.length &&
    text.charCodeAt(cutLen - 1) >= 0xd800 &&
    text.charCodeAt(cutLen - 1) <= 0xdbff &&
    text.charCodeAt(cutLen) >= 0xdc00 &&
    text.charCodeAt(cutLen) <= 0xdfff
  ) {
    cutLen--;
    while (cutLen > 0 && !fits(cutLen, hint)) cutLen--;
  }
  const out = assemble(cutLen, hint);
  return {
    text: out,
    estimatedTokens: estimateTokens(out),
    truncated: true,
    omittedChars: omittedSourceFor(cutLen),
  };
}

/** Bound an array of rendered items to a budget, returning omitted count. */
export function fitItemsToBudget(
  header: string,
  items: string[],
  footer: (omitted: number) => string,
  budget: number,
  completeSuffix = "",
  itemChars?: number[],
): {
  text: string;
  omitted: number;
  estimatedTokens: number;
  truncated: boolean;
  omittedChars: number;
} {
  const assemble = (n: number) => {
    const omitted = items.length - n;
    const parts = [header, ...items.slice(0, n)];
    if (omitted > 0) parts.push(footer(omitted));
    else if (completeSuffix) parts.push(completeSuffix);
    return parts.join("\n");
  };
  const omittedItemChars = (n: number): number => {
    if (!itemChars) return 0;
    let total = 0;
    for (let i = n; i < items.length; i++) total += itemChars[i] ?? 0;
    return total;
  };

  let n = items.length;
  while (n > 0 && estimateTokens(assemble(n)) > budget) n--;
  let text = assemble(n);
  if (estimateTokens(text) <= budget) {
    return {
      text,
      omitted: items.length - n,
      estimatedTokens: estimateTokens(text),
      truncated: n < items.length,
      omittedChars: itemChars ? omittedItemChars(n) : 0,
    };
  }

  // Header/omission footer alone exceed the budget: truncate at a recoverable
  // boundary and keep the result inside the hard estimate.
  const fitted = fitTextToBudget(
    text,
    budget,
    "Use a larger budget or narrower scope for complete content.",
    { prefixChars: text.length },
  );
  return {
    text: fitted.text,
    omitted: items.length - n,
    estimatedTokens: fitted.estimatedTokens,
    truncated: true,
    omittedChars: itemChars ? omittedItemChars(n) : fitted.omittedChars,
  };
}

export interface FinalResponseBudgetResult {
  text: string;
  estimatedTokens: number;
  truncated: boolean;
  overBudget: boolean;
}

/**
 * Central final-response enforcement for generated/fallback messages. Hard mode
 * trims the message so the complete returned text stays within the estimate.
 */
export function enforceFinalBudget(
  text: string,
  budget: number,
  budgetMode: BudgetMode,
  recovery: string,
): FinalResponseBudgetResult {
  if (budgetMode === "hard" && estimateTokens(text) > budget) {
    const fitted = fitTextToBudget(text, budget, recovery, {
      prefixChars: text.length,
    });
    return {
      text: fitted.text,
      estimatedTokens: fitted.estimatedTokens,
      truncated: true,
      overBudget: fitted.estimatedTokens > budget,
    };
  }
  const estimatedTokens = estimateTokens(text);
  return {
    text,
    estimatedTokens,
    truncated: false,
    overBudget: estimatedTokens > budget,
  };
}
