// ── Version constants ─────────────────────────────────────────────────

export const SCHEMA_VERSION = 2;
export const INDEX_VERSION = 5;
export const MANIFEST_VERSION = 2;
export const METADATA_CACHE_VERSION = 1;
export const CONFIG_VERSION = 1;
export const METRICS_VERSION = 1;

// ── Documentation ─────────────────────────────────────────────────────

export type DocAudience = "Human" | "AI" | "Both";

export interface DocMetadata {
  purpose: string;
  audience: DocAudience;
  sourceOfTruth: string;
  lastUpdated: string;
  dependsOn: string[];
  referencedBy: string[];
  /** Explicit repo-root-relative source paths (optionally `path#Symbol`). */
  sources: string[];
}

export interface Heading {
  level: number;
  text: string;
  slug: string;
  line: number;
}

export type VerificationState =
  | "verified"
  | "needs-review"
  | "invalid"
  | "unverified";

export interface SourceRef {
  path: string;
  symbol?: string;
  kind: "explicit" | "link" | "mention";
}

export type StructuralIssueKind =
  | "missing-file"
  | "missing-symbol"
  | "broken-link"
  | "unfingerprintable-source"
  | "unreadable-document"
  | "oversized-document";

/** Non-fatal diagnostic collected during discovery, indexing, or analysis. */
export interface Diagnostic {
  kind: string;
  path?: string;
  message: string;
  code?: string;
}

export interface StructuralIssue {
  kind: StructuralIssueKind;
  target: string;
  message: string;
}

export interface DocumentVerification {
  state: VerificationState;
  reviewedAt: string | null;
  reviewedRevision: string | null;
  reviewedBy: "agent" | null;
  reviewedDocHash: string | null;
  /** Source path -> SHA-256 at the time of the explicit review. */
  reviewedSources: Record<string, string> | null;
  note?: string;
}

export interface DocumentRecord {
  path: string;
  title: string;
  hash: string;
  headings: Heading[];
  metadata: DocMetadata;
  refs: SourceRef[];
  /** Resolved source files associated with this document. */
  sources: string[];
  /** SHA-256 fingerprints of resolved source files at analysis time. */
  sourceFingerprints: Record<string, string>;
  /** Filesystem metadata snapshots used for metadata-only staleness checks. */
  sourceMetadata?: Record<string, CachedFileMetadata>;
  /** Filesystem metadata snapshot of the document itself. */
  documentMetadata?: CachedFileMetadata;
  verification: DocumentVerification;
  structural: {
    valid: boolean;
    issues: StructuralIssue[];
    checkedAt: string | null;
  };
}

export interface Manifest {
  version: number;
  generatedAt: string;
  /** Canonical Git commit ID (SHA-1 or SHA-256) at the last sync/index. */
  revision: string | null;
  documents: Record<string, DocumentRecord>;
  /** Discovery/analysis diagnostics collected while building this manifest. */
  diagnostics?: Diagnostic[];
}

// ── Configuration ─────────────────────────────────────────────────────

export type BudgetMode = "soft" | "hard";

export interface BudgetReport {
  requestedBudget: number;
  estimatedTokens: number;
  estimator: string;
  budgetMode: BudgetMode;
  overBudget: boolean;
  contentPreserved: boolean;
  truncated: boolean;
  omitted: number;
  omittedChars: number;
  recoverable: boolean;
  recovery?: string;
}

export interface DocgraphConfig {
  version: number;
  context: {
    defaultBudget: number;
    maximumBudget: number;
    /** Default budget mode for context/read when a call does not specify one. */
    budgetMode: BudgetMode;
  };
  /** Extra exclusion patterns (gitignore-style) applied to discovery. */
  exclude: string[];
  indexing: {
    /** Files larger than this are fingerprinted without AST analysis. */
    maxAnalysisBytes: number;
    /** Documentation files larger than this are rejected as oversized. */
    maxDocumentBytes: number;
  };
  metrics: {
    /** Opt-in local usage metrics. Disabled by default; no metrics writes when false. */
    enabled: boolean;
  };
}

// ── Codebase index ────────────────────────────────────────────────────

export type SymbolKind =
  | "function"
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "const"
  | "method"
  | "component";

export interface SymbolInfo {
  name: string;
  kind: SymbolKind;
  line: number;
  /** Last line of the declaration when known (used for snippet ranges). */
  endLine?: number;
  exported: boolean;
}

export interface RouteInfo {
  method: string;
  path: string;
  line?: number;
  framework?: string;
}

