import { isTestPath } from "./file-policy.js";
import { normalizeAlnum, tokenizeQuery, tokenizeText } from "./search-text.js";
import type { SearchIndex, SearchPosting } from "./search-index.js";
import type { IndexedFile, ProjectIndex, SymbolInfo } from "./types.js";

export interface SourceSnippet {
  startLine: number;
  endLine: number;
  symbol?: { name: string; kind: string; line: number };
  reason: string;
  matchedTerms: string[];
}

export interface SourceFileMatch {
  file: string;
  score: number;
  matchedTerms: string[];
  coverage: number;
  exactPhrase: boolean;
  exactIdentifier: boolean;
  snippets: SourceSnippet[];
}

export interface SourceSearchResult {
  files: SourceFileMatch[];
  terms: string[];
  candidateFiles: number;
  matchedFiles: number;
  returnedFiles: number;
  returnedSnippets: number;
  empty: boolean;
}

export interface SourceSearchOptions {
  projectIndex?: ProjectIndex | null;
  changedPaths?: Set<string>;
  maxResults?: number;
  maxSnippetsPerFile?: number;
  maxSnippetsTotal?: number;
}

const MAX_CANDIDATE_FILES = 500;
const MAX_RESULTS = 5;
const MAX_SNIPPETS_PER_FILE = 2;
const MAX_SNIPPETS_TOTAL = 6;
const LINE_MERGE_GAP = 2;
const MAX_SYMBOL_RANGE_LINES = 80;
const MIN_RELEVANCE_SCORE = 0.25;

interface Candidate {
  file: string;
  postingsByTerm: Map<string, SearchPosting[]>;
  lineMap: Map<number, Map<string, number[]>>;
  matchedTerms: string[];
  coverage: number;
  maxRun: number;
  exactPhrase: boolean;
  exactIdentifier: boolean;
  exactSymbol: boolean;
  score: number;
}

function postingsForFile(
  postings: SearchPosting[] | undefined,
): SearchPosting[] | undefined {
  return postings && postings.length > 0 ? postings : undefined;
}

function buildLineMap(
  matchedTerms: string[],
  postingsByTerm: Map<string, SearchPosting[]>,
): Map<number, Map<string, number[]>> {
  const lines = new Map<number, Map<string, number[]>>();
  for (const term of matchedTerms) {
    const postings = postingsByTerm.get(term);
    if (!postings) continue;
    for (const [line, positions] of postings) {
      let byTerm = lines.get(line);
      if (!byTerm) {
        byTerm = new Map();
        lines.set(line, byTerm);
      }
      byTerm.set(term, positions);
    }
  }
  return lines;
}

function longestPhraseRun(
  terms: string[],
  lineMap: Map<number, Map<string, number[]>>,
): number {
  let maxRun = 0;
  for (const byTerm of lineMap.values()) {
    for (let start = 0; start < terms.length; start++) {
      const positions = byTerm.get(terms[start]!);
      if (!positions) continue;
      for (const position of positions) {
        let run = 1;
        let expected = position + 1;
        for (let next = start + 1; next < terms.length; next++) {
          const nextPositions = byTerm.get(terms[next]!);
          if (!nextPositions || !nextPositions.includes(expected)) break;
          run++;
          expected++;
        }
        if (run > maxRun) maxRun = run;
      }
    }
  }
  return maxRun;
}

function symbolEnd(symbol: SymbolInfo): number {
  return symbol.endLine ?? symbol.line;
}

function findContainingSymbol(
  entry: IndexedFile | undefined,
  line: number,
): SymbolInfo | null {
  if (!entry) return null;
  let best: SymbolInfo | null = null;
  let bestSpan = Infinity;
  for (const symbol of entry.symbols) {
    const end = symbolEnd(symbol);
    if (line < symbol.line || line > end) continue;
    const span = end - symbol.line;
    if (
      span < bestSpan ||
      (span === bestSpan && best !== null && symbol.line > best.line)
    ) {
      best = symbol;
      bestSpan = span;
    }
  }
  return best;
}

function sameSymbol(a: SymbolInfo | null, b: SymbolInfo | null): boolean {
  return !!a && !!b && a.name === b.name && a.line === b.line;
}

