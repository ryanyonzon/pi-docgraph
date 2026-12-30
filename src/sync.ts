import { INDEX_PATH, MANIFEST_PATH } from "./config.js";
import {
  buildManifest,
  createDocumentAnalysisStats,
  loadManifestDetailed,
  recordReview,
  writeManifest,
  type ReviewRecord,
} from "./documents.js";
import { buildIndexWithSearch, readIndexDetailed, writeIndex } from "./indexer.js";
import { withRepoLock } from "./lock.js";
import {
  SEARCH_ANALYZER_VERSION,
  SEARCH_INDEX_POLICY_VERSION,
  SEARCH_INDEX_SCHEMA_VERSION,
  writeSearchIndex,
  type SearchIndex,
} from "./search-index.js";
import { safeExists } from "./security.js";
import {
  buildStatusReport,
  collectChangedFiles,
  evaluateStatusFreshness,
  type StatusReport,
} from "./health.js";
import {
  INDEX_VERSION,
  MANIFEST_VERSION,
  METADATA_CACHE_VERSION,
  type Diagnostic,
  type IndexingStats,
  type Manifest,
  type ProjectIndex,
  type SearchIndexingStats,
} from "./types.js";

function missingPersistenceError(kind: "index" | "manifest"): Error {
  return new Error(
    `Failed to persist Docgraph ${kind} (.docgraph/${kind}.json). Check repository write permissions.`,
  );
}

function missingSearchPersistenceError(): Error {
  return new Error(
    "Failed to persist Docgraph search index (.docgraph/search-index.json). Check repository write permissions.",
  );
}

function manifestSourceFingerprints(manifest: Manifest | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!manifest) return out;
  for (const doc of Object.values(manifest.documents)) {
    for (const [path, hash] of Object.entries(doc.sourceFingerprints ?? {})) {
      out[path] = hash;
    }
  }
  return out;
}

export interface WorkspaceSnapshot {
  index: ProjectIndex;
  manifest: Manifest;
  oldIndex: ProjectIndex | null;
  changedFiles: ReturnType<typeof collectChangedFiles>;
  report: StatusReport;
  searchIndex: SearchIndex;
  searchChanged: boolean;
}

export interface RefreshOptions {
  write?: boolean;
  force?: boolean;
  createManifest?: boolean;
}

export function isInitialized(root: string): boolean {
  return safeExists(root, INDEX_PATH) && safeExists(root, MANIFEST_PATH);
}

function refreshWorkspaceInternal(
  root: string,
  opts: RefreshOptions = {},
): WorkspaceSnapshot {
  const write = opts.write !== false;
  const indexLoad = readIndexDetailed(root);
  const oldIndex = indexLoad.index;
  const manifestLoad = loadManifestDetailed(root);
  const existingManifest = manifestLoad.manifest;
  const loadDiagnostics: Diagnostic[] = [];
  if (indexLoad.failure && indexLoad.failure !== "missing") {
    loadDiagnostics.push({
      kind: `index-${indexLoad.failure}`,
      path: INDEX_PATH,
      message: `Persisted index could not be used (${indexLoad.failure}); rebuilding from source.`,
    });
  }
  if (manifestLoad.failure && manifestLoad.failure !== "missing") {
    loadDiagnostics.push({
      kind: `manifest-${manifestLoad.failure}`,
      path: MANIFEST_PATH,
      message: `Persisted manifest could not be used (${manifestLoad.failure}); rebuilding from source.`,
    });
  }
  const built = buildIndexWithSearch(root, {
    previous: oldIndex,
    force: opts.force,
    write: false,
  });
  const index = built.index;
  const documentStats = createDocumentAnalysisStats();
  const manifest = buildManifest(root, index, existingManifest, documentStats);
  index.stats.documentAnalysis = documentStats;
  const changedFiles = collectChangedFiles(
    root,
    oldIndex,
    index,
    existingManifest?.revision ?? null,
    manifestSourceFingerprints(existingManifest),
    manifestSourceFingerprints(manifest),
  );
  const report = buildStatusReport(manifest, index, changedFiles, {
    initialized: isInitialized(root) || write,
    diagnostics: loadDiagnostics,
  });

  if (write) {
    if (built.searchChanged && !writeSearchIndex(root, built.searchIndex)) {
      throw missingSearchPersistenceError();
    }
    if (!writeIndex(root, index)) throw missingPersistenceError("index");
    if (opts.createManifest !== false && !writeManifest(root, manifest)) {
      throw missingPersistenceError("manifest");
    }
  }

  return {
    index,
    manifest,
    oldIndex,
    changedFiles,
    report,
    searchIndex: built.searchIndex,
    searchChanged: built.searchChanged,
  };
}

