import { loadConfig, resolveBudget } from "./config.js";
import { documentReasons } from "./health.js";
import { readIndex } from "./indexer.js";
import { loadManifest } from "./documents.js";
import { slugifyHeading } from "./markdown.js";
import { gitChangedPathsForBoost } from "./context-git.js";
import { estimateTokens } from "./tokens.js";
import type {
  ContextMatch,
  ContextResult,
  DocumentRecord,
  ProjectIndex,
  VerificationState,
} from "./types.js";

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "else", "for", "of", "to",
  "in", "on", "at", "by", "with", "from", "as", "is", "are", "was", "were",
  "be", "been", "being", "do", "does", "did", "how", "what", "where", "when",
  "which", "who", "why", "this", "that", "these", "those", "it", "its", "we",
  "you", "your", "i", "me", "my", "work", "works", "working", "use", "used",
  "using", "can", "could", "should", "would", "will", "about", "into", "over",
  "project", "codebase", "app", "application",
]);

export function tokenizeQuery(query: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const spaced = query
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ");
  for (const raw of spaced.split(/[^a-zA-Z0-9]+/)) {
    const term = raw.toLowerCase();
    if (!term || term.length < 2 || STOPWORDS.has(term)) continue;
    if (seen.has(term)) continue;
    seen.add(term);
    out.push(term);
  }
  return out;
}

function pathTerms(path: string): string[] {
  const terms: string[] = [];
  const spaced = path.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  for (const part of spaced.split(/[^a-zA-Z0-9]+/)) {
    const t = part.toLowerCase();
    if (t.length >= 2 && !STOPWORDS.has(t)) terms.push(t);
  }
  return terms;
}

function includesTerm(haystack: string, term: string): boolean {
  const lower = haystack.toLowerCase();
  if (lower.includes(term)) return true;
  return pathTerms(haystack).some((word) => wordMatches(word, term));
}

function wordMatches(word: string, term: string): boolean {
  if (word === term) return true;
  if (word.length >= 3 && term.startsWith(word)) return true;
  if (term.length >= 3 && word.startsWith(term)) return true;
  return false;
}