interface LineCluster {
  startLine: number;
  endLine: number;
  lines: number[];
  terms: Set<string>;
  symbol: SymbolInfo | null;
}

function buildClusters(
  lineMap: Map<number, Map<string, number[]>>,
  entry: IndexedFile | undefined,
): LineCluster[] {
  const sortedLines = [...lineMap.keys()].sort((a, b) => a - b);
  const clusters: LineCluster[] = [];

  for (const line of sortedLines) {
    const lineTerms = new Set(lineMap.get(line)?.keys() ?? []);
    const symbol = findContainingSymbol(entry, line);
    const last = clusters[clusters.length - 1];
    const lastLine = last?.lines[last.lines.length - 1];
    const sameSymbolCluster = last && sameSymbol(last.symbol, symbol);
    const adjacent =
      last &&
      !last.symbol &&
      !symbol &&
      lastLine !== undefined &&
      line - lastLine <= LINE_MERGE_GAP;

    if (last && (sameSymbolCluster || adjacent)) {
      last.lines.push(line);
      last.startLine = Math.min(last.startLine, line);
      last.endLine = Math.max(last.endLine, line);
      for (const term of lineTerms) last.terms.add(term);
    } else {
      clusters.push({
        startLine: line,
        endLine: line,
        lines: [line],
        terms: lineTerms,
        symbol,
      });
    }
  }

  // Expand each cluster to its containing symbol range when that range is
  // useful and bounded; otherwise keep the exact matched-line span.
  for (const cluster of clusters) {
    if (cluster.symbol) {
      const end = symbolEnd(cluster.symbol);
      const span = end - cluster.symbol.line + 1;
      if (span <= MAX_SYMBOL_RANGE_LINES) {
        cluster.startLine = cluster.symbol.line;
        cluster.endLine = end;
      }
    }
  }

  // Merge overlapping ranges (e.g. clusters expanded to overlapping symbols).
  const merged: LineCluster[] = [];
  for (const cluster of clusters.sort((a, b) => a.startLine - b.startLine)) {
    const prev = merged[merged.length - 1];
    if (prev && cluster.startLine <= prev.endLine) {
      prev.endLine = Math.max(prev.endLine, cluster.endLine);
      prev.lines = [...new Set([...prev.lines, ...cluster.lines])].sort((a, b) => a - b);
      for (const term of cluster.terms) prev.terms.add(term);
      if (!sameSymbol(prev.symbol, cluster.symbol)) prev.symbol = null;
    } else {
      merged.push({
        ...cluster,
        lines: [...cluster.lines],
        terms: new Set(cluster.terms),
      });
    }
  }
  return merged;
}

function buildReason(
  matchedTerms: string[],
  queryTerms: string[],
  clusterTerms: Set<string>,
  exactPhrase: boolean,
  exactIdentifier: boolean,
  exactSymbol: boolean,
): string {
  const clusterMatched = queryTerms.filter((t) => clusterTerms.has(t));
  const parts: string[] = [];
  if (exactPhrase) parts.push("exact phrase");
  if (exactIdentifier) parts.push("exact identifier");
  if (exactSymbol) parts.push("exact symbol");
  const label = clusterMatched.length > 0 ? clusterMatched : matchedTerms;
  const count = label.length;
  const noun = queryTerms.length === 1 ? "term" : "terms";
  parts.push(`matched ${label.join(", ")} (${count}/${queryTerms.length} ${noun})`);
  return parts.join("; ");
}

