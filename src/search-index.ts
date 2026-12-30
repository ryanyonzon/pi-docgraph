import { resolve } from "node:path";

import { INDEX_PATH, SEARCH_INDEX_PATH } from "./config.js";
import { isIndexable, isSearchablePath } from "./file-policy.js";
import { MAX_METADATA_BYTES } from "./limits.js";
import { validateProjectIndex } from "./metadata-validation.js";
import {
  DEFAULT_EXCLUDED_DIRS,
  ignoreRulesFromCachedFiles,
  isBinaryOrSkipped,
  isIgnored,
  type IgnoreRule,
} from "./scan.js";
import {
  isBinaryPath,
  isDocPath,
  isGeneratedPath,
  isSecretPath,
  safeReadFileBounded,
  safeStatFile,
  validateRepoRelativePath,
  writeGenerated,
  type FsObserver,
} from "./security.js";
import { sanitizeSearchContent } from "./secret-sanitizer.js";
import { tokenizeSourceLine } from "./search-text.js";
import {
  type CachedFileMetadata,
  type DocgraphConfig,
  type IndexedFile,
  type ProjectIndex,
  type SearchIndexingStats,
} from "./types.js";
import { INDEX_VERSION } from "./types.js";
import { sameFileMetadata, sha256 } from "./utils.js";

/** Bump when the persisted search-index schema changes. */
export const SEARCH_INDEX_SCHEMA_VERSION = 2;
/** Bump when file classification/skip policy changes. */
export const SEARCH_INDEX_POLICY_VERSION = 1;
/** Bump when sanitization, tokenization, or term normalization changes. */
export const SEARCH_ANALYZER_VERSION = "2";

export const MAX_SEARCH_INDEX_BYTES = 256 * 1024 * 1024;
/** Bound in-memory validated search indexes retained across repositories. */
export const MAX_VALIDATED_SEARCH_INDEX_CACHE_ENTRIES = 8;
const MAX_SEARCH_FILES = 500_000;
const MAX_SKIPPED_FILES = 500_000;
const MAX_SEARCH_TERMS = 2_000_000;
const MAX_SEARCH_TERM_LENGTH = 512;
const MAX_POSTINGS_PER_TERM_FILE = 1_000_000;
const MAX_POSITIONS_PER_POSTING = 1_000_000;
const MAX_TOTAL_POSTING_OCCURRENCES = 25_000_000;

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
  mtimeNs?: string;
  ctimeNs?: string;
  ino?: string;
  dev?: string;
  mode?: number;
}

export interface SearchIndex {
  version: number;
  policyVersion: number;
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
  mode?: number;
}

export type SkippedFileFreshnessStatus =
  | "current"
  | "stale"
  | "missing"
  | "unverifiable";

