import { loadConfig, resolveBudget, resolveBudgetMode } from "./config.js";
import { documentReasons } from "./health.js";
import { readIndexDetailed } from "./indexer.js";
import { loadManifestDetailed } from "./documents.js";
import { slugifyHeading } from "./markdown.js";
import { gitChangedPathsSince } from "./context-git.js";
import { safeStatFile } from "./security.js";
import { sameFileMetadata } from "./utils.js";
import { createBudgetReport, estimateTokens, fitTextToBudget } from "./tokens.js";
import {
  readSearchIndexResult,
  type SkippedFileFreshnessIssue,
} from "./search-index.js";
import { searchSourceIndex, type SourceFileMatch } from "./search-query.js";
import { STOPWORDS, normalizeAlnum, tokenizeQuery } from "./search-text.js";
import type {
  BudgetMode,
  BudgetReport,
  ContextMatch,
  ContextResult,
  ContextSearchInfo,
  ContextSourceMatch,
  DocumentRecord,
  IndexedFile,
  ProjectIndex,
  VerificationState,
} from "./types.js";

export { tokenizeQuery };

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

function entryMatchedTerms(entry: IndexedFile, terms: string[]): string[] {
  const path = entry.path.toLowerCase();
  const basenameNoExt = (path.split("/").pop() ?? "").replace(/\.[^.]+$/, "");
  const baseWords = pathTerms(basenameNoExt);
  const pathWords = pathTerms(path);
  const segments = path.split("/");
  const matched: string[] = [];

  for (const term of terms) {
    let hit = false;
    if (basenameNoExt === term || baseWords.some((w) => wordMatches(w, term))) hit = true;
    else if (segments.some((s) => wordMatches(s.replace(/\.[^.]+$/, ""), term))) hit = true;
    else if (path.includes(term) || pathWords.some((w) => wordMatches(w, term))) hit = true;

    if (!hit) {
      hit = entry.symbols.some((symbol) => {
        const sname = symbol.name.toLowerCase();
        const sbase = sname.split(".").pop() ?? sname;
        return (
          sbase === term ||
          sname === term ||
          sname.includes(term) ||
          pathTerms(symbol.name).some((w) => wordMatches(w, term))
        );
      });
    }
    if (!hit) hit = entry.exports.some((e) => includesTerm(e, term));
    if (!hit) hit = entry.routes.some((r) => includesTerm(r.path, term) || r.method.toLowerCase() === term);
    if (!hit) hit = entry.models.some((m) => includesTerm(m, term));
    if (!hit) hit = entry.envVars.some((e) => includesTerm(e, term));
    if (hit) matched.push(term);
  }
  return matched;
}

function isExactStructuralMatch(
  query: string,
  scored: Array<{ entry: IndexedFile }>,
  index: ProjectIndex,
): boolean {
  const qAlnum = normalizeAlnum(query);
  if (!qAlnum) return false;
  for (const { entry } of scored) {
    const base = (entry.path.split("/").pop() ?? "").replace(/\.[^.]+$/, "");
    if (normalizeAlnum(base) === qAlnum || normalizeAlnum(entry.path) === qAlnum) {
      return true;
    }
    for (const symbol of entry.symbols) {
      const baseName = symbol.name.split(".").pop() ?? symbol.name;
      if (normalizeAlnum(symbol.name) === qAlnum || normalizeAlnum(baseName) === qAlnum) {
        return true;
      }
    }
    if (entry.exports.some((e) => normalizeAlnum(e) === qAlnum)) return true;
  }
  for (const route of index.routes) {
    if (
      normalizeAlnum(`${route.method} ${route.path}`) === qAlnum ||
      normalizeAlnum(route.path) === qAlnum
    ) {
      return true;
    }
  }
  for (const model of index.models) {
    if (normalizeAlnum(model.name) === qAlnum) return true;
  }
  for (const env of Object.keys(index.envVars)) {
    if (normalizeAlnum(env) === qAlnum) return true;
  }
  return false;
}

