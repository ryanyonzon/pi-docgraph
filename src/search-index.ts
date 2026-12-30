import { SEARCH_INDEX_PATH } from "./config.js";
import type { DocgraphConfig, SearchIndexingStats } from "./types.js";
import { safeReadFile, writeGenerated, type FsObserver } from "./security.js";
import { tokenizeSourceLine } from "./search-text.js";
import { sha256 } from "./utils.js";

/** Bump when the persisted search-index schema changes. */
export const SEARCH_INDEX_SCHEMA_VERSION = 1;
/** Bump when tokenization or term normalization changes. */
export const SEARCH_ANALYZER_VERSION = "1";

/** [lineNumber, tokenPositionsWithinFilteredLineTokens]. */
export type SearchPosting = [number, number[]];

export interface SearchIndexedFile {
  hash: string;
  analyzerVersion: string;
  size: number;
  lines: number;
  tokens: number;
  mtimeNs?: string;
  ctimeNs?: string;
  ino?: string;
  dev?: string;
  gitDirty?: boolean;
}

export interface SearchSkippedFile {
  reason: "size" | "binary" | "unreadable";
  size: number;
}

export interface SearchIndex {
  version: number;
  analyzerVersion: string;
  configHash: string;
  generatedAt: string;
  files: Record<string, SearchIndexedFile>;
  skipped: Record<string, SearchSkippedFile>;
  /** term -> repo-relative path -> line/position postings (sorted by line). */
  terms: Record<string, Record<string, SearchPosting[]>>;
}

export interface SearchFileMetadata {
  size: number;
  mtimeNs?: string;
  ctimeNs?: string;
  ino?: string;
  dev?: string;
}

export interface TokenizedSource {
  lines: number;
  tokens: number;
  postings: Record<string, SearchPosting[]>;
}

