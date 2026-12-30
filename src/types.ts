// ── Version constants ─────────────────────────────────────────────────

export const SCHEMA_VERSION = 2;
export const INDEX_VERSION = 3;
export const MANIFEST_VERSION = 2;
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
  | "unfingerprintable-source";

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
  /** Git revision at the last sync/index, used for change detection. */
  revision: string | null;
  documents: Record<string, DocumentRecord>;
}

// ── Configuration ─────────────────────────────────────────────────────

export interface DocgraphConfig {
  version: number;
  context: {
    defaultBudget: number;
    maximumBudget: number;
  };
  /** Extra exclusion patterns (gitignore-style) applied to discovery. */
  exclude: string[];
  indexing: {
    /** Files larger than this are fingerprinted without AST analysis. */
    maxAnalysisBytes: number;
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
  /** Adapter/schema analysis version used to invalidate cached AST results. */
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

export interface ProjectIndex {
  version: number;
  generatedAt: string;
  /** Git HEAD revision at indexing time, used for incremental change detection. */
  gitRevision: string | null;
  /** Hash of index-affecting configuration (exclusions and analysis limits). */
  configHash: string;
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
  stats: {
    files: number;
    sourceFiles: number;
    testFiles: number;
    symbols: number;
    parsedFiles: number;
    reusedFiles: number;
    filesRead: number;
    filesHashed: number;
    metadataCacheHits: number;
    metadataCacheMisses: number;
    skippedAnalysisFiles: number;
    durationMs: number;
  };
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
}

export interface ContextResult {
  query: string;
  topic: string;
  budget: number;
  estimatedTokens: number;
  truncated: boolean;
  omitted: number;
  matches: ContextMatch[];
  text: string;
}