function scoreCandidate(
  file: string,
  terms: string[],
  queryHasWhitespace: boolean,
  postingsByTerm: Map<string, SearchPosting[]>,
  index: SearchIndex,
  fileCount: number,
  avgDocLength: number,
  projectIndex: ProjectIndex | null,
  changedPaths: Set<string> | undefined,
): Candidate | null {
  const matchedTerms = terms.filter((term) => postingsByTerm.has(term));
  if (matchedTerms.length === 0) return null;
  const minMatched = terms.length === 1 ? 1 : Math.min(2, terms.length);
  if (matchedTerms.length < minMatched) return null;
  const coverage = matchedTerms.length / terms.length;
  if (terms.length > 1 && coverage < 0.5) return null;

  const fileEntry = index.files[file];
  const docLength = Math.max(1, fileEntry?.tokens ?? 1);
  const k1 = 1.2;
  const b = 0.75;
  let bm25 = 0;
  for (const term of matchedTerms) {
    const postings = postingsByTerm.get(term)!;
    let tf = 0;
    for (const posting of postings) tf += posting[1].length;
    const termFiles =
      Object.prototype.hasOwnProperty.call(index.terms, term) ? index.terms[term] : undefined;
    const df = termFiles ? Object.keys(termFiles).length : 0;
    const idf = Math.log(1 + (fileCount - df + 0.5) / (df + 0.5));
    const norm = tf * (k1 + 1) / (tf + k1 * (1 - b + b * (docLength / avgDocLength)));
    bm25 += idf * norm;
  }

  const lineMap = buildLineMap(matchedTerms, postingsByTerm);
  const maxRun = terms.length >= 2 ? longestPhraseRun(terms, lineMap) : 0;
  const exactPhrase = terms.length >= 2 && maxRun === terms.length;
  const queryAlnum = normalizeAlnum(terms.join(" "));
  const symbolEntry = projectIndex?.files[file];
  const exactSymbol =
    !!symbolEntry &&
    symbolEntry.symbols.some((s) => {
      const base = s.name.split(".").pop() ?? s.name;
      return (
        normalizeAlnum(s.name) === queryAlnum ||
        normalizeAlnum(base) === queryAlnum
      );
    });
  const exactIdentifier = exactPhrase && !queryHasWhitespace;

  let score = bm25 * 10 * (0.5 + 0.5 * coverage) * coverage;
  if (terms.length >= 2 && maxRun >= 2) {
    score *= 1 + 0.5 * (maxRun / terms.length);
  }
  if (exactPhrase) score += 25;
  if (exactIdentifier) score += 20;
  if (exactSymbol) score += 15;

  const pathTerms = new Set(tokenizeText(file));
  for (const term of matchedTerms) {
    if (pathTerms.has(term)) score += 1.5;
  }
  if (changedPaths?.has(file)) score += 0.5;

  const isTest =
    projectIndex?.files[file]?.test ?? isTestPath(file);
  if (isTest) score *= 0.35;

  if (score < MIN_RELEVANCE_SCORE && !exactPhrase && !exactIdentifier && !exactSymbol) {
    return null;
  }

  return {
    file,
    postingsByTerm,
    lineMap,
    matchedTerms,
    coverage,
    maxRun,
    exactPhrase,
    exactIdentifier,
    exactSymbol,
    score,
  };
}

