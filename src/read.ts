import { loadConfig, resolveBudget, resolveBudgetMode } from "./config.js";
import { analyzeDocument, loadManifestDetailed } from "./documents.js";
import { buildIndex, readIndex } from "./indexer.js";
import { extractSectionBlocks, findSection } from "./markdown.js";
import { isSecretPath, resolveRepoPath, safeReadFileBounded } from "./security.js";
import {
  createBudgetReport,
  estimateTokens,
  fitItemsToBudget,
  fitTextToBudget,
} from "./tokens.js";
import type {
  BudgetMode,
  BudgetReport,
  DocumentRecord,
  VerificationState,
} from "./types.js";

export const READ_MODES = ["summary", "headings", "section", "relevant", "full"] as const;
export type ReadMode = (typeof READ_MODES)[number];

export interface ReadOptions {
  path: string;
  mode?: string;
  section?: string;
  query?: string;
  budget?: number;
  budgetMode?: BudgetMode | string;
}

export interface ReadResult {
  path: string;
  mode: ReadMode | string;
  text: string;
  state: VerificationState | null;
  budget: number;
  requestedBudget: number;
  budgetMode: BudgetMode;
  estimatedTokens: number;
  overBudget: boolean;
  contentPreserved: boolean;
  recoverable: boolean;
  omitted: number;
  omittedChars: number;
  budgetReport: BudgetReport;
  truncated: boolean;
  error?: string;
}

function loadOrBuildIndex(root: string) {
  return readIndex(root) ?? buildIndex(root, { write: false });
}

function ensureDocPath(root: string, rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!/\.(md|mdx|markdown)$/i.test(normalized)) {
    throw new Error("docgraph_read reads documentation files only (.md/.mdx); use read for source files.");
  }
  if (isSecretPath(normalized)) throw new Error("Access denied: secret/credential file.");
  resolveRepoPath(root, normalized);
  return normalized;
}

