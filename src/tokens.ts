/**
 * Conservative token estimation without an extra tokenizer dependency.
 * Estimates are explicitly labelled; they are not tokenizer measurements.
 */
export const TOKEN_ESTIMATOR = "chars/4 (estimate, not a tokenizer)";

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

export interface BudgetFitResult {
  text: string;
  estimatedTokens: number;
  truncated: boolean;
  omittedChars: number;
}

/**
 * Trim text to a token budget at a line boundary, appending an explicit
 * omission marker so omitted content remains recoverable.
 */
export function fitTextToBudget(
  text: string,
  budget: number,
  recoveryHint: string,
): BudgetFitResult {
  const fullEstimate = estimateTokens(text);
  if (budget <= 0 || fullEstimate <= budget) {
    return { text, estimatedTokens: fullEstimate, truncated: false, omittedChars: 0 };
  }

  const maxChars = Math.max(0, budget * 4 - recoveryHint.length - 48);
  let cut = text.slice(0, maxChars);
  const lastNewline = cut.lastIndexOf("\n");
  if (lastNewline > maxChars * 0.5) cut = cut.slice(0, lastNewline);
  const omitted = text.length - cut.length;
  const marker = `\n\n... ${omitted} chars omitted (estimated). ${recoveryHint}`;
  const out = cut + marker;
  return {
    text: out,
    estimatedTokens: estimateTokens(out),
    truncated: true,
    omittedChars: omitted,
  };
}

/** Bound an array of rendered items to a budget, returning omitted count. */
export function fitItemsToBudget(
  header: string,
  items: string[],
  footer: (omitted: number) => string,
  budget: number,
): { text: string; omitted: number; estimatedTokens: number; truncated: boolean } {
  const assemble = (n: number) => {
    const omitted = items.length - n;
    const parts = [header, ...items.slice(0, n)];
    if (omitted > 0) parts.push(footer(omitted));
    return parts.join("\n");
  };

  let n = items.length;
  while (n > 0 && estimateTokens(assemble(n)) > budget) n--;
  const text = assemble(n);
  return {
    text,
    omitted: items.length - n,
    estimatedTokens: estimateTokens(text),
    truncated: n < items.length,
  };
}
