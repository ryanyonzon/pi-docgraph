import { INDEX_PATH, MANIFEST_PATH } from "./config.js";
import { buildManifest, loadManifest, recordReview, writeManifest, type ReviewRecord } from "./documents.js";
import { buildIndex, readIndex, writeIndex } from "./indexer.js";
import { safeExists } from "./security.js";
import { buildStatusReport, collectChangedFiles, type StatusReport } from "./health.js";
import type { Manifest, ProjectIndex } from "./types.js";

export interface WorkspaceSnapshot {
  index: ProjectIndex;
  manifest: Manifest;
  oldIndex: ProjectIndex | null;
  changedFiles: ReturnType<typeof collectChangedFiles>;
  report: StatusReport;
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
  const index = buildIndex(root, {
    previous: oldIndex,
    force: opts.force,
    write: false,
  });
  const manifest = buildManifest(root, index, existingManifest);
  const changedFiles = collectChangedFiles(
    root,
    oldIndex,
    index,
    existingManifest?.revision ?? null,
  );
  const report = buildStatusReport(manifest, index, changedFiles, {
    initialized: isInitialized(root) || write,
  });

  if (write) {
    writeIndex(root, index);
    if (opts.createManifest !== false) writeManifest(root, manifest);
  }

  return { index, manifest, oldIndex, changedFiles, report };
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
  writeIndex(root, snapshot.index);
  writeManifest(root, manifest);
  return { manifest, reviewed, missing, report, index: snapshot.index };
}