export function refreshWorkspace(
  root: string,
  opts: RefreshOptions = {},
): WorkspaceSnapshot {
  const write = opts.write !== false;
  if (!write) return refreshWorkspaceInternal(root, opts);
  return withRepoLock(root, () => refreshWorkspaceInternal(root, opts));
}

export interface SyncOptions {
  dryRun?: boolean;
  path?: string;
  json?: boolean;
}

export function syncService(root: string, opts: SyncOptions = {}): WorkspaceSnapshot & { scope?: string } {
  const snapshot = refreshWorkspace(root, { write: !opts.dryRun });
  if (opts.path && opts.path !== "all") {
    const normalized = opts.path.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!snapshot.manifest.documents[normalized]) {
      throw new Error(`Document not tracked: ${normalized}`);
    }
    snapshot.report.needsAttention = snapshot.report.needsAttention.filter(
      (d) => d.path === normalized,
    );
    return { ...snapshot, scope: normalized };
  }
  return snapshot;
}

export function indexService(root: string, opts: { force?: boolean } = {}): WorkspaceSnapshot {
  const manifestLoad = loadManifestDetailed(root);
  const hasUsableManifest = manifestLoad.manifest !== null;
  const manifestPresent = manifestLoad.failure !== "missing";
  return refreshWorkspace(root, {
    write: true,
    force: opts.force,
    // Repair corrupt/oversized/incompatible manifests; only avoid creating a
    // manifest from scratch when none existed and index-only behavior applies.
    createManifest: hasUsableManifest || manifestPresent,
  });
}

function zeroSearchIndexingStats(): SearchIndexingStats {
  return {
    searchableFiles: 0,
    filesIndexed: 0,
    filesReused: 0,
    filesRemoved: 0,
    filesSkipped: 0,
    bytesProcessed: 0,
    sourceReads: 0,
    cacheHits: 0,
    cacheMisses: 0,
    indexReads: 0,
    indexBytesRead: 0,
    totalFiles: 0,
    totalTerms: 0,
    durationMs: 0,
  };
}

function zeroIndexingStats(): IndexingStats {
  return {
    discoveredFiles: 0,
    files: 0,
    sourceFiles: 0,
    testFiles: 0,
    symbols: 0,
    parsedFiles: 0,
    astParses: 0,
    reusedFiles: 0,
    filesRead: 0,
    bytesRead: 0,
    fingerprintReads: 0,
    filesHashed: 0,
    metadataCacheHits: 0,
    metadataCacheMisses: 0,
    packageMetadataReads: 0,
    packageMetadataCacheHits: 0,
    packageMetadataCacheMisses: 0,
    workspaceConfigReads: 0,
    workspaceConfigCacheHits: 0,
    workspaceConfigCacheMisses: 0,
    configReads: 0,
    configCacheHits: 0,
    configCacheMisses: 0,
    indexCacheReads: 0,
    indexCacheBytesRead: 0,
    ancillaryContentReads: 0,
    ancillaryBytesRead: 0,
    filesystemStatOperations: 0,
    directoryEntriesRead: 0,
    skippedAnalysisFiles: 0,
    durationMs: 0,
    search: zeroSearchIndexingStats(),
  };
}

function emptyStatusIndex(generatedAt: string): ProjectIndex {
  return {
    version: INDEX_VERSION,
    generatedAt,
    gitRevision: null,
    configHash: "",
    metadataCache: {
      version: METADATA_CACHE_VERSION,
      packages: {},
      workspaceConfig: null,
      ignoreFile: null,
      ignoreFiles: [],
      configFile: null,
    },
    project: {
      name: null,
      version: null,
      description: null,
      workspaces: [],
      packages: [],
    },
    stack: {
      languages: [],
      frameworks: [],
      runtime: null,
      packageManager: null,
      dependencies: [],
      devDependencies: [],
      commands: {},
      configFiles: [],
    },
    directories: [],
    entryPoints: [],
    importantFiles: [],
    files: {},
    dependencies: { internal: [] },
    routes: [],
    envVars: {},
    models: [],
    tests: [],
    stats: zeroIndexingStats(),
  };
}

