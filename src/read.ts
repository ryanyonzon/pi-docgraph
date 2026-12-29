import { loadConfig, resolveBudget } from "./config.js";
import { analyzeDocument, loadManifest } from "./documents.js";
import { buildIndex, readIndex } from "./indexer.js";
import { extractSectionBlocks, findSection } from "./markdown.js";
import { isSecretPath, resolveRepoPath, safeReadFile } from "./security.js";
import { estimateTokens, fitItemsToBudget, fitTextToBudget } from "./tokens.js";
import type { DocumentRecord, VerificationState } from "./types.js";

export const READ_MODES = ["summary", "headings", "section", "relevant", "full"] as const;
export type ReadMode = (typeof READ_MODES)[number];

export interface ReadOptions {
  path: string;
  mode?: string;
  section?: string;
  query?: string;
  budget?: number;
}

export interface ReadResult {
  path: string;
  mode: ReadMode | string;
  text: string;
  state: VerificationState | null;
  estimatedTokens: number;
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
  const mode = (opts.mode ?? "summary") as ReadMode;
  if (!READ_MODES.includes(mode)) {
    return {
      path: opts.path,
      mode: opts.mode ?? "",
      text: `Unknown mode: ${opts.mode}. Valid modes: ${READ_MODES.join(", ")}.`,
      state: null,
      estimatedTokens: 0,
      truncated: false,
      error: "invalid_mode",
    };
  }

  let path: string;
  try {
    path = ensureDocPath(root, opts.path);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid document path";
    return {
      path: opts.path,
      mode,
      text: message,
      state: null,
      estimatedTokens: estimateTokens(message),
      truncated: false,
      error: "invalid_path",
    };
  }

  const raw = safeReadFile(root, path);
  if (raw === null) {
    const text = `Document not found: ${path}`;
    return {
      path,
      mode,
      text,
      state: null,
      estimatedTokens: estimateTokens(text),
      truncated: false,
      error: "not_found",
    };
  }

  const index = loadOrBuildIndex(root);
  const manifest = loadManifest(root);
  const record: DocumentRecord | null = analyzeDocument(
    root,
    path,
    raw,
    index,
    manifest?.documents[path],
  );
  const state = record.verification.state;
  const budget = resolveBudget(loadConfig(root), opts.budget);

  if (mode === "full") {
    return {
      path,
      mode,
      text: raw,
      state,
      estimatedTokens: estimateTokens(raw),
      truncated: false,
    };
  }

  const headings = record.headings;

  if (mode === "headings") {
    const header = `# ${path} — headings [${state}]`;
    const items = headings.map(
      (h) => `${"  ".repeat(Math.max(0, h.level - 1))}H${h.level} ${h.text} (slug: ${h.slug})`,
    );
    const footer = (omitted: number) =>
      `... ${omitted} heading(s) omitted to respect budget. Use mode="section" with a slug or mode="full".`;
    const fitted = fitItemsToBudget(
      header,
      items,
      footer,
      budget,
    );
    const text =
      fitted.text +
      (fitted.truncated ? "" : `\n\nUse mode="section", section="<slug>", or mode="full" for exact content.`);
    return {
      path,
      mode,
      text,
      state,
      estimatedTokens: estimateTokens(text),
      truncated: fitted.truncated,
    };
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
    const fitted = fitItemsToBudget(headerText, headingItems, footer, budget);
    const text =
      fitted.text +
      (fitted.truncated
        ? "\nUse mode=\"headings\" for structure or mode=\"full\" for content."
        : "\n\nUse mode=\"section\" or mode=\"full\" for exact content.");
    return {
      path,
      mode,
      text,
      state,
      estimatedTokens: estimateTokens(text),
      truncated: fitted.truncated,
    };
  }

  if (mode === "section") {
    if (!opts.section || !opts.section.trim()) {
      const text = `Section is required for mode="section". Available: ${headings.map((h) => h.slug).join(", ") || "(no headings)"}`;
      return {
        path,
        mode,
        text,
        state,
        estimatedTokens: estimateTokens(text),
        truncated: false,
        error: "section_required",
      };
    }
    const block = findSection(raw, opts.section);
    if (!block) {
      const text = `Section not found: "${opts.section}". Available: ${headings.map((h) => h.slug).join(", ") || "(no headings)"}`;
      return {
        path,
        mode,
        text,
        state,
        estimatedTokens: estimateTokens(text),
        truncated: false,
        error: "section_not_found",
      };
    }
    const header = `# ${path} — section "${block.heading.text}" [${state}]`;
    const footer = `\n\n(Complete document: mode="full", path="${path}".)`;
    const fullText = `${header}\n\n${block.content}${footer}`;
    const estimated = estimateTokens(fullText);
    const note =
      estimated > budget
        ? `\n\n(Section content returned in full to preserve accuracy; estimated ${estimated} tokens exceeds budget ${budget}.)`
        : "";
    const text = fullText + note;
    return {
      path,
      mode,
      text,
      state,
      estimatedTokens: estimateTokens(text),
      truncated: false,
    };
  }

  // mode === "relevant"
  if (!opts.query || !opts.query.trim()) {
    const text = `Query is required for mode="relevant". Available sections: ${headings.map((h) => h.slug).join(", ") || "(no headings)"}`;
    return {
      path,
      mode,
      text,
      state,
      estimatedTokens: estimateTokens(text),
      truncated: false,
      error: "query_required",
    };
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
    return {
      path,
      mode,
      text,
      state,
      estimatedTokens: estimateTokens(text),
      truncated: false,
      error: "no_relevant_sections",
    };
  }

  const header = `# ${path} — relevant to "${opts.query}" [${state}]`;
  const selected: string[] = [];
  let omitted = 0;
  let truncated = false;

  for (let i = 0; i < blocks.length; i++) {
    const content = blocks[i]!.block.content;
    const candidate = [header, ...selected, content].join("\n\n");
    if (estimateTokens(candidate) <= budget) {
      selected.push(content);
      continue;
    }
    if (selected.length === 0) {
      const remaining = Math.max(60, budget - estimateTokens(header) - 80);
      const fitted = fitTextToBudget(
        content,
        remaining,
        `Use mode="section" section="${blocks[i]!.block.heading.slug}" for the full section.`,
      );
      selected.push(fitted.text);
      truncated = fitted.truncated;
      omitted += blocks.length - i - 1;
    } else {
      omitted = blocks.length - i;
    }
    break;
  }

  const footer =
    omitted > 0
      ? `\n\nOmitted ${omitted} lower-ranked section(s) (estimated tokens; budgets are estimates). Use mode="section" section="<slug>" or mode="full" to recover.`
      : "";
  const text = [header, ...selected].join("\n\n") + footer;
  return {
    path,
    mode,
    text,
    state,
    estimatedTokens: estimateTokens(text),
    truncated: truncated || omitted > 0,
  };
}