function scoreFile(
  entry: ProjectIndex["files"][string],
  terms: string[],
  queryNorm: string,
  changed: Set<string>,
): { score: number; matchedSymbols: Array<{ name: string; kind: string; line: number }> } {
  const path = entry.path.toLowerCase();
  const basenameNoExt = (path.split("/").pop() ?? "").replace(/\.[^.]+$/, "");
  const segments = path.split("/");
  let score = 0;

  if (queryNorm && (basenameNoExt === queryNorm || path === queryNorm)) score += 120;
  if (queryNorm.length > 2 && path.includes(queryNorm.replace(/\s+/g, ""))) score += 45;

  const matchedSymbols: Array<{ name: string; kind: string; line: number }> = [];
  const baseWords = pathTerms(basenameNoExt);
  const pathWords = pathTerms(path);
  for (const term of terms) {
    if (basenameNoExt === term || baseWords.some((w) => wordMatches(w, term))) score += 35;
    else if (segments.some((s) => wordMatches(s.replace(/\.[^.]+$/, ""), term))) score += 25;
    else if (path.includes(term) || pathWords.some((w) => wordMatches(w, term))) score += 12;

    for (const symbol of entry.symbols) {
      const sname = symbol.name.toLowerCase();
      const sbase = sname.split(".").pop() ?? sname;
      const symbolWords = pathTerms(symbol.name);
      if (sbase === term || sname === term) {
        score += 45;
        matchedSymbols.push({ name: symbol.name, kind: symbol.kind, line: symbol.line });
      } else if (sname.includes(term) || symbolWords.some((w) => wordMatches(w, term))) {
        score += 18;
        matchedSymbols.push({ name: symbol.name, kind: symbol.kind, line: symbol.line });
      }
    }
    if (entry.exports.some((e) => includesTerm(e, term))) score += 8;
    if (entry.routes.some((r) => includesTerm(r.path, term) || r.method.toLowerCase() === term)) {
      score += 30;
    }
    if (entry.models.some((m) => includesTerm(m, term))) score += 25;
    if (entry.envVars.some((e) => includesTerm(e, term))) score += 25;
  }

  if (changed.has(entry.path)) score += 15;
  if (entry.test) score = Math.floor(score * 0.35);

  const seen = new Set<string>();
  const uniqueSymbols = matchedSymbols
    .filter((s) => {
      const key = `${s.name}:${s.line}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.line - b.line);

  return { score, matchedSymbols: uniqueSymbols };
}

interface RankedDoc {
  path: string;
  heading?: string;
  anchor?: string;
  state: VerificationState;
  score: number;
  explicit: boolean;
  reasons: string[];
}

function scoreDocs(
  docs: DocumentRecord[],
  terms: string[],
  topFiles: string[],
  index: ProjectIndex,
  queryNorm: string,
): RankedDoc[] {
  const topSet = new Set(topFiles);
  const ranked: RankedDoc[] = [];

  for (const doc of docs) {
    let score = 0;
    let heading: string | undefined;
    let anchor: string | undefined;
    let bestHeadingScore = 0;

    for (const h of doc.headings) {
      const text = h.text.toLowerCase();
      const slug = h.slug.toLowerCase();
      let s = 0;
      for (const term of terms) {
        if (text === term || slug === slugifyHeading(term)) s += 55;
        else if (includesTerm(text, term) || includesTerm(slug, term)) s += 20;
      }
      if (s > bestHeadingScore) {
        bestHeadingScore = s;
        heading = h.text;
        anchor = h.slug;
      }
    }
    score += bestHeadingScore;

    const docPathLower = doc.path.toLowerCase();
    for (const term of terms) {
      if (docPathLower.includes(term)) score += 12;
      if (doc.metadata.purpose.toLowerCase().includes(term)) score += 8;
    }
    if (queryNorm && docPathLower.includes(queryNorm)) score += 20;

    const sourceOverlap = doc.sources.some((s) => topSet.has(s));
    if (sourceOverlap) score += 30;

    const explicit = doc.refs.some((r) => {
      if (r.kind !== "explicit") return false;
      if (topSet.has(r.path)) return true;
      const prefix = `${r.path}/`;
      return topFiles.some((f) => f.startsWith(prefix));
    });
    if (explicit) score += 18;

    if (score <= 0) continue;
    ranked.push({
      path: doc.path,
      ...(heading ? { heading } : {}),
      ...(anchor ? { anchor } : {}),
      state: doc.verification.state,
      score,
      explicit,
      reasons: documentReasons(doc, index).slice(0, 2),
    });
  }

  return ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
}

function pickTopic(terms: string[], index: ProjectIndex, topFiles: string[]): string {
  if (terms.length === 0) return "CONTEXT";
  const scores = new Map<string, number>();
  for (const term of terms) scores.set(term, 0);
  const topText = topFiles.join(" ").toLowerCase();
  const allSymbols = topFiles
    .map((f) => index.files[f]?.symbols.map((s) => s.name).join(" ") ?? "")
    .join(" ")
    .toLowerCase();
  const allDocs = Object.values(index.routes)
    .map((r) => `${r.method} ${r.path}`)
    .join(" ")
    .toLowerCase();
  for (const term of terms) {
    let s = 0;
    if (includesTerm(topText, term)) s += 3;
    if (includesTerm(allSymbols, term)) s += 2;
    if (includesTerm(allDocs, term)) s += 1;
    scores.set(term, s);
  }
  const best = [...scores.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return (best?.[0] ?? terms[0] ?? "context").toUpperCase();
}

export interface ContextOptions {
  query: string;
  budget?: number;
}

export function buildContext(root: string, opts: ContextOptions): ContextResult {
  const query = (opts.query ?? "").trim();
  const config = loadConfig(root);
  const budget = resolveBudget(config, opts.budget);
  const index = readIndex(root);
  if (!index) {
    throw new Error("Docgraph not initialized. Run docgraph_init first.");
  }
  const manifest = loadManifest(root);
  const docs = Object.values(manifest?.documents ?? {});

  if (!query) {
    const text = "Provide a query (module, file, symbol, route, or question).";
    return {
      query,
      topic: "CONTEXT",
      budget,
      estimatedTokens: estimateTokens(text),
      truncated: false,
      omitted: 0,
      matches: [],
      text,
    };
  }

  const terms = tokenizeQuery(query);
  const queryNorm = query.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const changed = gitChangedPathsForBoost(root);

  const scoredFiles = Object.values(index.files)
    .map((entry) => {
      const { score, matchedSymbols } = scoreFile(entry, terms, queryNorm, changed);
      return { entry, score, matchedSymbols };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path));

  const topSources = scoredFiles.filter((s) => !s.entry.test).slice(0, 8);
  const topSourcePaths = topSources.map((s) => s.entry.path);
  const rankedDocs = scoreDocs(docs, terms, topSourcePaths, index, queryNorm).slice(0, 6);

  const matches: ContextMatch[] = topSources.map(({ entry, score, matchedSymbols }) => {
    const relatedTests = index.tests
      .filter((t) => t.target === entry.path || t.file.includes(entry.path.replace(/\.[^.]+$/, "")))
      .map((t) => t.file);
    const routes = index.routes.filter(
      (r) =>
        r.file === entry.path &&
        (topSourcePaths.length === 0 ||
          terms.some((t) => includesTerm(r.path, t) || r.method.toLowerCase() === t) ||
          r.file === entry.path),
    );
    const models = index.models.filter(
      (m) =>
        m.file === entry.path ||
        terms.some((t) => includesTerm(m.name, t)),
    );
    const envVars = Object.entries(index.envVars)
      .filter(([name, files]) => {
        if (!files.includes(entry.path)) return false;
        return terms.length === 0 || terms.some((t) => includesTerm(name, t)) || files.includes(entry.path);
      })
      .map(([name]) => name);

    return {
      file: entry.path,
      score,
      symbols: matchedSymbols.map((s) => ({ ...s, file: entry.path })),
      routes: routes.map((r) => ({
        method: r.method,
        path: r.path,
        file: r.file,
        ...(r.line ? { line: r.line } : {}),
      })),
      envVars,
      models,
      tests: relatedTests,
      docs: [],
    };
  });

  // Tests ranked by target relation or query match.
  const testFiles = new Set<string>();
  for (const match of matches) for (const t of match.tests) testFiles.add(t);
  for (const test of index.tests) {
    if (test.target && topSourcePaths.includes(test.target)) testFiles.add(test.file);
    else if (terms.some((t) => includesTerm(test.file, t) || includesTerm(test.target ?? "", t))) {
      testFiles.add(test.file);
    }
  }

  const routes = index.routes
    .filter(
      (r) =>
        topSourcePaths.includes(r.file) ||
        terms.some((t) => includesTerm(r.path, t) || r.method.toLowerCase() === t),
    )
    .slice(0, 8);
  const models = index.models
    .filter(
      (m) => topSourcePaths.includes(m.file) || terms.some((t) => includesTerm(m.name, t)),
    )
    .slice(0, 8);
  const envVars = Object.entries(index.envVars)
    .filter(([name, files]) => {
      if (terms.some((t) => includesTerm(name, t))) return true;
      return files.some((f) => topSourcePaths.includes(f));
    })
    .slice(0, 8)
    .map(([name, files]) => ({ name, files }));

  const totalCandidates =
    scoredFiles.length + rankedDocs.length + index.routes.length + index.models.length + Object.keys(index.envVars).length;

  const attachedTests = [...testFiles].sort().slice(0, 5);

  // Render groups incrementally, trimming lowest-priority items to fit budget.
  const files = [...topSources];
  const docItems = [...rankedDocs];
  const symbolItems = matches.flatMap((m) =>
    m.symbols.slice(0, 4).map((s) => `${s.name} — ${s.file}:${s.line}`),
  );
  const uniqueSymbols = [...new Set(symbolItems)].slice(0, 10);
  const routeItems = routes.map(
    (r) => `${r.method} ${r.path} — ${r.file}${r.line ? `:${r.line}` : ""}`,
  );
  const modelItems = models.map((m) => `${m.name} — ${m.file}`);
  const envItems = envVars.map((e) => `${e.name} — ${e.files.slice(0, 3).join(", ")}`);
  const testItems = attachedTests.map((t) => {
    const rec = index.tests.find((x) => x.file === t);
    return rec?.target ? `${t} -> ${rec.target}` : t;
  });

  const topic = pickTopic(terms, index, topSourcePaths);

  const render = (state: {
    files: typeof files;
    docs: typeof docItems;
    symbols: string[];
    routes: string[];
    models: string[];
    env: string[];
    tests: string[];
  }): string => {
    const lines: string[] = [topic, ""];
    if (state.files.length > 0) {
      const entryPoints = state.files.filter((f) =>
        index.entryPoints.some((e) => e.path === f.entry.path),
      );
      if (entryPoints.length > 0) {
        lines.push("Entry points:");
        for (const e of entryPoints) lines.push(`  ${e.entry.path}`);
      }
      const others = state.files.filter((f) => !entryPoints.includes(f));
      if (others.length > 0) {
        lines.push(entryPoints.length > 0 ? "Files:" : "Relevant files:");
        for (const f of others) lines.push(`  ${f.entry.path}`);
      }
    }
    if (state.symbols.length > 0) {
      lines.push("", "Components:");
      for (const s of state.symbols) lines.push(`  ${s}`);
    }
    if (state.docs.length > 0) {
      lines.push("", "Related documentation:");
      for (const d of state.docs) {
        const anchor = d.anchor ? `#${d.anchor}` : "";
        lines.push(
          `  ${d.path}${anchor} [${d.state}] (${d.explicit ? "explicit" : "inferred"})`,
        );
        for (const reason of d.reasons.slice(0, 1)) lines.push(`    ${reason}`);
      }
    }
    if (state.tests.length > 0) {
      lines.push("", "Relevant tests:");
      for (const t of state.tests) lines.push(`  ${t}`);
    }
    if (state.routes.length > 0) {
      lines.push("", "Routes:");
      for (const r of state.routes) lines.push(`  ${r}`);
    }
    if (state.models.length > 0) {
      lines.push("", "Models:");
      for (const m of state.models) lines.push(`  ${m}`);
    }
    if (state.env.length > 0) {
      lines.push("", "Configuration:");
      for (const e of state.env) lines.push(`  ${e}`);
    }
    return lines.join("\n").trimEnd();
  };

  let state = {
    files,
    docs: docItems,
    symbols: uniqueSymbols,
    routes: routeItems,
    models: modelItems,
    env: envItems,
    tests: testItems,
  };
  let omitted = 0;

  const groupOrder: Array<keyof typeof state> = [
    "env",
    "models",
    "routes",
    "symbols",
    "tests",
    "docs",
  ];
  const totalItems = () =>
    Object.values(state).reduce((n, arr) => n + arr.length, 0);

  let text = render(state);
  while (estimateTokens(text) > budget && totalItems() > 0) {
    let removed = false;
    for (const group of groupOrder) {
      const arr = state[group];
      if (arr.length > 0) {
        arr.pop();
        omitted++;
        removed = true;
        text = render(state);
        break;
      }
    }
    if (!removed) break;
  }
  if (estimateTokens(text) > budget && state.files.length > 1) {
    while (estimateTokens(text) > budget && state.files.length > 1) {
      state.files.pop();
      omitted++;
      text = render(state);
    }
  }

  const extraOmitted = Math.max(0, totalCandidates - (state.files.length + state.docs.length));
  if (omitted > 0 || extraOmitted > 0 || estimateTokens(text) > budget) {
    const count = omitted + extraOmitted;
    const note = [
      "",
      `Omitted ${count} lower-ranked item(s) (est. answer ${estimateTokens(text)}/${budget} tokens; estimates are chars/4).`,
      "Refine query, raise budget, or use docgraph_read for exact docs and read for source.",
    ].join("\n");
    text += note;
  }

  if (matches.length === 0 && docItems.length === 0 && routes.length === 0 && models.length === 0 && envVars.length === 0 && attachedTests.length === 0) {
    text = `No indexed matches for "${query}". Try a file, symbol, or module name; run docgraph_sync to refresh the index.`;
  }

  const contextMatches = matches.filter((m) => state.files.some((f) => f.entry.path === m.file));
  contextMatches.forEach((m) => {
    m.docs = state.docs.map((d) => ({
      path: d.path,
      ...(d.heading ? { heading: d.heading } : {}),
      ...(d.anchor ? { anchor: d.anchor } : {}),
      state: d.state,
      explicit: d.explicit,
      ...(d.reasons[0] ? { reason: d.reasons[0] } : {}),
    }));
  });

  return {
    query,
    topic,
    budget,
    estimatedTokens: estimateTokens(text),
    truncated: omitted > 0 || extraOmitted > 0,
    omitted: omitted + extraOmitted,
    matches: contextMatches,
    text,
  };
}