function buildSnippets(
  candidate: Candidate,
  terms: string[],
  projectIndex: ProjectIndex | null,
  maxSnippetsPerFile: number,
): SourceSnippet[] {
  const entry = projectIndex?.files[candidate.file];
  const clusters = buildClusters(candidate.lineMap, entry);
  const scored = clusters
    .map((cluster) => ({
      cluster,
      score: cluster.terms.size * 10 + cluster.lines.length,
    }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.cluster.startLine - b.cluster.startLine ||
        a.cluster.endLine - b.cluster.endLine,
    )
    .slice(0, maxSnippetsPerFile)
    .sort((a, b) => a.cluster.startLine - b.cluster.startLine);

  return scored.map(({ cluster }) => ({
    startLine: cluster.startLine,
    endLine: cluster.endLine,
    ...(cluster.symbol
      ? {
          symbol: {
            name: cluster.symbol.name,
            kind: cluster.symbol.kind,
            line: cluster.symbol.line,
          },
        }
      : {}),
    reason: buildReason(
      candidate.matchedTerms,
      terms,
      cluster.terms,
      candidate.exactPhrase,
      candidate.exactIdentifier,
      candidate.exactSymbol,
    ),
    matchedTerms: terms.filter((t) => cluster.terms.has(t)),
  }));
}

/**
 * Deterministic lexical search against the persisted search index. Never reads
 * source files; results reference exact line ranges and symbols from metadata.
 */
export function searchSourceIndex(
  index: SearchIndex,
  query: string,
  options: SourceSearchOptions = {},
): SourceSearchResult {
  const terms = tokenizeQuery(query);
  if (terms.length === 0) {
    return {
      files: [],
      terms,
      candidateFiles: 0,
      matchedFiles: 0,
      returnedFiles: 0,
      returnedSnippets: 0,
      empty: true,
    };
  }

  const queryHasWhitespace = /\s/.test(query.trim());
  const matchedFiles = new Map<string, Map<string, SearchPosting[]>>();
  for (const term of terms) {
    const filesMap = Object.prototype.hasOwnProperty.call(index.terms, term)
      ? index.terms[term]
      : undefined;
    if (!filesMap) continue;
    for (const [file, postings] of Object.entries(filesMap)) {
      const valid = postingsForFile(postings);
      if (!valid) continue;
      let byTerm = matchedFiles.get(file);
      if (!byTerm) {
        byTerm = new Map();
        matchedFiles.set(file, byTerm);
      }
      byTerm.set(term, valid);
    }
  }

  const candidateFiles = matchedFiles.size;
  if (candidateFiles === 0) {
    return {
      files: [],
      terms,
      candidateFiles: 0,
      matchedFiles: 0,
      returnedFiles: 0,
      returnedSnippets: 0,
      empty: true,
    };
  }

  // Bound candidate scoring deterministically for very broad terms.
  let candidates = [...matchedFiles.entries()];
  if (candidates.length > MAX_CANDIDATE_FILES) {
    candidates = candidates
      .map(([file, byTerm]) => {
        let occurrences = 0;
        for (const postings of byTerm.values()) {
          for (const posting of postings) occurrences += posting[1].length;
        }
        return { file, byTerm, termCount: byTerm.size, occurrences };
      })
      .sort(
        (a, b) =>
          b.termCount - a.termCount ||
          b.occurrences - a.occurrences ||
          a.file.localeCompare(b.file),
      )
      .slice(0, MAX_CANDIDATE_FILES)
      .map((c) => [c.file, c.byTerm] as const);
  }

  const fileCount = Math.max(1, Object.keys(index.files).length);
  let totalTokens = 0;
  for (const entry of Object.values(index.files)) totalTokens += entry.tokens;
  const avgDocLength = Math.max(1, totalTokens / fileCount);

  const scored: Candidate[] = [];
  for (const [file, byTerm] of candidates) {
    const candidate = scoreCandidate(
      file,
      terms,
      queryHasWhitespace,
      byTerm,
      index,
      fileCount,
      avgDocLength,
      options.projectIndex ?? null,
      options.changedPaths,
    );
    if (candidate) scored.push(candidate);
  }

  scored.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  const matched = scored.length;
  const maxResults = Math.max(1, options.maxResults ?? MAX_RESULTS);
  const maxSnippetsPerFile = Math.max(1, options.maxSnippetsPerFile ?? MAX_SNIPPETS_PER_FILE);
  const maxSnippetsTotal = Math.max(1, options.maxSnippetsTotal ?? MAX_SNIPPETS_TOTAL);

  let remainingSnippets = maxSnippetsTotal;
  const results: SourceFileMatch[] = [];
  for (const candidate of scored) {
    if (results.length >= maxResults || remainingSnippets <= 0) break;
    const snippets = buildSnippets(
      candidate,
      terms,
      options.projectIndex ?? null,
      Math.min(maxSnippetsPerFile, remainingSnippets),
    );
    if (snippets.length === 0) continue;
    remainingSnippets -= snippets.length;
    results.push({
      file: candidate.file,
      score: candidate.score,
      matchedTerms: candidate.matchedTerms,
      coverage: candidate.coverage,
      exactPhrase: candidate.exactPhrase,
      exactIdentifier: candidate.exactIdentifier,
      snippets,
    });
  }

  return {
    files: results,
    terms,
    candidateFiles,
    matchedFiles: matched,
    returnedFiles: results.length,
    returnedSnippets: results.reduce((sum, f) => sum + f.snippets.length, 0),
    empty: results.length === 0,
  };
}
