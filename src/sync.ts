import { INDEX_PATH, MANIFEST_PATH } from "./config.js";
import { buildManifest, loadManifest, recordReview, writeManifest, type ReviewRecord } from "./documents.js";
import { buildIndexWithSearch, readIndex, writeIndex } from "./indexer.js";
import { writeSearchIndex, type SearchIndex } from "./search-index.js";
import { safeExists } from "./security.js";
import { buildStatusReport, collectChangedFiles, type StatusReport } from "./health.js";
import type { Manifest, ProjectIndex } from "./types.js";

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

export function refreshWorkspace(
  root: string,
  opts: RefreshOptions = {},
): WorkspaceSnapshot {
  const write = opts.write !== false;
  const oldIndex = readIndex(root);
  const existingManifest = loadManifest(root);
  const built = buildIndexWithSearch(root, {
    previous: oldIndex,
    force: opts.force,
    write: false,
  });
  const index = built.index;
  const manifest = buildManifest(root, index, existingManifest);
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
  const hasManifest = loadManifest(root) !== null;
  return refreshWorkspace(root, {
    write: true,
    force: opts.force,
    createManifest: hasManifest,
  });
}

export function statusService(root: string): WorkspaceSnapshot {
  return refreshWorkspace(root, { write: false });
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
  // Refresh source hashes and structural checks before recording the attestation.
  const snapshot = refreshWorkspace(root, { write: false });
  const { manifest, reviewed, missing } = recordReview(
    root,
    snapshot.manifest,
    snapshot.index,
    documents,
    note,
  );
  const report = buildStatusReport(manifest, snapshot.index, snapshot.changedFiles, {
    initialized: true,
  });
  if (snapshot.searchChanged && !writeSearchIndex(root, snapshot.searchIndex)) {
    throw missingSearchPersistenceError();
  }
  if (!writeIndex(root, snapshot.index)) throw missingPersistenceError("index");
  if (!writeManifest(root, manifest)) throw missingPersistenceError("manifest");
  return { manifest, reviewed, missing, report, index: snapshot.index };
}