export interface IndexedFile {
  path: string;
  language: string;
  hash: string;
  size: number;
  /** Filesystem cache metadata used to avoid unnecessary reads/hashes. */
  mtimeNs?: string;
  ctimeNs?: string;
  ino?: string;
  dev?: string;
  /**
   * Adapter/schema analysis version used to invalidate cached AST results.
   * Analysis entries are scoped to their source path: adapters may derive
   * path-, extension-, or directory-dependent metadata from `path`.
   */
  analyzerVersion?: string;
  /** Whether this tracked file was dirty relative to HEAD at indexing time. */
  gitDirty?: boolean;
  symbols: SymbolInfo[];
  imports: string[];
  exports: string[];
  routes: RouteInfo[];
  envVars: string[];
  models: string[];
  test: boolean;
}

export interface CachedFileMetadata {
  size: number;
  mtimeNs: string;
  ctimeNs: string;
  ino: string;
  dev: string;
  mode?: number;
}

export interface PackageJsonMetadata {
  name?: string;
  version?: string;
  description?: string;
  main?: string;
  module?: string;
  bin?: string | Record<string, string>;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
  engines?: { node?: string };
}

export interface CachedPackageMetadata {
  hash: string;
  metadata: PackageJsonMetadata | null;
}

export interface CachedWorkspaceConfig {
  path: string;
  hash: string;
  metadata: CachedFileMetadata;
  globs: string[];
  gitDirty?: boolean;
}

export interface CachedIgnoreFile {
  path: string;
  hash: string;
  metadata: CachedFileMetadata;
  lines: string[];
}

export interface CachedConfigFile {
  path: string;
  hash: string;
  metadata: CachedFileMetadata;
  config: DocgraphConfig;
}

export interface IndexMetadataCache {
  version: number;
  packages: Record<string, CachedPackageMetadata>;
  workspaceConfig: CachedWorkspaceConfig | null;
  /** Root .gitignore cache entry (legacy field retained for compatibility). */
  ignoreFile: CachedIgnoreFile | null;
  /** All validated ignore files (root/nested .gitignore and repo excludes). */
  ignoreFiles?: CachedIgnoreFile[];
  configFile: CachedConfigFile | null;
}

export interface ProjectStack {
  languages: Array<{ name: string; files: number }>;
  frameworks: string[];
  runtime: string | null;
  packageManager: string | null;
  dependencies: string[];
  devDependencies: string[];
  commands: Record<string, string>;
  configFiles: string[];
}

export interface SearchIndexingStats {
  /** Searchable files discovered in the current scan. */
  searchableFiles: number;
  /** Files tokenized into search postings during this build. */
  filesIndexed: number;
  /** Files whose existing postings were reused (metadata or content hash). */
  filesReused: number;
  /** Previously indexed files removed from postings (deleted/renamed/excluded). */
  filesRemoved: number;
  /** Current files skipped from search analysis (e.g. oversized/binary). */
  filesSkipped: number;
  /** Source content bytes read or tokenized for search analysis. */
  bytesProcessed: number;
  /** Additional source content reads performed solely for search indexing. */
  sourceReads: number;
  /** Search metadata/content cache hits. */
  cacheHits: number;
  /** Search metadata/content cache misses. */
  cacheMisses: number;
  /** Reads of .docgraph/search-index.json. */
  indexReads: number;
  indexBytesRead: number;
  /** Indexed searchable files and unique terms in the resulting index. */
  totalFiles: number;
  totalTerms: number;
  durationMs: number;
}

export interface DocumentAnalysisStats {
  documents: number;
  documentReads: number;
  documentBytesRead: number;
  sourceFingerprints: number;
  sourceFingerprintCacheHits: number;
  directoryScans: number;
  unreadableDocuments: number;
  oversizedDocuments: number;
}