export function readDocument(root: string, opts: ReadOptions): ReadResult {
  const config = loadConfig(root);
  const budget = resolveBudget(config, opts.budget);
  const budgetMode = resolveBudgetMode(config, opts.budgetMode);

  const finish = (input: {
    path: string;
    mode: ReadMode | string;
    text: string;
    state: VerificationState | null;
    truncated?: boolean;
    omitted?: number;
    omittedChars?: number;
    contentPreserved?: boolean;
    recoverable?: boolean;
    recovery?: string;
    error?: string;
  }): ReadResult => {
    let text = input.text;
    let truncated = input.truncated ?? false;
    const omitted = input.omitted ?? 0;
    let omittedChars = input.omittedChars ?? 0;
    let contentPreserved =
      input.contentPreserved ?? (!truncated && omitted === 0 && omittedChars === 0);
    let recoverable =
      input.recoverable ??
      (truncated || omitted > 0 || omittedChars > 0 || estimateTokens(text) > budget);
    let recovery = input.recovery;

    // Central hard-budget guarantee: every response path, including error and
    // fallback messages, is measured after all formatting and final assembly.
    if (budgetMode === "hard" && estimateTokens(text) > budget) {
      recovery = recovery ?? "Use a larger budget for the complete response.";
      const fitted = fitTextToBudget(text, budget, recovery, {
        prefixChars: text.length,
      });
      text = fitted.text;
      truncated = true;
      contentPreserved = false;
      recoverable = true;
    }
    if (budgetMode === "hard") {
      recoverable = truncated || omitted > 0 || omittedChars > 0;
    }

    const estimatedTokens = estimateTokens(text);
    if (recoverable && !recovery) {
      recovery = "Use a larger budget or narrower request.";
    }
    const report = createBudgetReport({
      requestedBudget: budget,
      estimatedTokens,
      budgetMode,
      truncated,
      omitted,
      omittedChars,
      contentPreserved,
      recoverable,
      ...(recovery ? { recovery } : {}),
    });
    return {
      path: input.path,
      mode: input.mode,
      text,
      state: input.state,
      budget,
      requestedBudget: budget,
      budgetMode,
      estimatedTokens,
      overBudget: report.overBudget,
      contentPreserved: report.contentPreserved,
      recoverable: report.recoverable,
      omitted,
      omittedChars,
      budgetReport: report,
      truncated,
      ...(input.error ? { error: input.error } : {}),
    };
  };

  const mode = (opts.mode ?? "summary") as ReadMode;
  if (!READ_MODES.includes(mode)) {
    return finish({
      path: opts.path,
      mode: opts.mode ?? "",
      text: `Unknown mode: ${opts.mode}. Valid modes: ${READ_MODES.join(", ")}.`,
      state: null,
      contentPreserved: true,
      recoverable: false,
      error: "invalid_mode",
    });
  }

  let path: string;
  try {
    path = ensureDocPath(root, opts.path);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid document path";
    return finish({
      path: opts.path,
      mode,
      text: message,
      state: null,
      contentPreserved: true,
      recoverable: false,
      error: "invalid_path",
    });
  }

  const read = safeReadFileBounded(
    root,
    path,
    config.indexing.maxDocumentBytes,
  );
  if (!read.ok) {
    if (read.reason === "too-large") {
      const text = `Document exceeds maximum supported size (${config.indexing.maxDocumentBytes} bytes): ${path}`;
      return finish({
        path,
        mode,
        text,
        state: null,
        contentPreserved: true,
        recoverable: false,
        error: "too_large",
      });
    }
    const text = `Document not found: ${path}`;
    return finish({
      path,
      mode,
      text,
      state: null,
      contentPreserved: true,
      recoverable: false,
      error: "not_found",
    });
  }
  const raw = read.content;

  const manifestLoad = loadManifestDetailed(root);
  if (manifestLoad.failure && manifestLoad.failure !== "missing") {
    const text = `Docgraph manifest is ${manifestLoad.failure}; run docgraph_sync or docgraph_init to rebuild it.`;
    return finish({
      path,
      mode,
      text,
      state: null,
      contentPreserved: true,
      recoverable: false,
      error: "manifest_unavailable",
    });
  }
  const index = loadOrBuildIndex(root);
  const manifest = manifestLoad.manifest;
  const record: DocumentRecord | null = analyzeDocument(
    root,
    path,
    raw,
    index,
    manifest?.documents[path],
    { maxDocumentBytes: config.indexing.maxDocumentBytes },
  );
  const state = record.verification.state;

  if (mode === "full") {
    const fullEstimate = estimateTokens(raw);
    if (budgetMode === "soft") {
      const over = fullEstimate > budget;
      return finish({
        path,
        mode,
        text: raw,
        state,
        truncated: false,
        contentPreserved: true,
        recoverable: over,
        ...(over
          ? {
              recovery:
                "Complete document preserved; use a larger budget if you need the response to fit.",
            }
          : {}),
      });
    }
    if (fullEstimate <= budget) {
      return finish({
        path,
        mode,
        text: raw,
        state,
        truncated: false,
        contentPreserved: true,
        recoverable: false,
      });
    }
    const recovery = `Use mode="full" with a larger budget or budgetMode="soft" for the complete document.`;
    const fitted = fitTextToBudget(raw, budget, recovery);
    return finish({
      path,
      mode,
      text: fitted.text,
      state,
      truncated: true,
      omittedChars: fitted.omittedChars,
      contentPreserved: false,
      recoverable: true,
      recovery,
    });
  }

  const headings = record.headings;

  if (mode === "headings") {
    const header = `# ${path} — headings [${state}]`;
    const items = headings.map(
      (h) => `${"  ".repeat(Math.max(0, h.level - 1))}H${h.level} ${h.text} (slug: ${h.slug})`,
    );
    const footer = (omitted: number) =>
      `... ${omitted} heading(s) omitted to respect budget. Use mode="section" with a slug or mode="full".`;
    const completeSuffix = `\n\nUse mode="section", section="<slug>", or mode="full" for exact content.`;
    const fitted = fitItemsToBudget(
      header,
      items,
      footer,
      budget,
      completeSuffix,
      headings.map((h) => h.text.length),
    );
    return finish({
      path,
      mode,
      text: fitted.text,
      state,
      truncated: fitted.truncated,
      omitted: fitted.omitted,
      omittedChars: fitted.omittedChars,
      contentPreserved: !fitted.truncated && fitted.omittedChars === 0,
      recoverable: fitted.truncated || fitted.omittedChars > 0,
      ...(fitted.truncated
        ? {
            recovery:
              'Use mode="full" or a larger budget for omitted headings.',
          }
        : {}),
    });
  }

  if (mode === "summary") {
    const meta = record.metadata;
    const header = `# ${path} — summary [${state}]`;
    const details: string[] = [];
    details.push(`Title: ${record.title}`);
    if (meta.purpose) details.push(`Purpose: ${meta.purpose}`);
    details.push(`Audience: ${meta.audience}`);
    details.push(`State: ${state}`);
    if (meta.sources.length > 0) details.push(`Sources: ${meta.sources.join(", ")}`);
    else if (record.sources.length > 0) details.push(`Sources: ${record.sources.slice(0, 6).join(", ")}`);
    if (record.structural.issues.length > 0) {
      details.push(`Issues: ${record.structural.issues.length} (see docgraph_sync)`);
    }
    const headingItems = headings.map((h) => `${"  ".repeat(Math.max(0, h.level - 1))}- ${h.text}`);
    const headerText = [header, "", ...details, "", "Headings:"].join("\n");
    const footer = (omitted: number) =>
      `... ${omitted} heading(s) omitted to respect budget. Use mode="headings" or mode="full".`;
    const completeSuffix = `\n\nUse mode="section" or mode="full" for exact content.`;
    const truncatedSuffix = `\nUse mode="headings" for structure or mode="full" for content.`;
    const headingChars = headings.map((h) => h.text.length);
    const fitted = fitItemsToBudget(
      headerText,
      headingItems,
      footer,
      budget,
      completeSuffix,
      headingChars,
    );
    const text = fitted.truncated ? `${fitted.text}${truncatedSuffix}` : fitted.text;
    // Account for the truncated suffix within the budget; refit if it pushes over.
    let finalFitted = fitted;
    if (fitted.truncated && estimateTokens(text) > budget) {
      finalFitted = fitItemsToBudget(
        headerText,
        headingItems,
        (omitted) =>
          `${footer(omitted)} ${truncatedSuffix.trim()}`,
        budget,
        completeSuffix,
        headingChars,
      );
      const finalTruncated =
        finalFitted.truncated || finalFitted.omitted > 0 || finalFitted.omittedChars > 0;
      return finish({
        path,
        mode,
        text: finalFitted.text,
        state,
        truncated: finalFitted.truncated,
        omitted: finalFitted.omitted,
        omittedChars: finalFitted.omittedChars,
        contentPreserved: !finalTruncated,
        recoverable: finalTruncated,
        ...(finalTruncated
          ? {
              recovery:
                'Use mode="headings", mode="section", or a larger budget for omitted content.',
            }
          : {}),
      });
    }
    return finish({
      path,
      mode,
      text,
      state,
      truncated: fitted.truncated,
      omitted: fitted.omitted,
      omittedChars: fitted.omittedChars,
      contentPreserved: !fitted.truncated && fitted.omittedChars === 0,
      recoverable: fitted.truncated || fitted.omittedChars > 0,
      ...(fitted.truncated
        ? {
            recovery:
              'Use mode="headings" for structure, mode="section", or a larger budget.',
          }
        : {}),
    });
  }

  if (mode === "section") {
    if (!opts.section || !opts.section.trim()) {
      const text = `Section is required for mode="section". Available: ${headings.map((h) => h.slug).join(", ") || "(no headings)"}`;
      return finish({
        path,
        mode,
        text,
        state,
        contentPreserved: true,
        recoverable: false,
        error: "section_required",
      });
    }
    const block = findSection(raw, opts.section);
    if (!block) {
      const text = `Section not found: "${opts.section}". Available: ${headings.map((h) => h.slug).join(", ") || "(no headings)"}`;
      return finish({
        path,
        mode,
        text,
        state,
        contentPreserved: true,
        recoverable: false,
        error: "section_not_found",
      });
    }
    const header = `# ${path} — section "${block.heading.text}" [${state}]`;
    const footer = `\n\n(Complete document: mode="full", path="${path}".)`;
    const base = `${header}\n\n${block.content}`;
    if (budgetMode === "soft") {
      const fullText = `${base}${footer}`;
      const estimated = estimateTokens(fullText);
      const note =
        estimated > budget
          ? `\n\n(Section content returned in full to preserve accuracy; estimated ${estimated} tokens exceeds budget ${budget}; budgetMode=soft.)`
          : "";
      const text = fullText + note;
      return finish({
        path,
        mode,
        text,
        state,
        truncated: false,
        contentPreserved: true,
        recoverable: estimated > budget,
        ...(estimated > budget
          ? {
              recovery:
                "Use a larger budget or hard budgetMode when a strict maximum is required.",
            }
          : {}),
      });
    }

    const withFooter = `${base}${footer}`;
    if (estimateTokens(withFooter) <= budget) {
      return finish({
        path,
        mode,
        text: withFooter,
        state,
        truncated: false,
        contentPreserved: true,
        recoverable: false,
      });
    }
    const recovery = `Use mode="section" section="${block.heading.slug}" with a larger budget or budgetMode="soft" for the full section; mode="full" for the complete document.`;
    const fitted = fitTextToBudget(base, budget, recovery, {
      prefixChars: header.length + 2,
    });
    return finish({
      path,
      mode,
      text: fitted.text,
      state,
      truncated: fitted.truncated,
      omittedChars: fitted.omittedChars,
      contentPreserved: !fitted.truncated,
      recoverable: fitted.truncated,
      ...(fitted.truncated ? { recovery } : {}),
    });
  }

  // mode === "relevant"
  if (!opts.query || !opts.query.trim()) {
    const text = `Query is required for mode="relevant". Available sections: ${headings.map((h) => h.slug).join(", ") || "(no headings)"}`;
    return finish({
      path,
      mode,
      text,
      state,
      contentPreserved: true,
      recoverable: false,
      error: "query_required",
    });
  }

  const terms = opts.query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1);
  const blocks = extractSectionBlocks(raw)
    .filter((b) => b.content.split("\n").length > 1 || b.heading.level > 1)
    .map((b) => {
      const headingText = b.heading.text.toLowerCase();
      const slug = b.heading.slug.toLowerCase();
      const body = b.content.toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (headingText.includes(term) || slug.includes(term)) score += 40;
        else if (body.includes(term)) score += 8;
      }
      return { block: b, score };
    })
    .filter((b) => b.score > 0)
    .sort((a, b) => b.score - a.score || a.block.heading.line - b.block.heading.line);

  if (blocks.length === 0) {
    const text = `No relevant sections for "${opts.query}". Available: ${headings.map((h) => h.slug).join(", ") || "(no headings)"}`;
    return finish({
      path,
      mode,
      text,
      state,
      contentPreserved: true,
      recoverable: false,
      error: "no_relevant_sections",
    });
  }

  const header = `# ${path} — relevant to "${opts.query}" [${state}]`;
  const assemble = (selected: string[], omitted: number): string => {
    const footer =
      omitted > 0
        ? `\n\nOmitted ${omitted} lower-ranked section(s) (estimated tokens; budgets are estimates). Use mode="headings" to list slugs, then mode="section" or mode="full" to recover.`
        : "";
    return [header, ...selected].join("\n\n") + footer;
  };

  let selected: string[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const nextSelected = [...selected, blocks[i]!.block.content];
    const nextOmitted = blocks.length - nextSelected.length;
    if (estimateTokens(assemble(nextSelected, nextOmitted)) <= budget) {
      selected = nextSelected;
    } else {
      break;
    }
  }

  let text: string;
  let omitted = blocks.length - selected.length;
  let truncated = false;
  let omittedChars = 0;
  let recovery: string | undefined;
  const omittedBlockChars = (start: number) =>
    blocks.slice(start).reduce((total, b) => total + b.block.content.length, 0);

  if (selected.length === 0) {
    const first = blocks[0]!;
    const omittedCount = blocks.length - 1;
    const omittedFooter =
      omittedCount > 0
        ? `\n\nOmitted ${omittedCount} lower-ranked section(s) (estimated tokens; budgets are estimates). Use mode="headings" to list slugs, then mode="section" or mode="full" to recover.`
        : "";
    const full = `${header}\n\n${first.block.content}${omittedFooter}`;
    recovery = `Use mode="section" section="${first.block.heading.slug}" with a larger budget or budgetMode="soft" for the full section, or mode="full" for the complete document.${omittedCount > 0 ? ` ${omittedCount} lower-ranked section(s) omitted; mode="headings" lists section slugs.` : ""}`;
    const fitted = fitTextToBudget(full, budget, recovery, {
      prefixChars: header.length + 2,
      suffixChars: omittedFooter.length,
    });
    text = fitted.text;
    omitted = omittedCount;
    truncated = fitted.truncated || omitted > 0;
    omittedChars = fitted.omittedChars + omittedBlockChars(1);
  } else {
    text = assemble(selected, omitted);
    truncated = omitted > 0;
    omittedChars = omittedBlockChars(selected.length);
    if (truncated) {
      recovery =
        'Use mode="headings" to list section slugs, then mode="section" or mode="full" to recover omitted sections.';
    }
  }

  return finish({
    path,
    mode,
    text,
    state,
    truncated,
    omitted,
    omittedChars,
    contentPreserved: !truncated && omittedChars === 0,
    recoverable: truncated || omittedChars > 0 || omitted > 0,
    ...(recovery ? { recovery } : {}),
  });
}