function emptyStatusManifest(generatedAt: string): Manifest {
  return {
    version: MANIFEST_VERSION,
    generatedAt,
    revision: null,
    documents: {},
  };
}

function emptyStatusSearchIndex(generatedAt: string): SearchIndex {
  return {
    version: SEARCH_INDEX_SCHEMA_VERSION,
    policyVersion: SEARCH_INDEX_POLICY_VERSION,
    analyzerVersion: SEARCH_ANALYZER_VERSION,
    configHash: "",
    generatedAt,
    files: {},
    skipped: {},
    terms: {},
  };
}

/**
 * Read-only, lightweight status path: uninitialized repos return immediately
 * without scanning; initialized repos use persisted index/manifest metadata,
 * metadata-only document/source probes, and Git changes, without rebuilding
 * the repository index or manifest or reading source/document content.
 */
export function statusService(root: string): WorkspaceSnapshot {
  const generatedAt = new Date().toISOString();
  if (!isInitialized(root)) {
    const index = emptyStatusIndex(generatedAt);
    const manifest = emptyStatusManifest(generatedAt);
    const report = buildStatusReport(manifest, index, [], { initialized: false });
    return {
      index,
      manifest,
      oldIndex: null,
      changedFiles: [],
      report,
      searchIndex: emptyStatusSearchIndex(generatedAt),
      searchChanged: false,
    };
  }

  const indexLoad = readIndexDetailed(root);
  const manifestLoad = loadManifestDetailed(root);
  const diagnostics: Diagnostic[] = [];
  if (indexLoad.failure && indexLoad.failure !== "missing") {
    diagnostics.push({
      kind: `index-${indexLoad.failure}`,
      path: INDEX_PATH,
      message: `Persisted index could not be used (${indexLoad.failure}); run docgraph_sync or docgraph_init to rebuild it.`,
    });
  }
  if (manifestLoad.failure && manifestLoad.failure !== "missing") {
    diagnostics.push({
      kind: `manifest-${manifestLoad.failure}`,
      path: MANIFEST_PATH,
      message: `Persisted manifest could not be used (${manifestLoad.failure}); run docgraph_sync or docgraph_init to rebuild it.`,
    });
  }

  const index = indexLoad.index ?? emptyStatusIndex(generatedAt);
  const baseManifest = manifestLoad.manifest ?? emptyStatusManifest(generatedAt);
  const freshness = evaluateStatusFreshness(root, baseManifest, index);
  const documents: Manifest["documents"] = {};
  for (const [path, doc] of Object.entries(baseManifest.documents)) {
    const state = freshness.states[path] ?? doc.verification.state;
    documents[path] =
      state === doc.verification.state
        ? doc
        : { ...doc, verification: { ...doc.verification, state } };
  }
  const manifest: Manifest = { ...baseManifest, documents };
  const report = buildStatusReport(manifest, index, freshness.changedFiles, {
    initialized: true,
    diagnostics,
    documentReasons: freshness.reasons,
  });

  return {
    index,
    manifest,
    oldIndex: indexLoad.index,
    changedFiles: freshness.changedFiles,
    report,
    searchIndex: emptyStatusSearchIndex(generatedAt),
    searchChanged: false,
  };
}

export interface ReviewResult {
  manifest: Manifest;
  reviewed: ReviewRecord[];
  missing: string[];
  report: StatusReport;
  index: ProjectIndex;
}

export function reviewService(
  root: string,
  documents: string[],
  note?: string,
): ReviewResult {
  if (!Array.isArray(documents) || documents.length === 0) {
    throw new Error("Review requires at least one document path");
  }
  return withRepoLock(root, () => {
    // Refresh source hashes and structural checks before recording the attestation.
    const snapshot = refreshWorkspaceInternal(root, { write: false });
    const { manifest, reviewed, missing } = recordReview(
      root,
      snapshot.manifest,
      snapshot.index,
      documents,
      note,
    );
    const report = buildStatusReport(manifest, snapshot.index, snapshot.changedFiles, {
      initialized: true,
      diagnostics: snapshot.report.diagnostics,
    });
    if (snapshot.searchChanged && !writeSearchIndex(root, snapshot.searchIndex)) {
      throw missingSearchPersistenceError();
    }
    if (!writeIndex(root, snapshot.index)) throw missingPersistenceError("index");
    if (!writeManifest(root, manifest)) throw missingPersistenceError("manifest");
    return { manifest, reviewed, missing, report, index: snapshot.index };
  });
}