export interface IndexingStats {
  /** Files discovered by the recursive repository scan (before indexability filters). */
  discoveredFiles: number;
  /** Files included in the searchable code/config index. */
  files: number;
  sourceFiles: number;
  testFiles: number;
  symbols: number;
  /** Files run through the language analysis pipeline (including file-level). */
  parsedFiles: number;
  /** Files analyzed by a language adapter (actual AST parse attempts). */
  astParses: number;
  reusedFiles: number;
  /** Primary indexed-file content reads (includes streamed fingerprints). */
  filesRead: number;
  /** Primary indexed-file bytes read (content or streamed fingerprint). */
  bytesRead: number;
  /** Streaming fingerprint reads of files above `maxAnalysisBytes`. */
  fingerprintReads: number;
  filesHashed: number;
  /** Per-file filesystem/Git metadata cache hits (same-path reuse). */
  metadataCacheHits: number;
  metadataCacheMisses: number;
  /** Additional package.json reads outside the primary indexed-file pass. */
  packageMetadataReads: number;
  packageMetadataCacheHits: number;
  packageMetadataCacheMisses: number;
  workspaceConfigReads: number;
  workspaceConfigCacheHits: number;
  workspaceConfigCacheMisses: number;
  /** Content reads of .docgraph/config.json and .gitignore. */
  configReads: number;
  configCacheHits: number;
  configCacheMisses: number;
  /** Previous .docgraph/index.json cache reads. */
  indexCacheReads: number;
  indexCacheBytesRead: number;
  /** Non-primary content reads (package, workspace, and project config). */
  ancillaryContentReads: number;
  ancillaryBytesRead: number;
  /** lstat/stat/exists/realpath metadata operations during indexing. */
  filesystemStatOperations: number;
  /** Total directory entries yielded by recursive discovery scans. */
  directoryEntriesRead: number;
  skippedAnalysisFiles: number;
  durationMs: number;
  /** Deterministic lexical source-content search indexing metrics. */
  search: SearchIndexingStats;
  /** Manifest/document analysis work performed for this refresh. */
  documentAnalysis?: DocumentAnalysisStats;
}

export interface ProjectIndex {
  version: number;
  /** Non-fatal scan/read diagnostics collected while building the index. */
  diagnostics?: Diagnostic[];
  generatedAt: string;
  /** Canonical full Git HEAD commit ID (40-char SHA-1 or 64-char SHA-256). */
  gitRevision: string | null;
  /** Hash of index-affecting configuration (exclusions and analysis limits). */
  configHash: string;
  /** Cached parsed package/workspace/config metadata validated by content hash. */
  metadataCache: IndexMetadataCache;
  project: {
    name: string | null;
    version: string | null;
    description: string | null;
    workspaces: string[];
    packages: Array<{ path: string; name: string }>;
  };
  stack: ProjectStack;
  directories: Array<{ path: string; files: number }>;
  entryPoints: Array<{ path: string; kind: string }>;
  importantFiles: string[];
  files: Record<string, IndexedFile>;
  dependencies: {
    internal: Array<{ from: string; to: string }>;
  };
  routes: Array<RouteInfo & { file: string }>;
  envVars: Record<string, string[]>;
  models: Array<{ name: string; file: string }>;
  tests: Array<{ file: string; target: string | null }>;
  stats: IndexingStats;
}

// ── Tool plumbing ─────────────────────────────────────────────────────

export interface DocgraphState {
  initialized: boolean;
  schemaVersion: number;
}

export interface DocgraphToolDetails {
  action: string;
  state: DocgraphState;
  error?: string;
  estimatedTokens?: number;
  truncated?: boolean;
  [key: string]: unknown;
}

// ── Context retrieval ─────────────────────────────────────────────────

export interface ContextSourceMatch {
  startLine: number;
  endLine: number;
  matchType: "source-content";
  symbol?: { name: string; kind: string; line: number };
  reason: string;
  matchedTerms: string[];
  exactPhrase: boolean;
  exactIdentifier: boolean;
}

export interface ContextMatch {
  file: string;
  score: number;
  symbols: Array<{ name: string; kind: string; line: number; file: string }>;
  routes: Array<{ method: string; path: string; file: string; line?: number }>;
  envVars: string[];
  models: Array<{ name: string; file: string }>;
  tests: string[];
  docs: Array<{
    path: string;
    heading?: string;
    anchor?: string;
    state: VerificationState;
    reason?: string;
    explicit: boolean;
  }>;
  /** Lexical source-content matches (line ranges, never source duplication). */
  source?: ContextSourceMatch[];
}

export interface ContextSearchInfo {
  executed: boolean;
  reason: string;
  terms: string[];
  candidateFiles: number;
  matchedFiles: number;
  returnedFiles: number;
  returnedSnippets: number;
  indexRead: boolean;
  indexBytesRead: number;
  /** True when a missing/corrupt search index was rebuilt in memory for this query. */
  recovered: boolean;
  sourceReads: number;
  durationMs: number;
  empty: boolean;
}

export interface ContextResult {
  query: string;
  topic: string;
  budget: number;
  requestedBudget: number;
  budgetMode: BudgetMode;
  estimatedTokens: number;
  overBudget: boolean;
  contentPreserved: boolean;
  recoverable: boolean;
  truncated: boolean;
  omitted: number;
  omittedChars: number;
  budgetReport: BudgetReport;
  matches: ContextMatch[];
  text: string;
  search: ContextSearchInfo;
}