export interface SkippedFileFreshnessIssue {
  path: string;
  status: Exclude<SkippedFileFreshnessStatus, "current">;
  previousReason: SearchSkippedFile["reason"];
  detail: string;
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
  // Sanitize recognized inline credentials before any tokenization or
  // positional indexing. Sanitization preserves line structure and never
  // persists sanitized content; only tokens/positions are stored.
  const sanitized = sanitizeSearchContent(content);
  const lines = sanitized.split(/\r?\n/);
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
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSafePositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isSha256Hash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isMetadataString(value: unknown): value is string {
  return typeof value === "string" && /^\d+$/.test(value);
}

function isIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T/.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: Set<string>): boolean {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

const TOP_LEVEL_KEYS = new Set([
  "version",
  "policyVersion",
  "analyzerVersion",
  "configHash",
  "generatedAt",
  "files",
  "skipped",
  "terms",
]);
const FILE_ENTRY_KEYS = new Set([
  "hash",
  "analyzerVersion",
  "size",
  "lines",
  "tokens",
  "mtimeNs",
  "ctimeNs",
  "ino",
  "dev",
  "gitDirty",
]);
const SKIPPED_ENTRY_KEYS = new Set([
  "reason",
  "size",
  "mtimeNs",
  "ctimeNs",
  "ino",
  "dev",
  "mode",
]);

export type SearchIndexValidationFailure =
  | "invalid-schema"
  | "incompatible-version"
  | "incompatible-policy"
  | "incompatible-analyzer"
  | "invalid-config-hash"
  | "invalid-metadata"
  | "invalid-files"
  | "invalid-paths"
  | "invalid-skipped"
  | "stale-skipped"
  | "invalid-terms"
  | "invalid-postings"
  | "missing-file-reference"
  | "fingerprint-mismatch"
  | "config-mismatch"
  | "incompatible-project-index"
  | "limits-exceeded";

export interface SearchIndexValidationOptions {
  config?: Pick<DocgraphConfig, "exclude" | "indexing">;
  configHash?: string;
  projectIndex?: ProjectIndex;
  root?: string;
  observer?: FsObserver;
  /**
   * Compare search-only entries against current filesystem metadata. Strict
   * validation (default true) is required for retrieval; incremental indexing
   * may skip this check because it verifies every discovered search-only file
   * and removes stale entries while rebuilding.
   */
  checkSearchOnlyFreshness?: boolean;
  /**
   * Compare skipped entries against current filesystem metadata. Strict
   * validation (default true) is required for retrieval; incremental indexing
   * may skip this check because it re-evaluates every discovered skipped file
   * and refreshes/removes stale entries while rebuilding.
   */
  checkSkippedFreshness?: boolean;
}

type DetailedValidation =
  | { ok: true; index: SearchIndex }
  | {
      ok: false;
      failure: SearchIndexValidationFailure;
      issues?: SkippedFileFreshnessIssue[];
    };

function failure(
  f: SearchIndexValidationFailure,
  issues?: SkippedFileFreshnessIssue[],
): DetailedValidation {
  return { ok: false, failure: f, ...(issues ? { issues } : {}) };
}

type SkippedEntryFreshnessCheck =
  | { status: "current" }
  | {
      status: Exclude<SkippedFileFreshnessStatus, "current">;
      detail: string;
    };

/**
 * Metadata-only freshness validation for a skipped search entry. Never opens
 * or reads source content; uses the shared containment-checked stat helper.
 */
function checkSkippedEntryFreshness(
  root: string,
  path: string,
  entry: SearchSkippedFile,
  config: Pick<DocgraphConfig, "exclude" | "indexing"> | undefined,
  observer?: FsObserver,
): SkippedEntryFreshnessCheck {
  const stat = safeStatFile(root, path, observer);
  if (!stat.ok) {
    switch (stat.reason) {
      case "missing":
        return { status: "missing", detail: "Recorded file is missing." };
      case "not-a-file":
        return {
          status: "stale",
          detail: "Filesystem object is no longer a regular file.",
        };
      case "metadata-unavailable":
        return {
          status: "unverifiable",
          detail: "Filesystem metadata could not be verified.",
        };
      case "outside-repository":
      case "dangling-symlink":
      case "secret":
      case "directory-symlink":
      case "invalid-path":
      case "binary":
        return {
          status: "stale",
          detail: "Path no longer resolves to an allowed repository file.",
        };
      default:
        return {
          status: "unverifiable",
          detail: "Filesystem metadata could not be verified.",
        };
    }
  }

  const current = stat.metadata;
  if (entry.size !== current.size) {
    return { status: "stale", detail: "File size changed." };
  }
  if (entry.ino !== current.ino || entry.dev !== current.dev) {
    return { status: "stale", detail: "File identity changed." };
  }
  if (entry.mtimeNs !== current.mtimeNs || entry.ctimeNs !== current.ctimeNs) {
    return { status: "stale", detail: "Modification metadata changed." };
  }
  if (entry.mode !== undefined) {
    if (current.mode === undefined) {
      return {
        status: "unverifiable",
        detail: "File mode metadata is unavailable.",
      };
    }
    if (entry.mode !== current.mode) {
      return { status: "stale", detail: "File mode changed." };
    }
  }
  if (
    entry.reason === "size" &&
    config &&
    current.size <= config.indexing.maxAnalysisBytes
  ) {
    return {
      status: "stale",
      detail: "File is now within the indexing size limit.",
    };
  }
  return { status: "current" };
}

function validateSearchPath(
  path: string,
  ignoreRules: IgnoreRule[],
): boolean {
  const validated = validateRepoRelativePath(path);
  if (!validated.ok || validated.path !== path) return false;
  if (!isSearchablePath(path)) return false;
  if (
    isSecretPath(path) ||
    isBinaryPath(path) ||
    isGeneratedPath(path) ||
    isDocPath(path) ||
    isBinaryOrSkipped(path)
  ) {
    return false;
  }
  const segments = path.split("/");
  if (segments.some((segment) => DEFAULT_EXCLUDED_DIRS.has(segment))) return false;
  if (isIgnored(path, false, ignoreRules)) return false;
  return true;
}

function validateSearchIndexDetailed(
  value: unknown,
  options: SearchIndexValidationOptions = {},
): DetailedValidation {
  if (!isPlainObject(value) || !hasOnlyKeys(value, TOP_LEVEL_KEYS)) {
    return failure("invalid-schema");
  }
  if (value.version !== SEARCH_INDEX_SCHEMA_VERSION) {
    return failure("incompatible-version");
  }
  if (value.policyVersion !== SEARCH_INDEX_POLICY_VERSION) {
    return failure("incompatible-policy");
  }
  if (value.analyzerVersion !== SEARCH_ANALYZER_VERSION) {
    return failure("incompatible-analyzer");
  }
  if (!isSha256Hash(value.configHash)) return failure("invalid-config-hash");
  const expectedConfigHash =
    options.configHash ?? (options.config ? searchConfigHash(options.config) : undefined);
  if (expectedConfigHash && value.configHash !== expectedConfigHash) {
    return failure("config-mismatch");
  }
  if (!isIsoTimestamp(value.generatedAt)) return failure("invalid-metadata");
  if (
    !isPlainObject(value.files) ||
    !isPlainObject(value.skipped) ||
    !isPlainObject(value.terms)
  ) {
    return failure("invalid-schema");
  }

  const cachedIgnoreFiles = [
    ...(options.projectIndex?.metadataCache?.ignoreFiles ?? []),
    ...(options.projectIndex?.metadataCache?.ignoreFile
      ? [options.projectIndex.metadataCache.ignoreFile]
      : []),
  ];
  const ignoreRules = ignoreRulesFromCachedFiles(
    cachedIgnoreFiles,
    options.config?.exclude ?? [],
  );

  const fileKeys = Object.keys(value.files);
  if (fileKeys.length > MAX_SEARCH_FILES) return failure("limits-exceeded");
  const fileEntries = new Map<string, SearchIndexedFile>();
  for (const path of fileKeys) {
    if (!validateSearchPath(path, ignoreRules)) return failure("invalid-paths");
    const entry = value.files[path];
    if (!isPlainObject(entry) || !hasOnlyKeys(entry, FILE_ENTRY_KEYS)) {
      return failure("invalid-files");
    }
    if (
      !isSha256Hash(entry.hash) ||
      entry.analyzerVersion !== SEARCH_ANALYZER_VERSION ||
      !isSafeNonNegativeInteger(entry.size) ||
      !isSafePositiveInteger(entry.lines) ||
      !isSafeNonNegativeInteger(entry.tokens)
    ) {
      return failure("invalid-files");
    }
    for (const key of ["mtimeNs", "ctimeNs", "ino", "dev"] as const) {
      if (entry[key] !== undefined && !isMetadataString(entry[key])) {
        return failure("invalid-metadata");
      }
    }
    if (entry.gitDirty !== undefined && typeof entry.gitDirty !== "boolean") {
      return failure("invalid-metadata");
    }
    fileEntries.set(path, entry as unknown as SearchIndexedFile);
  }

  const skippedKeys = Object.keys(value.skipped);
  if (skippedKeys.length > MAX_SKIPPED_FILES) return failure("limits-exceeded");
  const skippedEntries = new Map<string, SearchSkippedFile>();
  for (const path of skippedKeys) {
    if (!validateSearchPath(path, ignoreRules)) return failure("invalid-paths");
    if (fileEntries.has(path)) return failure("invalid-skipped");
    const entry = value.skipped[path];
    if (!isPlainObject(entry) || !hasOnlyKeys(entry, SKIPPED_ENTRY_KEYS)) {
      return failure("invalid-skipped");
    }
    if (
      (entry.reason !== "size" && entry.reason !== "unreadable") ||
      !isSafeNonNegativeInteger(entry.size) ||
      !isMetadataString(entry.mtimeNs) ||
      !isMetadataString(entry.ctimeNs) ||
      !isMetadataString(entry.ino) ||
      !isMetadataString(entry.dev)
    ) {
      return failure("invalid-skipped");
    }
    if (entry.mode !== undefined && !isSafeNonNegativeInteger(entry.mode)) {
      return failure("invalid-skipped");
    }
    skippedEntries.set(path, entry as unknown as SearchSkippedFile);
  }

  if (options.projectIndex) {
    if (
      options.projectIndex.version !== INDEX_VERSION ||
      !isPlainObject(options.projectIndex.files) ||
      typeof options.projectIndex.configHash !== "string"
    ) {
      return failure("incompatible-project-index");
    }
    if (value.configHash !== options.projectIndex.configHash) {
      return failure("config-mismatch");
    }
    const mainFiles = options.projectIndex.files as Record<string, IndexedFile>;
    for (const [path, entry] of fileEntries) {
      const mainEntry = ownValue(mainFiles, path);
      if (isIndexable(path)) {
        if (!mainEntry || typeof mainEntry !== "object") {
          return failure("missing-file-reference");
        }
        if (
          typeof mainEntry.hash !== "string" ||
          mainEntry.hash !== entry.hash ||
          typeof mainEntry.size !== "number" ||
          mainEntry.size !== entry.size
        ) {
          return failure("fingerprint-mismatch");
        }
        for (const key of ["mtimeNs", "ctimeNs", "ino", "dev"] as const) {
          if (
            entry[key] !== undefined &&
            mainEntry[key] !== undefined &&
            entry[key] !== mainEntry[key]
          ) {
            return failure("fingerprint-mismatch");
          }
        }
      } else if (mainEntry) {
        return failure("missing-file-reference");
      } else {
        // Search-only text artifacts are not part of the structural index; use
        // a containment-checked metadata probe (never a content read) and
        // compare exact filesystem identity to reject stale/deleted paths,
        // missing metadata, or secret/symlink aliases.
        if (options.checkSearchOnlyFreshness === false) continue;
        if (!options.root) return failure("invalid-metadata");
        const stat = safeStatFile(options.root, path);
        if (!stat.ok) return failure("missing-file-reference");
        if (!sameFileMetadata(entry, stat.metadata)) {
          return failure("fingerprint-mismatch");
        }
      }
    }
  }

  if (options.checkSkippedFreshness !== false && skippedEntries.size > 0) {
    if (!options.root) return failure("invalid-metadata");
    const issues: SkippedFileFreshnessIssue[] = [];
    for (const [path, entry] of skippedEntries) {
      const freshness = checkSkippedEntryFreshness(
        options.root,
        path,
        entry,
        options.config,
        options.observer,
      );
      if (freshness.status !== "current") {
        issues.push({
          path,
          status: freshness.status,
          previousReason: entry.reason,
          detail: freshness.detail,
        });
      }
    }
    if (issues.length > 0) return failure("stale-skipped", issues);
  }

  const termKeys = Object.keys(value.terms);
  if (termKeys.length > MAX_SEARCH_TERMS) return failure("limits-exceeded");
  const termPattern = new RegExp(`^[a-z0-9]{2,${MAX_SEARCH_TERM_LENGTH}}$`);
  const occurrences = new Map<string, number>();
  let totalOccurrences = 0;

  for (const term of termKeys) {
    if (!termPattern.test(term)) return failure("invalid-terms");
    const filesMap = value.terms[term];
    if (!isPlainObject(filesMap) || Object.keys(filesMap).length === 0) {
      return failure("invalid-terms");
    }
    for (const path of Object.keys(filesMap)) {
      const entry = fileEntries.get(path);
      if (!entry) return failure("missing-file-reference");
      const postings = filesMap[path];
      if (!Array.isArray(postings) || postings.length === 0) {
        return failure("invalid-postings");
      }
      if (
        postings.length > MAX_POSTINGS_PER_TERM_FILE ||
        postings.length > entry.lines
      ) {
        return failure("limits-exceeded");
      }
      let previousLine = 0;
      let fileOccurrences = occurrences.get(path) ?? 0;
      for (const posting of postings) {
        if (!Array.isArray(posting) || posting.length !== 2) {
          return failure("invalid-postings");
        }
        const [line, positions] = posting as [unknown, unknown];
        if (!isSafePositiveInteger(line) || line > entry.lines) {
          return failure("invalid-postings");
        }
        if (line <= previousLine) return failure("invalid-postings");
        previousLine = line;
        if (!Array.isArray(positions) || positions.length === 0) {
          return failure("invalid-postings");
        }
        if (
          positions.length > MAX_POSITIONS_PER_POSTING ||
          positions.length > entry.tokens
        ) {
          return failure("limits-exceeded");
        }
        let previousPosition = -1;
        for (const position of positions) {
          if (
            !isSafeNonNegativeInteger(position) ||
            position >= entry.tokens
          ) {
            return failure("invalid-postings");
          }
          if (position <= previousPosition) return failure("invalid-postings");
          previousPosition = position;
        }
        fileOccurrences += positions.length;
        totalOccurrences += positions.length;
        if (
          fileOccurrences > entry.tokens ||
          totalOccurrences > MAX_TOTAL_POSTING_OCCURRENCES
        ) {
          return failure("limits-exceeded");
        }
      }
      occurrences.set(path, fileOccurrences);
    }
  }
  for (const [path, entry] of fileEntries) {
    if ((occurrences.get(path) ?? 0) !== entry.tokens) {
      return failure("invalid-postings");
    }
  }

  return { ok: true, index: normalizeSearchIndex(value as unknown as SearchIndex) };
}

function normalizeSearchIndex(index: SearchIndex): SearchIndex {
  const files: Record<string, SearchIndexedFile> = Object.create(null);
  for (const [path, entry] of Object.entries(index.files)) {
    files[path] = {
      hash: entry.hash,
      analyzerVersion: entry.analyzerVersion,
      size: entry.size,
      lines: entry.lines,
      tokens: entry.tokens,
      ...(entry.mtimeNs !== undefined ? { mtimeNs: entry.mtimeNs } : {}),
      ...(entry.ctimeNs !== undefined ? { ctimeNs: entry.ctimeNs } : {}),
      ...(entry.ino !== undefined ? { ino: entry.ino } : {}),
      ...(entry.dev !== undefined ? { dev: entry.dev } : {}),
      ...(entry.gitDirty !== undefined ? { gitDirty: entry.gitDirty } : {}),
    };
  }
  const skipped: Record<string, SearchSkippedFile> = Object.create(null);
  for (const [path, entry] of Object.entries(index.skipped)) {
    skipped[path] = {
      reason: entry.reason,
      size: entry.size,
      ...(entry.mtimeNs !== undefined ? { mtimeNs: entry.mtimeNs } : {}),
      ...(entry.ctimeNs !== undefined ? { ctimeNs: entry.ctimeNs } : {}),
      ...(entry.ino !== undefined ? { ino: entry.ino } : {}),
      ...(entry.dev !== undefined ? { dev: entry.dev } : {}),
      ...(entry.mode !== undefined ? { mode: entry.mode } : {}),
    };
  }
  const terms: Record<string, Record<string, SearchPosting[]>> = Object.create(null);
  for (const [term, filesMap] of Object.entries(index.terms)) {
    const normalizedFiles: Record<string, SearchPosting[]> = Object.create(null);
    for (const [path, postings] of Object.entries(filesMap)) {
      normalizedFiles[path] = postings.map(([line, positions]) => [
        line,
        [...positions],
      ]);
    }
    terms[term] = normalizedFiles;
  }
  return {
    version: index.version,
    policyVersion: index.policyVersion,
    analyzerVersion: index.analyzerVersion,
    configHash: index.configHash,
    generatedAt: index.generatedAt,
    files,
    skipped,
    terms,
  };
}

/** Validate structural shape, internal posting consistency, and safety rules. */
export function validateSearchIndex(
  value: unknown,
  options: SearchIndexValidationOptions = {},
): value is SearchIndex {
  return validateSearchIndexDetailed(value, options).ok;
}

export interface ReadSearchIndexOptions {
  config?: Pick<DocgraphConfig, "exclude" | "indexing">;
  configHash?: string;
  /** Validated structural index used for cross-reference checks. */
  projectIndex?: ProjectIndex | null;
  /** Content fingerprint of the main index for validated-read caching. */
  projectIndexKey?: string;
  /** Compare search-only entries against current metadata (default true). */
  checkSearchOnlyFreshness?: boolean;
  /** Compare skipped entries against current metadata (default true). */
  checkSkippedFreshness?: boolean;
  observer?: FsObserver;
  onRead?: (bytes: number) => void;
}

export interface SearchIndexReadResult {
  index: SearchIndex | null;
  failure:
    | SearchIndexValidationFailure
    | "missing"
    | "corrupt-json"
    | "index-too-large"
    | null;
  /** Affected paths when skipped-entry metadata is stale or unverifiable. */
  issues?: SkippedFileFreshnessIssue[];
}

function readProjectIndexForValidation(
  root: string,
  observer?: FsObserver,
): ProjectIndex | null {
  try {
    const read = safeReadFileBounded(root, INDEX_PATH, MAX_METADATA_BYTES, observer);
    if (!read.ok) return null;
    const parsed = JSON.parse(read.content) as unknown;
    const validated = validateProjectIndex(parsed);
    return validated.ok ? validated.index : null;
  } catch {
    return null;
  }
}

interface ValidatedSearchIndexCacheEntry {
  searchMetadata: CachedFileMetadata;
  configKey: string;
  projectConfigHash: string;
  projectIndexKey: string;
  config?: Pick<DocgraphConfig, "exclude" | "indexing">;
  index: SearchIndex;
}

const validatedSearchIndexCache = new Map<string, ValidatedSearchIndexCacheEntry>();

/** Clear the in-memory validated search-index cache (used by tests). */
export function clearSearchIndexReadCache(): void {
  validatedSearchIndexCache.clear();
}

/** Insert/refresh an LRU entry and evict the oldest roots beyond the bound. */
function setValidatedSearchIndexCache(
  root: string,
  entry: ValidatedSearchIndexCacheEntry,
): void {
  validatedSearchIndexCache.delete(root);
  validatedSearchIndexCache.set(root, entry);
  while (validatedSearchIndexCache.size > MAX_VALIDATED_SEARCH_INDEX_CACHE_ENTRIES) {
    const oldest = validatedSearchIndexCache.keys().next().value;
    if (oldest === undefined) break;
    validatedSearchIndexCache.delete(oldest);
  }
}

function cachedSearchFreshnessValid(
  index: SearchIndex,
  root: string,
  config: Pick<DocgraphConfig, "exclude" | "indexing"> | undefined,
  observer?: FsObserver,
): boolean {
  for (const [path, entry] of Object.entries(index.files)) {
    if (isIndexable(path)) continue;
    const stat = safeStatFile(root, path, observer);
    if (!stat.ok || !sameFileMetadata(entry, stat.metadata)) return false;
  }
  for (const [path, entry] of Object.entries(index.skipped)) {
    const freshness = checkSkippedEntryFreshness(root, path, entry, config, observer);
    if (freshness.status !== "current") return false;
  }
  return true;
}

/** Read the search index while reporting why an invalid index was rejected. */
export function readSearchIndexResult(
  root: string,
  options: ReadSearchIndexOptions = {},
): SearchIndexReadResult {
  const cacheRoot = resolve(root);
  try {
    const configKey =
      options.configHash ??
      (options.config ? searchConfigHash(options.config) : "");
    const cacheable =
      options.checkSearchOnlyFreshness !== false &&
      options.checkSkippedFreshness !== false &&
      typeof options.projectIndexKey === "string" &&
      options.projectIndexKey.length > 0 &&
      options.projectIndex !== undefined &&
      options.projectIndex !== null &&
      options.config !== undefined;
    if (cacheable) {
      const cached = validatedSearchIndexCache.get(cacheRoot);
      if (cached) {
        const stat = safeStatFile(root, SEARCH_INDEX_PATH, options.observer);
        const matches =
          stat.ok &&
          sameFileMetadata(cached.searchMetadata, stat.metadata) &&
          cached.configKey === configKey &&
          cached.projectIndexKey === options.projectIndexKey &&
          cached.projectConfigHash === (options.projectIndex?.configHash ?? "") &&
          cachedSearchFreshnessValid(cached.index, root, cached.config, options.observer);
        if (matches) {
          // Refresh LRU position on a validated cache hit.
          validatedSearchIndexCache.delete(cacheRoot);
          validatedSearchIndexCache.set(cacheRoot, cached);
          return { index: cached.index, failure: null };
        }
        validatedSearchIndexCache.delete(cacheRoot);
      }
    }

    const read = safeReadFileBounded(
      root,
      SEARCH_INDEX_PATH,
      MAX_SEARCH_INDEX_BYTES,
      options.observer,
    );
    if (!read.ok) {
      return {
        index: null,
        failure: read.reason === "too-large" ? "index-too-large" : "missing",
      };
    }
    const raw = read.content;
    const bytes = Buffer.byteLength(raw);
    options.onRead?.(read.bytes);
    if (read.bytes > MAX_SEARCH_INDEX_BYTES || bytes > MAX_SEARCH_INDEX_BYTES) {
      return { index: null, failure: "index-too-large" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return { index: null, failure: "corrupt-json" };
    }

    let projectIndex: ProjectIndex | undefined;
    if (options.projectIndex !== undefined) {
      if (options.projectIndex === null) {
        return { index: null, failure: "incompatible-project-index" };
      }
      projectIndex = options.projectIndex;
    } else {
      const loaded = readProjectIndexForValidation(root, options.observer);
      if (!loaded) {
        return { index: null, failure: "incompatible-project-index" };
      }
      projectIndex = loaded;
    }

    const validated = validateSearchIndexDetailed(parsed, {
      config: options.config,
      projectIndex,
      root,
      observer: options.observer,
      checkSearchOnlyFreshness: options.checkSearchOnlyFreshness,
      checkSkippedFreshness: options.checkSkippedFreshness,
    });
    if (!validated.ok) {
      validatedSearchIndexCache.delete(cacheRoot);
      return {
        index: null,
        failure: validated.failure,
        ...(validated.issues ? { issues: validated.issues } : {}),
      };
    }
    if (
      cacheable &&
      options.projectIndexKey &&
      options.config &&
      options.projectIndex &&
      read.metadata
    ) {
      setValidatedSearchIndexCache(cacheRoot, {
        searchMetadata: read.metadata,
        configKey,
        projectConfigHash: options.projectIndex.configHash ?? "",
        projectIndexKey: options.projectIndexKey,
        config: options.config,
        index: validated.index,
      });
    }
    return { index: validated.index, failure: null };
  } catch {
    validatedSearchIndexCache.delete(cacheRoot);
    return { index: null, failure: "missing" };
  }
}

/**
 * Read and validate the persisted search index. Missing, corrupt, outdated,
 * inconsistent, or config-incompatible indexes are treated as absent so
 * callers rebuild safely rather than trusting stale data.
 */
export function readSearchIndex(
  root: string,
  options: ReadSearchIndexOptions = {},
): SearchIndex | null {
  return readSearchIndexResult(root, options).index;
}

export function writeSearchIndex(root: string, index: SearchIndex): boolean {
  return writeGenerated(root, SEARCH_INDEX_PATH, JSON.stringify(index));
}

function sameSkippedEntry(
  left: SearchSkippedFile,
  right: SearchSkippedFile,
): boolean {
  return (
    left.reason === right.reason &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs &&
    left.ino === right.ino &&
    left.dev === right.dev &&
    left.mode === right.mode
  );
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
  stats: Omit<
    SearchIndexingStats,
    "indexReads" | "indexBytesRead" | "durationMs" | "sourceReads"
  >;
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

  skipFile(
    path: string,
    reason: SearchSkippedFile["reason"],
    metadata: SearchFileMetadata,
  ): void {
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
    const entry: SearchSkippedFile = {
      reason,
      size: metadata.size,
      ...(metadata.mtimeNs !== undefined ? { mtimeNs: metadata.mtimeNs } : {}),
      ...(metadata.ctimeNs !== undefined ? { ctimeNs: metadata.ctimeNs } : {}),
      ...(metadata.ino !== undefined ? { ino: metadata.ino } : {}),
      ...(metadata.dev !== undefined ? { dev: metadata.dev } : {}),
      ...(metadata.mode !== undefined ? { mode: metadata.mode } : {}),
    };
    if (
      hadPreviousFile ||
      !prevSkipped ||
      !sameSkippedEntry(prevSkipped, entry)
    ) {
      this.changed = true;
    }
    this.skipped[path] = entry;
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
            policyVersion: SEARCH_INDEX_POLICY_VERSION,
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