export function searchConfigHash(
  config: Pick<DocgraphConfig, "exclude" | "indexing">,
): string {
  return sha256(
    JSON.stringify({
      exclude: config.exclude,
      maxAnalysisBytes: config.indexing.maxAnalysisBytes,
    }),
  );
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function ownValue<T>(obj: Record<string, T> | undefined, key: string): T | undefined {
  if (!obj || !hasOwn(obj, key)) return undefined;
  return obj[key];
}

/** Tokenize source text into line/position postings without storing content. */
export function tokenizeSourceContent(content: string): TokenizedSource {
  const lines = content.split(/\r?\n/);
  const postings: Record<string, SearchPosting[]> = Object.create(null);
  let tokens = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineTokens = tokenizeSourceLine(lines[i]!);
    if (lineTokens.length === 0) continue;
    tokens += lineTokens.length;

    const positionsByTerm = new Map<string, number[]>();
    for (let pos = 0; pos < lineTokens.length; pos++) {
      const term = lineTokens[pos]!;
      let positions = positionsByTerm.get(term);
      if (!positions) {
        positions = [];
        positionsByTerm.set(term, positions);
      }
      positions.push(pos);
    }

    const line = i + 1;
    for (const [term, positions] of positionsByTerm) {
      let list = ownValue(postings, term);
      if (!list) {
        list = [];
        postings[term] = list;
      }
      list.push([line, positions]);
    }
  }

  return { lines: lines.length, tokens, postings };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidPosting(value: unknown): value is SearchPosting {
  if (!Array.isArray(value) || value.length !== 2) return false;
  const [line, positions] = value;
  if (typeof line !== "number" || !Number.isInteger(line) || line < 1) return false;
  if (!Array.isArray(positions)) return false;
  return positions.every(
    (p) => typeof p === "number" && Number.isInteger(p) && p >= 0,
  );
}

function validateSearchIndex(value: unknown): value is SearchIndex {
  if (!isPlainObject(value)) return false;
  if (value.version !== SEARCH_INDEX_SCHEMA_VERSION) return false;
  if (value.analyzerVersion !== SEARCH_ANALYZER_VERSION) return false;
  if (typeof value.configHash !== "string" || typeof value.generatedAt !== "string") {
    return false;
  }
  if (!isPlainObject(value.files) || !isPlainObject(value.skipped) || !isPlainObject(value.terms)) {
    return false;
  }

  for (const entry of Object.values(value.files)) {
    if (!isPlainObject(entry)) return false;
    if (
      typeof entry.hash !== "string" ||
      typeof entry.analyzerVersion !== "string" ||
      typeof entry.size !== "number" ||
      typeof entry.lines !== "number" ||
      typeof entry.tokens !== "number"
    ) {
      return false;
    }
    for (const key of ["mtimeNs", "ctimeNs", "ino", "dev"] as const) {
      if (entry[key] !== undefined && typeof entry[key] !== "string") return false;
    }
    if (entry.gitDirty !== undefined && typeof entry.gitDirty !== "boolean") return false;
  }

  for (const skipped of Object.values(value.skipped)) {
    if (!isPlainObject(skipped)) return false;
    if (
      typeof skipped.reason !== "string" ||
      typeof skipped.size !== "number"
    ) {
      return false;
    }
  }

  for (const filesMap of Object.values(value.terms)) {
    if (!isPlainObject(filesMap)) return false;
    for (const postings of Object.values(filesMap)) {
      if (!Array.isArray(postings) || !postings.every(isValidPosting)) return false;
    }
  }

  return true;
}

export interface ReadSearchIndexOptions {
  config?: Pick<DocgraphConfig, "exclude" | "indexing">;
  observer?: FsObserver;
  onRead?: (bytes: number) => void;
}

/**
 * Read and validate the persisted search index. Missing, corrupt, outdated,
 * or config-incompatible indexes are treated as absent so callers rebuild
 * safely rather than trusting stale data.
 */
export function readSearchIndex(
  root: string,
  options: ReadSearchIndexOptions = {},
): SearchIndex | null {
  try {
    const raw = safeReadFile(root, SEARCH_INDEX_PATH, options.observer);
    if (raw === null) return null;
    options.onRead?.(Buffer.byteLength(raw));
    const parsed = JSON.parse(raw) as unknown;
    if (!validateSearchIndex(parsed)) return null;
    if (
      options.config &&
      parsed.configHash !== searchConfigHash(options.config)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function writeSearchIndex(root: string, index: SearchIndex): boolean {
  return writeGenerated(root, SEARCH_INDEX_PATH, JSON.stringify(index));
}

function metadataFieldEqual(
  entry: SearchIndexedFile,
  metadata: SearchFileMetadata,
): boolean {
  return (
    entry.size === metadata.size &&
    entry.mtimeNs === metadata.mtimeNs &&
    entry.ctimeNs === metadata.ctimeNs &&
    entry.ino === metadata.ino &&
    entry.dev === metadata.dev
  );
}

function withMetadata(
  entry: SearchIndexedFile,
  metadata: SearchFileMetadata,
  gitDirty: boolean | undefined,
): SearchIndexedFile {
  return {
    hash: entry.hash,
    analyzerVersion: entry.analyzerVersion,
    size: entry.size,
    lines: entry.lines,
    tokens: entry.tokens,
    ...(metadata.mtimeNs !== undefined ? { mtimeNs: metadata.mtimeNs } : {}),
    ...(metadata.ctimeNs !== undefined ? { ctimeNs: metadata.ctimeNs } : {}),
    ...(metadata.ino !== undefined ? { ino: metadata.ino } : {}),
    ...(metadata.dev !== undefined ? { dev: metadata.dev } : {}),
    ...(gitDirty !== undefined ? { gitDirty } : {}),
  };
}

export interface SearchBuildOutcome {
  index: SearchIndex;
  changed: boolean;
  stats: Omit<SearchIndexingStats, "indexReads" | "indexBytesRead" | "durationMs">;
}

/**
 * Incrementally maintain search postings from the same discovery/metadata
 * inputs as the structural index. Existing per-file postings are reused when
 * filesystem metadata or content hash matches; changed/deleted/renamed paths
 * replace or remove only their own postings.
 */
export class SearchIndexAccumulator {
  private readonly previous: SearchIndex | null;
  private readonly configHash: string;
  private readonly previousFiles: Record<string, SearchIndexedFile>;
  private readonly terms: Record<string, Record<string, SearchPosting[]>>;
  private previousFileTerms: Map<string, Set<string>> | null = null;
  private readonly removedPostingPaths = new Set<string>();
  private readonly processedPaths = new Set<string>();
  private readonly files: Record<string, SearchIndexedFile> = Object.create(null);
  private readonly skipped: Record<string, SearchSkippedFile> = Object.create(null);
  private changed: boolean;
  private filesIndexed = 0;
  private filesReused = 0;
  private cacheHits = 0;
  private cacheMisses = 0;
  private bytesProcessed = 0;

  constructor(previous: SearchIndex | null, configHash: string) {
    this.previous = previous;
    this.configHash = configHash;
    this.previousFiles = previous?.files ?? Object.create(null);
    this.terms = previous ? previous.terms : Object.create(null);
    this.changed = previous === null;
  }

  previousEntry(path: string): SearchIndexedFile | undefined {
    return ownValue(this.previousFiles, path);
  }

  hasProcessed(path: string): boolean {
    return this.processedPaths.has(path);
  }

  recordBytes(bytes: number): void {
    this.bytesProcessed += bytes;
  }

  canReuseMetadata(
    path: string,
    metadata: SearchFileMetadata,
    analyzerVersion: string,
    gitDirty: boolean | undefined,
    changedByGit: boolean,
    metadataTrusted: boolean,
  ): boolean {
    if (!metadataTrusted || changedByGit) return false;
    const prev = ownValue(this.previousFiles, path);
    if (!prev) return false;
    if (prev.analyzerVersion !== analyzerVersion) return false;
    if ((prev.gitDirty ?? undefined) !== (gitDirty ?? undefined)) return false;
    return metadataFieldEqual(prev, metadata);
  }

  reuseMetadata(
    path: string,
    metadata: SearchFileMetadata,
    gitDirty: boolean | undefined,
  ): void {
    const prev = ownValue(this.previousFiles, path);
    if (!prev) return;
    this.files[path] = withMetadata(prev, metadata, gitDirty);
    this.processedPaths.add(path);
    this.filesReused++;
    this.cacheHits++;
  }

  private ensureReverseTerms(): Map<string, Set<string>> {
    if (this.previousFileTerms) return this.previousFileTerms;
    const reverse = new Map<string, Set<string>>();
    for (const [term, filesMap] of Object.entries(this.terms)) {
      for (const path of Object.keys(filesMap)) {
        let termSet = reverse.get(path);
        if (!termSet) {
          termSet = new Set();
          reverse.set(path, termSet);
        }
        termSet.add(term);
      }
    }
    this.previousFileTerms = reverse;
    return reverse;
  }

  private removePostings(path: string): void {
    if (this.removedPostingPaths.has(path)) return;
    this.removedPostingPaths.add(path);
    if (!this.previous) return;
    const reverse = this.ensureReverseTerms();
    const oldTerms = reverse.get(path);
    if (!oldTerms) return;
    for (const term of oldTerms) {
      const filesMap = ownValue(this.terms, term);
      if (!filesMap) continue;
      if (hasOwn(filesMap, path)) delete filesMap[path];
      if (Object.keys(filesMap).length === 0) delete this.terms[term];
    }
    reverse.delete(path);
  }

  reuseByHash(
    path: string,
    hash: string,
    metadata: SearchFileMetadata,
    analyzerVersion: string,
    gitDirty: boolean | undefined,
  ): boolean {
    const prev = ownValue(this.previousFiles, path);
    if (!prev) return false;
    if (prev.hash !== hash || prev.analyzerVersion !== analyzerVersion) return false;
    const updated = withMetadata(
      {
        ...prev,
        size: metadata.size,
      },
      metadata,
      gitDirty,
    );
    if (
      !metadataFieldEqual(prev, metadata) ||
      (prev.gitDirty ?? undefined) !== (gitDirty ?? undefined)
    ) {
      this.changed = true;
    }
    this.files[path] = updated;
    this.processedPaths.add(path);
    this.filesReused++;
    this.cacheHits++;
    return true;
  }

  indexContent(
    path: string,
    content: string,
    hash: string,
    metadata: SearchFileMetadata,
    analyzerVersion: string,
    gitDirty: boolean | undefined,
  ): void {
    this.removePostings(path);
    const tokenized = tokenizeSourceContent(content);
    for (const [term, postings] of Object.entries(tokenized.postings)) {
      let filesMap: Record<string, SearchPosting[]> | undefined = ownValue(
        this.terms,
        term,
      );
      if (!filesMap) {
        const created: Record<string, SearchPosting[]> = Object.create(null);
        this.terms[term] = created;
        filesMap = created;
      }
      filesMap[path] = postings;
    }
    this.files[path] = {
      hash,
      analyzerVersion,
      size: metadata.size,
      lines: tokenized.lines,
      tokens: tokenized.tokens,
      ...(metadata.mtimeNs !== undefined ? { mtimeNs: metadata.mtimeNs } : {}),
      ...(metadata.ctimeNs !== undefined ? { ctimeNs: metadata.ctimeNs } : {}),
      ...(metadata.ino !== undefined ? { ino: metadata.ino } : {}),
      ...(metadata.dev !== undefined ? { dev: metadata.dev } : {}),
      ...(gitDirty !== undefined ? { gitDirty } : {}),
    };
    if (ownValue(this.skipped, path)) {
      delete this.skipped[path];
      this.changed = true;
    }
    this.processedPaths.add(path);
    this.filesIndexed++;
    this.cacheMisses++;
    this.changed = true;
  }

  skipFile(path: string, reason: SearchSkippedFile["reason"], size: number): void {
    const hadPreviousFile = ownValue(this.previousFiles, path) !== undefined;
    if (hadPreviousFile) this.removePostings(path);
    const prevSkipped = this.previous ? ownValue(this.previous.skipped, path) : undefined;
    // Binary content must not enter the search index at all (including path
    // metadata); oversized/unreadable files are reported as skipped limits.
    if (reason === "binary") {
      if (hadPreviousFile || prevSkipped) this.changed = true;
      if (ownValue(this.skipped, path)) delete this.skipped[path];
      this.processedPaths.add(path);
      return;
    }
    if (
      hadPreviousFile ||
      !prevSkipped ||
      prevSkipped.reason !== reason ||
      prevSkipped.size !== size
    ) {
      this.changed = true;
    }
    this.skipped[path] = { reason, size };
    this.processedPaths.add(path);
  }

  finalize(): SearchBuildOutcome {
    let filesRemoved = 0;

    // Remove postings for paths that disappeared or were excluded in this scan.
    for (const path of Object.keys(this.previousFiles)) {
      if (this.processedPaths.has(path)) continue;
      if (ownValue(this.files, path) || ownValue(this.skipped, path)) continue;
      this.removePostings(path);
      filesRemoved++;
      this.changed = true;
    }
    if (this.previous) {
      for (const path of Object.keys(this.previous.skipped)) {
        if (
          ownValue(this.skipped, path) ||
          ownValue(this.files, path) ||
          this.processedPaths.has(path)
        ) {
          continue;
        }
        this.changed = true;
      }
    }

    const resultIndex: SearchIndex =
      !this.changed && this.previous
        ? this.previous
        : {
            version: SEARCH_INDEX_SCHEMA_VERSION,
            analyzerVersion: SEARCH_ANALYZER_VERSION,
            configHash: this.configHash,
            generatedAt: new Date().toISOString(),
            files: this.files,
            skipped: this.skipped,
            terms: this.terms,
          };

    const searchableFiles = Object.keys(this.files).length + Object.keys(this.skipped).length;
    const stats: SearchBuildOutcome["stats"] = {
      searchableFiles,
      filesIndexed: this.filesIndexed,
      filesReused: this.filesReused,
      filesRemoved,
      filesSkipped: Object.keys(this.skipped).length,
      bytesProcessed: this.bytesProcessed,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      totalFiles: Object.keys(resultIndex.files).length,
      totalTerms: Object.keys(resultIndex.terms).length,
    };

    return { index: resultIndex, changed: this.changed, stats };
  }
}

export function createSearchIndexAccumulator(
  previous: SearchIndex | null,
  configHash: string,
): SearchIndexAccumulator {
  return new SearchIndexAccumulator(previous, configHash);
}