function decideSourceSearch(
  query: string,
  terms: string[],
  scored: Array<{ entry: IndexedFile; score: number }>,
  index: ProjectIndex,
): { run: boolean; reason: string } {
  if (terms.length === 0) return { run: false, reason: "no query terms" };
  if (isExactStructuralMatch(query, scored, index)) {
    return { run: false, reason: "exact structural match" };
  }
  const nonTest = scored.filter((s) => !s.entry.test);
  if (nonTest.length === 0) return { run: true, reason: "no structural matches" };
  if (terms.length === 1) return { run: false, reason: "single-term structural match" };
  let bestCoverage = 0;
  for (const item of nonTest.slice(0, 20)) {
    const coverage = entryMatchedTerms(item.entry, terms).length / terms.length;
    if (coverage > bestCoverage) bestCoverage = coverage;
  }
  if (bestCoverage >= 0.75) {
    return { run: false, reason: "structural term coverage sufficient" };
  }
  return { run: true, reason: "structural matches insufficient" };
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

function effectiveDocumentState(
  root: string,
  doc: DocumentRecord,
  index: ProjectIndex,
  stalePaths: Set<string>,
): { state: VerificationState; reasons: string[] } {
  const reasons = documentReasons(doc, index);
  const staleReasons: string[] = [];
  if (doc.documentMetadata) {
    const stat = safeStatFile(root, doc.path);
    if (!stat.ok) staleReasons.push("document metadata unavailable");
    else if (!sameFileMetadata(doc.documentMetadata, stat.metadata)) {
      staleReasons.push("document changed since last sync");
    }
    // Persisted metadata snapshots match reviewed content; commit-only Git
    // diff paths are not stale signals while the snapshot still matches.
  } else if (stalePaths.has(doc.path)) {
    staleReasons.push("document changed since last sync");
  }
  for (const source of doc.sources) {
    const snapshot = doc.sourceMetadata?.[source];
    if (snapshot) {
      const stat = safeStatFile(root, source);
      if (!stat.ok) staleReasons.push(`${source} removed or unreadable`);
      else if (!sameFileMetadata(snapshot, stat.metadata)) {
        staleReasons.push(`${source} changed`);
      }
    } else if (stalePaths.has(source)) {
      staleReasons.push(`${source} changed`);
    }
    const indexedHash = index.files[source]?.hash;
    if (
      indexedHash &&
      doc.sourceFingerprints[source] &&
      indexedHash !== doc.sourceFingerprints[source]
    ) {
      staleReasons.push(`${source} changed`);
    }
  }
  let state = doc.verification.state;
  if (state === "verified" && staleReasons.length > 0) {
    state = "needs-review";
  }
  return {
    state,
    reasons: [...new Set([...reasons, ...staleReasons])],
  };
}

function scoreDocs(
  root: string,
  docs: DocumentRecord[],
  terms: string[],
  topFiles: string[],
  index: ProjectIndex,
  queryNorm: string,
  stalePaths: Set<string>,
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
    const effective = effectiveDocumentState(root, doc, index, stalePaths);
    ranked.push({
      path: doc.path,
      ...(heading ? { heading } : {}),
      ...(anchor ? { anchor } : {}),
      state: effective.state,
      score,
      explicit,
      reasons: effective.reasons.slice(0, 2),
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

interface MatchRecord {
  file: string;
  entry: IndexedFile | null;
  score: number;
  symbols: Array<{ name: string; kind: string; line: number; file: string }>;
  routes: ContextMatch["routes"];
  envVars: string[];
  models: ContextMatch["models"];
  tests: string[];
  docs: ContextMatch["docs"];
  source?: ContextSourceMatch[];
}

function formatStaleSearchIndex(issues: SkippedFileFreshnessIssue[]): string {
  const lines = [
    "DOCGRAPH SEARCH INDEX STALE",
    "",
    `Affected files: ${issues.length}`,
    "",
  ];
  const shown = issues.slice(0, 10);
  for (const issue of shown) {
    lines.push(`- ${issue.path}`);
    lines.push(`  Previously skipped: ${issue.previousReason}`);
    lines.push(`  Status: ${issue.status}`);
    lines.push(`  ${issue.detail}`);
  }
  if (issues.length > shown.length) {
    lines.push(`- ... ${issues.length - shown.length} more affected file(s)`);
  }
  lines.push("", "Run docgraph_sync to rebuild the search index.");
  return lines.join("\n");
}

function emptySearchInfo(terms: string[], reason: string): ContextSearchInfo {
  return {
    executed: false,
    reason,
    terms,
    candidateFiles: 0,
    matchedFiles: 0,
    returnedFiles: 0,
    returnedSnippets: 0,
    indexRead: false,
    indexBytesRead: 0,
    recovered: false,
    sourceReads: 0,
    durationMs: 0,
    empty: false,
  };
}

function symbolLabel(symbol: { name: string; kind: string }): string {
  if (symbol.kind === "function" || symbol.kind === "method") {
    return `${symbol.name}()`;
  }
  return symbol.name;
}

export interface ContextOptions {
  query: string;
  budget?: number;
  budgetMode?: BudgetMode | string;
}

export function buildContext(root: string, opts: ContextOptions): ContextResult {
  const query = (opts.query ?? "").trim();
  const config = loadConfig(root);
  const budget = resolveBudget(config, opts.budget);
  const budgetMode = resolveBudgetMode(config, opts.budgetMode);
  const indexLoad = readIndexDetailed(root);
  if (!indexLoad.index) {
    if (indexLoad.failure === "missing") {
      throw new Error("Docgraph not initialized. Run docgraph_init first.");
    }
    throw new Error(
      `Docgraph index is ${indexLoad.failure ?? "unavailable"}; run docgraph_sync or docgraph_init to rebuild it.`,
    );
  }
  const index = indexLoad.index;
  const manifestLoad = loadManifestDetailed(root);
  if (manifestLoad.failure && manifestLoad.failure !== "missing") {
    throw new Error(
      `Docgraph manifest is ${manifestLoad.failure}; run docgraph_sync or docgraph_init to rebuild it.`,
    );
  }
  const manifest = manifestLoad.manifest;
  const docs = Object.values(manifest?.documents ?? {});
  const modelTerms = tokenizeQuery(query);

  if (!query) {
    let text = "Provide a query (module, file, symbol, route, or question).";
    const recovery = "Use a larger budget or provide a query.";
    let truncated = false;
    if (budgetMode === "hard" && estimateTokens(text) > budget) {
      const fitted = fitTextToBudget(text, budget, recovery, {
        prefixChars: text.length,
      });
      text = fitted.text;
      truncated = fitted.truncated;
    }
    const estimatedTokens = estimateTokens(text);
    const contentPreserved = !truncated;
    const recoverable = truncated || estimatedTokens > budget;
    const report = createBudgetReport({
      requestedBudget: budget,
      estimatedTokens,
      budgetMode,
      truncated,
      omitted: 0,
      omittedChars: 0,
      contentPreserved,
      recoverable,
      ...(recoverable ? { recovery } : {}),
    });
    return {
      query,
      topic: "CONTEXT",
      budget,
      requestedBudget: budget,
      budgetMode,
      estimatedTokens,
      overBudget: report.overBudget,
      contentPreserved: report.contentPreserved,
      recoverable: report.recoverable,
      truncated,
      omitted: 0,
      omittedChars: 0,
      budgetReport: report,
      matches: [],
      text,
      search: emptySearchInfo(modelTerms, "empty query"),
    };
  }

  const terms = tokenizeQuery(query);
  const queryNorm = query.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const changed = gitChangedPathsSince(root, manifest?.revision ?? null);

  const allScoredFiles = Object.values(index.files)
    .map((entry) => {
      const { score, matchedSymbols } = scoreFile(entry, terms, queryNorm, changed);
      return { entry, score, matchedSymbols };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path));

  const structuralTop = allScoredFiles.filter((s) => !s.entry.test).slice(0, 8);
  const decision = decideSourceSearch(query, terms, allScoredFiles, index);

  let searchInfo = emptySearchInfo(terms, decision.reason);
  let searchResults: SourceFileMatch[] = [];
  let searchIndexFailure: string | null = null;
  let searchIndexIssues: SkippedFileFreshnessIssue[] = [];

  if (decision.run) {
    const started = Date.now();
    let indexRead = false;
    let indexBytesRead = 0;
    const searchRead = readSearchIndexResult(root, {
      config,
      projectIndex: index,
      projectIndexKey: indexLoad.contentHash,
      onRead(bytes) {
        indexRead = true;
        indexBytesRead += bytes;
      },
    });
    if (searchRead.index) {
      const result = searchSourceIndex(searchRead.index, query, {
        projectIndex: index,
        changedPaths: changed,
      });
      searchResults = result.files;
      searchInfo = {
        executed: true,
        reason: decision.reason,
        terms: result.terms,
        candidateFiles: result.candidateFiles,
        matchedFiles: result.matchedFiles,
        returnedFiles: result.returnedFiles,
        returnedSnippets: result.returnedSnippets,
        indexRead,
        indexBytesRead,
        recovered: false,
        sourceReads: 0,
        durationMs: Date.now() - started,
        empty: result.empty,
      };
    } else {
      searchIndexFailure = searchRead.failure ?? "unavailable";
      searchIndexIssues = searchRead.issues ?? [];
      searchInfo = {
        executed: true,
        reason: decision.reason,
        terms,
        candidateFiles: 0,
        matchedFiles: 0,
        returnedFiles: 0,
        returnedSnippets: 0,
        indexRead,
        indexBytesRead,
        recovered: false,
        sourceReads: 0,
        durationMs: Date.now() - started,
        empty: true,
      };
    }
  }

  // Start with structural matches, then merge lexical source-content matches.
  const matchMap = new Map<
    string,
    {
      file: string;
      entry: IndexedFile | null;
      score: number;
      symbols: Array<{ name: string; kind: string; line: number; file: string }>;
      source?: ContextSourceMatch[];
    }
  >();

  for (const { entry, score, matchedSymbols } of structuralTop) {
    matchMap.set(entry.path, {
      file: entry.path,
      entry,
      score,
      symbols: matchedSymbols.map((s) => ({ ...s, file: entry.path })),
    });
  }

  for (const result of searchResults) {
    const snippets: ContextSourceMatch[] = result.snippets.map((snippet) => ({
      startLine: snippet.startLine,
      endLine: snippet.endLine,
      matchType: "source-content",
      ...(snippet.symbol ? { symbol: snippet.symbol } : {}),
      reason: snippet.reason,
      matchedTerms: snippet.matchedTerms,
      exactPhrase: result.exactPhrase,
      exactIdentifier: result.exactIdentifier,
    }));
    const existing = matchMap.get(result.file);
    if (existing) {
      existing.score += result.score;
      existing.source = snippets;
      for (const snippet of result.snippets) {
        if (!snippet.symbol) continue;
        const symbol = {
          name: snippet.symbol.name,
          kind: snippet.symbol.kind,
          line: snippet.symbol.line,
          file: result.file,
        };
        if (!existing.symbols.some((s) => s.name === symbol.name && s.line === symbol.line)) {
          existing.symbols.push(symbol);
        }
      }
    } else {
      const entry = index.files[result.file] ?? null;
      const symbols = result.snippets
        .filter((s) => s.symbol)
        .map((s) => ({
          name: s.symbol!.name,
          kind: s.symbol!.kind,
          line: s.symbol!.line,
          file: result.file,
        }));
      matchMap.set(result.file, {
        file: result.file,
        entry,
        score: result.score,
        symbols,
        source: snippets,
      });
    }
  }

  const matchCandidateCount = Math.max(
    allScoredFiles.filter((s) => !s.entry.test).length,
    matchMap.size,
  );
  const combined = [...matchMap.values()]
    .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
    .slice(0, 8);

  const topSourcePaths = combined.map((m) => m.file);

  const allRankedDocs = scoreDocs(
    root,
    docs,
    terms,
    topSourcePaths,
    index,
    queryNorm,
    changed,
  );
  const rankedDocs = allRankedDocs.slice(0, 6);
  const totalDocCandidates = allRankedDocs.length;

  // Build final match records with related tests/routes/models/env vars.
  const matches: MatchRecord[] = combined.map((base) => {
    const entry = base.entry;
    const file = base.file;
    const relatedTests = entry
      ? index.tests
          .filter(
            (t) =>
              t.target === entry.path ||
              t.file.includes(entry.path.replace(/\.[^.]+$/, "")),
          )
          .map((t) => t.file)
      : [];
    const routes = entry
      ? index.routes.filter(
          (r) =>
            r.file === entry.path &&
            (topSourcePaths.length === 0 ||
              terms.some((t) => includesTerm(r.path, t) || r.method.toLowerCase() === t) ||
              r.file === entry.path),
        )
      : [];
    const models = entry
      ? index.models.filter(
          (m) =>
            m.file === entry.path ||
            terms.some((t) => includesTerm(m.name, t)),
        )
      : [];
    const envVars = entry
      ? Object.entries(index.envVars)
          .filter(([name, files]) => {
            if (!files.includes(entry.path)) return false;
            return (
              terms.length === 0 ||
              terms.some((t) => includesTerm(name, t)) ||
              files.includes(entry.path)
            );
          })
          .map(([name]) => name)
      : [];

    return {
      file,
      entry,
      score: base.score,
      symbols: base.symbols,
      routes: routes.map((r) => ({
        method: r.method,
        path: r.path,
        file: r.file,
        ...(r.line ? { line: r.line } : {}),
      })),
      envVars,
      models: models.map((m) => ({ name: m.name, file: m.file })),
      tests: relatedTests,
      docs: [],
      ...(base.source ? { source: base.source } : {}),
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

  const allRoutes = index.routes.filter(
    (r) =>
      topSourcePaths.includes(r.file) ||
      terms.some((t) => includesTerm(r.path, t) || r.method.toLowerCase() === t),
  );
  const routes = allRoutes.slice(0, 8);
  const allModels = index.models.filter(
    (m) => topSourcePaths.includes(m.file) || terms.some((t) => includesTerm(m.name, t)),
  );
  const models = allModels.slice(0, 8);
  const allEnvVars = Object.entries(index.envVars).filter(([name, files]) => {
    if (terms.some((t) => includesTerm(name, t))) return true;
    return files.some((f) => topSourcePaths.includes(f));
  });
  const envVars = allEnvVars.slice(0, 8).map(([name, files]) => ({ name, files }));

  const totalTestCandidates = testFiles.size;
  const attachedTests = [...testFiles].sort().slice(0, 5);

  const sourceRecords = matches.filter((m) => m.source && m.source.length > 0);
  const fileRecords = matches.filter((m) => !m.source || m.source.length === 0);

  const docItems = [...rankedDocs];
  const allSymbolItems = fileRecords.flatMap((m) =>
    m.symbols.map((s) => `${s.name} — ${s.file}:${s.line}`),
  );
  const totalSymbolCandidates = new Set(allSymbolItems).size;
  const symbolItems = fileRecords.flatMap((m) =>
    m.symbols.slice(0, 4).map((s) => `${s.name} — ${s.file}:${s.line}`),
  );
  const allUniqueSymbols = [...new Set(symbolItems)];
  const uniqueSymbols = allUniqueSymbols.slice(0, 10);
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
    files: MatchRecord[];
    sources: MatchRecord[];
    docs: typeof docItems;
    symbols: string[];
    routes: string[];
    models: string[];
    env: string[];
    tests: string[];
  }): string => {
    const lines: string[] = [topic, ""];
    if (state.files.length > 0) {
      const entryPoints = state.files.filter(
        (f) => f.entry && index.entryPoints.some((e) => e.path === f.entry!.path),
      );
      if (entryPoints.length > 0) {
        lines.push("Entry points:");
        for (const e of entryPoints) lines.push(`  ${e.file}`);
      }
      const others = state.files.filter((f) => !entryPoints.includes(f));
      if (others.length > 0) {
        lines.push(entryPoints.length > 0 ? "Files:" : "Relevant files:");
        for (const f of others) lines.push(`  ${f.file}`);
      }
    }
    if (state.sources.length > 0) {
      lines.push("Relevant implementation:");
      let indexNo = 1;
      for (const match of state.sources) {
        lines.push(`  ${indexNo++}. ${match.file}`);
        for (const snippet of match.source ?? []) {
          const range =
            snippet.startLine === snippet.endLine
              ? `${snippet.startLine}`
              : `${snippet.startLine}-${snippet.endLine}`;
          lines.push(`     Lines: ${range}`);
          lines.push(`     Match: ${snippet.matchType}`);
          if (snippet.symbol) lines.push(`     Symbol: ${symbolLabel(snippet.symbol)}`);
          lines.push(`     Reason: ${snippet.reason}`);
        }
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

  const state = {
    files: fileRecords,
    sources: sourceRecords,
    docs: docItems,
    symbols: uniqueSymbols,
    routes: routeItems,
    models: modelItems,
    env: envItems,
    tests: testItems,
  };

  if (
    matches.length === 0 &&
    docItems.length === 0 &&
    routes.length === 0 &&
    models.length === 0 &&
    envVars.length === 0 &&
    attachedTests.length === 0
  ) {
    let text = searchInfo.executed
      ? searchIndexFailure === "stale-skipped" && searchIndexIssues.length > 0
        ? `No indexed matches for "${query}".\n\n${formatStaleSearchIndex(searchIndexIssues)}`
        : searchIndexFailure
          ? `No indexed matches for "${query}". Source-content search unavailable (${searchIndexFailure}); run docgraph_sync to refresh the search index.`
          : `No indexed matches for "${query}". Source-content search found no sufficiently relevant lexical matches. Try a file, symbol, module, or distinctive implementation term; run docgraph_sync to refresh the index.`
      : `No indexed matches for "${query}". Try a file, symbol, or module name; run docgraph_sync to refresh the index.`;
    const recovery = "Use a larger budget or a shorter query.";
    let truncated = false;
    if (budgetMode === "hard" && estimateTokens(text) > budget) {
      const fitted = fitTextToBudget(text, budget, recovery, {
        prefixChars: text.length,
      });
      text = fitted.text;
      truncated = fitted.truncated;
    }
    const estimatedTokens = estimateTokens(text);
    const contentPreserved = !truncated;
    const recoverable = truncated || estimatedTokens > budget;
    const budgetReport = createBudgetReport({
      requestedBudget: budget,
      estimatedTokens,
      budgetMode,
      truncated,
      omitted: 0,
      omittedChars: 0,
      contentPreserved,
      recoverable,
      ...(recoverable ? { recovery } : {}),
    });
    return {
      query,
      topic,
      budget,
      requestedBudget: budget,
      budgetMode,
      estimatedTokens,
      overBudget: budgetReport.overBudget,
      contentPreserved: budgetReport.contentPreserved,
      recoverable: budgetReport.recoverable,
      truncated,
      omitted: 0,
      omittedChars: 0,
      budgetReport,
      matches: [],
      text,
      search: searchInfo,
    };
  }

  const searchDiagnostic =
    searchInfo.executed &&
    searchInfo.empty &&
    (matches.length > 0 || searchIndexFailure === "stale-skipped")
      ? searchIndexFailure === "stale-skipped" && searchIndexIssues.length > 0
        ? formatStaleSearchIndex(searchIndexIssues)
        : searchIndexFailure
          ? `Source-content search unavailable (${searchIndexFailure}); run docgraph_sync to refresh the search index.`
          : "Source-content search found no sufficiently relevant lexical matches."
      : "";

  const recoveryHint =
    "Refine query, raise budget, or use docgraph_read for exact docs and read for source.";

  const totalCandidateItems =
    matchCandidateCount +
    totalDocCandidates +
    totalSymbolCandidates +
    allRoutes.length +
    allModels.length +
    allEnvVars.length +
    totalTestCandidates;
  const shownCandidateItems = (current: typeof state) =>
    current.files.length +
    current.sources.length +
    current.docs.length +
    current.symbols.length +
    current.routes.length +
    current.models.length +
    current.env.length +
    current.tests.length;

  const compose = (current: typeof state) => {
    let text = render(current);
    if (searchDiagnostic) text += `\n\n${searchDiagnostic}`;
    const omittedTotal = Math.max(0, totalCandidateItems - shownCandidateItems(current));
    const baseEstimate = estimateTokens(text);
    if (omittedTotal > 0 || baseEstimate > budget) {
      const note =
        omittedTotal > 0
          ? [
              "",
              `Omitted ${omittedTotal} lower-ranked item(s) (est. answer ${baseEstimate}/${budget} tokens; budgetMode=${budgetMode}; estimates are chars/4).`,
              recoveryHint,
            ].join("\n")
          : [
              "",
              `Budget mode ${budgetMode}: estimated ${baseEstimate}/${budget} tokens; content preserved in full (estimates are chars/4).`,
              recoveryHint,
            ].join("\n");
      text += note;
    }
    return { text, omitted: omittedTotal };
  };

  const overBudgetTarget = () => estimateTokens(compose(state).text) > budget;

  const groupOrder: Array<keyof typeof state> = [
    "env",
    "models",
    "routes",
    "symbols",
    "tests",
    "docs",
  ];

  // Trim lower-ranked metadata groups first, then lower-ranked file/source
  // records. Soft mode keeps the top essential match; hard mode may remove
  // everything rather than exceed its maximum.
  while (overBudgetTarget()) {
    let removedOne = false;
    for (const group of groupOrder) {
      const arr = state[group] as unknown[];
      if (arr.length > 0) {
        arr.pop();
        removedOne = true;
        break;
      }
    }
    if (!removedOne) break;
  }
  if (budgetMode === "soft") {
    while (overBudgetTarget() && state.files.length > 1) {
      state.files.pop();
    }
    while (overBudgetTarget() && state.sources.length > 1) {
      state.sources.pop();
    }
  } else {
    // Hard mode: drop the lowest-ranked file/source record until only the
    // best complete result remains, then omit it too rather than exceeding.
    while (overBudgetTarget() && state.files.length + state.sources.length > 0) {
      const lastFile = state.files.at(-1);
      const lastSource = state.sources.at(-1);
      if (lastSource && (!lastFile || lastSource.score <= lastFile.score)) {
        state.sources.pop();
      } else {
        state.files.pop();
      }
    }
  }

  const composed = compose(state);
  let text = composed.text;
  const omitted = composed.omitted;
  let omittedChars = 0;
  let truncated = omitted > 0;

  if (budgetMode === "hard" && estimateTokens(text) > budget) {
    // At this point all content items have been omitted; only the generated
    // retrieval note/topic can be trimmed. Source-content chars omitted = 0.
    const fitted = fitTextToBudget(text, budget, recoveryHint, {
      prefixChars: text.length,
    });
    text = fitted.text;
    omittedChars = fitted.omittedChars;
    truncated = true;
  }

  const estimatedTokens = estimateTokens(text);
  const contentPreserved = !truncated && omitted === 0 && omittedChars === 0;
  const recoverable =
    truncated || omitted > 0 || omittedChars > 0 || estimatedTokens > budget;
  const budgetReport: BudgetReport = createBudgetReport({
    requestedBudget: budget,
    estimatedTokens,
    budgetMode,
    truncated,
    omitted,
    omittedChars,
    contentPreserved,
    recoverable,
    ...(recoverable ? { recovery: recoveryHint } : {}),
  });

  const activeFiles = new Set(
    [
      ...state.files.map((m) => m.file),
      ...state.sources.map((m) => m.file),
    ].filter((file) => omittedChars === 0 || text.includes(file)),
  );
  const contextMatches: ContextMatch[] = matches
    .filter((m) => activeFiles.has(m.file))
    .map((m) => ({
      file: m.file,
      score: m.score,
      symbols: m.symbols,
      routes: m.routes,
      envVars: m.envVars,
      models: m.models,
      tests: m.tests,
      docs: state.docs.map((d) => ({
        path: d.path,
        ...(d.heading ? { heading: d.heading } : {}),
        ...(d.anchor ? { anchor: d.anchor } : {}),
        state: d.state,
        explicit: d.explicit,
        ...(d.reasons[0] ? { reason: d.reasons[0] } : {}),
      })),
      ...(m.source ? { source: m.source } : {}),
    }));

  return {
    query,
    topic,
    budget,
    requestedBudget: budget,
    budgetMode,
    estimatedTokens,
    overBudget: budgetReport.overBudget,
    contentPreserved,
    recoverable,
    truncated,
    omitted,
    omittedChars,
    budgetReport,
    matches: contextMatches,
    text,
    search: searchInfo,
  };
}
