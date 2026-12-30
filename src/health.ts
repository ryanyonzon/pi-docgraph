import { isSecretPath, safeStatFile } from "./security.js";
import { sameFileMetadata } from "./utils.js";
import { getGitChangedFiles, getGitDiffSince, type ChangedFile, type ChangeStatus } from "./git.js";
import type {
  Diagnostic,
  DocumentAnalysisStats,
  DocumentRecord,
  Manifest,
  ProjectIndex,
  SearchIndexingStats,
} from "./types.js";

export interface DocumentAttention {
  path: string;
  state: DocumentRecord["verification"]["state"];
  reasons: string[];
  issues: string[];
}

export interface StatusReport {
  generatedAt: string;
  initialized: boolean;
  documents: {
    total: number;
    verified: number;
    needsReview: number;
    unverified: number;
    invalid: number;
  };
  sourceRefs: {
    total: number;
    valid: number;
    missing: number;
  };
  brokenLinks: number;
  changedFiles: ChangedFile[];
  index: {
    discoveredFiles: number;
    files: number;
    sourceFiles: number;
    testFiles: number;
    symbols: number;
    routes: number;
    parsedFiles: number;
    astParses: number;
    reusedFiles: number;
    filesRead: number;
    bytesRead: number;
    fingerprintReads: number;
    filesHashed: number;
    metadataCacheHits: number;
    metadataCacheMisses: number;
    packageMetadataReads: number;
    packageMetadataCacheHits: number;
    packageMetadataCacheMisses: number;
    workspaceConfigReads: number;
    workspaceConfigCacheHits: number;
    workspaceConfigCacheMisses: number;
    configReads: number;
    configCacheHits: number;
    configCacheMisses: number;
    indexCacheReads: number;
    ancillaryContentReads: number;
    filesystemStatOperations: number;
    directoryEntriesRead: number;
    skippedAnalysisFiles: number;
    durationMs: number;
    search: SearchIndexingStats;
    documentAnalysis?: DocumentAnalysisStats;
  };
  diagnostics: Diagnostic[];
  needsAttention: DocumentAttention[];
}

function mergeDiagnostics(...lists: Array<Diagnostic[] | undefined>): Diagnostic[] {
  const out: Diagnostic[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const diagnostic of list ?? []) {
      const key = `${diagnostic.kind}|${diagnostic.path ?? ""}|${diagnostic.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...diagnostic });
    }
  }
  return out;
}

function isSourceLike(path: string): boolean {
  const p = path.replace(/\\/g, "/");
  if (p.startsWith(".docgraph/")) return false;
  if (/\.(md|mdx)$/i.test(p)) return false;
  if (isSecretPath(p)) return false;
  return true;
}

export interface StatusFreshness {
  changedFiles: ChangedFile[];
  /** Effective metadata-only verification states for persisted documents. */
  states: Record<string, DocumentRecord["verification"]["state"]>;
  /** Additional freshness reasons to show alongside persisted document reasons. */
  reasons: Record<string, string[]>;
}

/**
 * Lightweight read-only status freshness: uses persisted metadata, document
 * source snapshots, and Git changes. It never scans the repository or reads
 * source/document content.
 */
export function evaluateStatusFreshness(
  root: string,
  manifest: Manifest,
  index: ProjectIndex,
): StatusFreshness {
  const changes = new Map<string, ChangedFile>();
  const gitPaths = new Set<string>();

  const addManifestChange = (path: string, status: ChangeStatus): void => {
    if (!isSourceLike(path)) return;
    const existing = changes.get(path);
    if (!existing) {
      changes.set(path, { path, status });
      return;
    }
    if (status === "deleted" && existing.status !== "renamed") {
      changes.set(path, { path, status });
    }
  };

  const addGit = (gitChange: ChangedFile): void => {
    if (gitChange.oldPath) gitPaths.add(gitChange.oldPath);
    gitPaths.add(gitChange.path);
    if (!isSourceLike(gitChange.path)) return;
    const existing = changes.get(gitChange.path);
    if (existing && existing.status === "renamed" && gitChange.status !== "renamed") return;
    if (gitChange.status === "renamed") {
      changes.set(gitChange.path, gitChange);
      return;
    }
    if (!existing) changes.set(gitChange.path, gitChange);
    else if (existing.status !== "renamed") changes.set(gitChange.path, gitChange);
  };

  for (const change of getGitChangedFiles(root)) addGit(change);
  if (manifest.revision) {
    for (const change of getGitDiffSince(root, manifest.revision)) addGit(change);
  }

  const states: StatusFreshness["states"] = {};
  const reasons: StatusFreshness["reasons"] = {};

  for (const doc of Object.values(manifest.documents)) {
    const staleReasons: string[] = [];
    if (doc.documentMetadata) {
      const stat = safeStatFile(root, doc.path);
      if (!stat.ok) staleReasons.push("document metadata unavailable");
      else if (!sameFileMetadata(doc.documentMetadata, stat.metadata)) {
        staleReasons.push("document changed since last sync");
      }
      // Metadata snapshots reflect reviewed content: a later commit of the
      // same unchanged file must not mark it stale simply via Git revision diff.
    } else if (gitPaths.has(doc.path)) {
      staleReasons.push("document changed since last sync");
    }

    for (const source of doc.sources) {
      let sourceChanged = false;
      const indexedHash = index.files[source]?.hash;
      if (
        indexedHash &&
        doc.sourceFingerprints[source] &&
        indexedHash !== doc.sourceFingerprints[source]
      ) {
        sourceChanged = true;
        staleReasons.push(`${source} changed`);
      }
      const snapshot = doc.sourceMetadata?.[source];
      if (snapshot) {
        const stat = safeStatFile(root, source);
        if (!stat.ok) {
          staleReasons.push(
            stat.reason === "missing"
              ? `${source} removed`
              : `${source} unreadable`,
          );
          if (stat.reason === "missing") addManifestChange(source, "deleted");
          sourceChanged = true;
        } else if (!sameFileMetadata(snapshot, stat.metadata)) {
          sourceChanged = true;
          staleReasons.push(`${source} changed`);
          addManifestChange(source, "modified");
        }
      } else if (gitPaths.has(source)) {
        sourceChanged = true;
        staleReasons.push(`${source} changed`);
      }
      if (sourceChanged) addManifestChange(source, "modified");
    }

    const uniqueReasons = [...new Set(staleReasons)];
    let state = doc.verification.state;
    if (state === "verified" && uniqueReasons.length > 0) state = "needs-review";
    states[doc.path] = state;
    if (uniqueReasons.length > 0) reasons[doc.path] = uniqueReasons;
  }

  const statusOrder: Record<ChangeStatus, number> = {
    renamed: 0,
    deleted: 1,
    added: 2,
    modified: 3,
  };
  const changedFiles = [...changes.values()].sort(
    (a, b) =>
      statusOrder[a.status] - statusOrder[b.status] || a.path.localeCompare(b.path),
  );
  return { changedFiles, states, reasons };
}

export function collectChangedFiles(
  root: string,
  oldIndex: ProjectIndex | null,
  newIndex: ProjectIndex,
  baselineRevision: string | null,
  previousSourceFingerprints?: Record<string, string>,
  currentSourceFingerprints?: Record<string, string>,
): ChangedFile[] {
  const changes = new Map<string, ChangedFile>();
  const oldFiles = oldIndex?.files ?? {};
  const newFiles = newIndex.files;

  const addedByHash = new Map<string, string>();
  for (const [p, entry] of Object.entries(newFiles)) {
    if (!oldFiles[p]) addedByHash.set(entry.hash, p);
  }
  const consumedAdded = new Set<string>();

  for (const [p, oldEntry] of Object.entries(oldFiles)) {
    const next = newFiles[p];
    if (!next) {
      const renamedTo = addedByHash.get(oldEntry.hash);
      if (renamedTo && !consumedAdded.has(renamedTo)) {
        consumedAdded.add(renamedTo);
        changes.set(renamedTo, { path: renamedTo, status: "renamed", oldPath: p });
      } else {
        changes.set(p, { path: p, status: "deleted" });
      }
    } else if (next.hash !== oldEntry.hash) {
      changes.set(p, { path: p, status: "modified" });
    }
  }
  for (const p of Object.keys(newFiles)) {
    if (!oldFiles[p] && !consumedAdded.has(p)) {
      changes.set(p, { path: p, status: "added" });
    }
  }

  const oldFingerprints = previousSourceFingerprints ?? {};
  const newFingerprints = currentSourceFingerprints ?? {};
  for (const p of new Set([...Object.keys(oldFingerprints), ...Object.keys(newFingerprints)])) {
    if (changes.has(p)) continue;
    const oldHash = oldFingerprints[p];
    const newHash = newFingerprints[p];
    if (oldHash === newHash) continue;
    const indexed = oldFiles[p] || newFiles[p];
    if (indexed) {
      // Only reconcile a modified indexed file whose index entry already
      // matches the new fingerprint (e.g. a previously partial persistence
      // where the index was written but the manifest was not). Reference
      // additions/removals for existing files are not file changes.
      if (oldHash && newHash && oldFiles[p]?.hash === newFiles[p]?.hash) {
        changes.set(p, { path: p, status: "modified" });
      }
      continue;
    }
    if (oldHash && !newHash) changes.set(p, { path: p, status: "deleted" });
    else if (!oldHash && newHash) changes.set(p, { path: p, status: "added" });
    else changes.set(p, { path: p, status: "modified" });
  }

  const addGit = (gitChange: ChangedFile) => {
    if (!isSourceLike(gitChange.path)) return;
    const existing = changes.get(gitChange.path);
    if (existing && existing.status === "renamed" && gitChange.status !== "renamed") return;
    if (gitChange.status === "renamed") {
      changes.set(gitChange.path, gitChange);
      return;
    }
    if (!existing) changes.set(gitChange.path, gitChange);
    else if (existing.status !== "renamed") changes.set(gitChange.path, gitChange);
  };

  for (const change of getGitChangedFiles(root)) addGit(change);
  if (baselineRevision) {
    for (const change of getGitDiffSince(root, baselineRevision)) addGit(change);
  }

  const statusOrder: Record<ChangeStatus, number> = {
    renamed: 0,
    deleted: 1,
    added: 2,
    modified: 3,
  };
  return [...changes.values()].sort(
    (a, b) =>
      statusOrder[a.status] - statusOrder[b.status] || a.path.localeCompare(b.path),
  );
}

export function documentReasons(doc: DocumentRecord, index: ProjectIndex): string[] {
  const reasons: string[] = [];
  const issues = doc.structural.issues.map((i) => i.message);
  reasons.push(...issues);

  if (doc.verification.reviewedAt) {
    if (doc.verification.reviewedDocHash && doc.verification.reviewedDocHash !== doc.hash) {
      reasons.push("document changed since review");
    }
    const reviewed = doc.verification.reviewedSources ?? {};
    const currentSet = new Set(doc.sources);
    for (const [sourcePath, hash] of Object.entries(reviewed)) {
      const currentHash = doc.sourceFingerprints
        ? doc.sourceFingerprints[sourcePath]
        : index.files[sourcePath]?.hash;
      if (!currentHash) reasons.push(`${sourcePath} removed`);
      else if (currentHash !== hash) reasons.push(`${sourcePath} changed`);
      if (!currentSet.has(sourcePath)) reasons.push(`${sourcePath} no longer referenced`);
    }
    for (const sourcePath of doc.sources) {
      if (!(sourcePath in reviewed)) reasons.push(`${sourcePath} added to references`);
    }
  } else if (doc.structural.valid) {
    reasons.push("not reviewed");
  }

  return [...new Set(reasons)];
}

export function buildStatusReport(
  manifest: Manifest,
  index: ProjectIndex,
  changedFiles: ChangedFile[],
  opts: {
    initialized?: boolean;
    diagnostics?: Diagnostic[];
    documentReasons?: Record<string, string[]>;
  } = {},
): StatusReport {
  const docs = Object.values(manifest.documents);
  const count = (state: DocumentRecord["verification"]["state"]) =>
    docs.filter((d) => d.verification.state === state).length;

  let totalRefs = 0;
  let missingRefs = 0;
  let brokenLinks = 0;
  for (const doc of docs) {
    totalRefs += doc.refs.length;
    for (const issue of doc.structural.issues) {
      if (issue.kind === "broken-link") brokenLinks++;
      else missingRefs++;
    }
  }

  const needsAttention: DocumentAttention[] = docs
    .filter((d) => d.verification.state !== "verified")
    .map((d) => ({
      path: d.path,
      state: d.verification.state,
      reasons: [
        ...new Set([
          ...documentReasons(d, index),
          ...(opts.documentReasons?.[d.path] ?? []),
        ]),
      ],
      issues: d.structural.issues.map((i) => i.message),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));

  return {
    generatedAt: new Date().toISOString(),
    initialized: opts.initialized !== false,
    documents: {
      total: docs.length,
      verified: count("verified"),
      needsReview: count("needs-review"),
      unverified: count("unverified"),
      invalid: count("invalid"),
    },
    sourceRefs: {
      total: totalRefs,
      valid: Math.max(0, totalRefs - missingRefs),
      missing: missingRefs,
    },
    brokenLinks,
    changedFiles,
    index: {
      discoveredFiles: index.stats.discoveredFiles,
      files: index.stats.files,
      sourceFiles: index.stats.sourceFiles,
      testFiles: index.stats.testFiles,
      symbols: index.stats.symbols,
      routes: index.routes.length,
      parsedFiles: index.stats.parsedFiles,
      astParses: index.stats.astParses,
      reusedFiles: index.stats.reusedFiles,
      filesRead: index.stats.filesRead,
      bytesRead: index.stats.bytesRead,
      fingerprintReads: index.stats.fingerprintReads,
      filesHashed: index.stats.filesHashed,
      metadataCacheHits: index.stats.metadataCacheHits,
      metadataCacheMisses: index.stats.metadataCacheMisses,
      packageMetadataReads: index.stats.packageMetadataReads,
      packageMetadataCacheHits: index.stats.packageMetadataCacheHits,
      packageMetadataCacheMisses: index.stats.packageMetadataCacheMisses,
      workspaceConfigReads: index.stats.workspaceConfigReads,
      workspaceConfigCacheHits: index.stats.workspaceConfigCacheHits,
      workspaceConfigCacheMisses: index.stats.workspaceConfigCacheMisses,
      configReads: index.stats.configReads,
      configCacheHits: index.stats.configCacheHits,
      configCacheMisses: index.stats.configCacheMisses,
      indexCacheReads: index.stats.indexCacheReads,
      ancillaryContentReads: index.stats.ancillaryContentReads,
      filesystemStatOperations: index.stats.filesystemStatOperations,
      directoryEntriesRead: index.stats.directoryEntriesRead,
      skippedAnalysisFiles: index.stats.skippedAnalysisFiles,
      durationMs: index.stats.durationMs,
      search: { ...index.stats.search },
      ...(index.stats.documentAnalysis
        ? { documentAnalysis: { ...index.stats.documentAnalysis } }
        : {}),
    },
    diagnostics: mergeDiagnostics(opts.diagnostics, index.diagnostics, manifest.diagnostics),
    needsAttention,
  };
}

export function formatStatusReport(report: StatusReport): string {
  const lines: string[] = [];
  lines.push("DOCGRAPH STATUS", "");
  if (!report.initialized) lines.push("Not initialized. Run docgraph_init.", "");
  lines.push(`Documents: ${report.documents.total}`);
  lines.push(`Verified: ${report.documents.verified}`);
  lines.push(`Needs review: ${report.documents.needsReview}`);
  lines.push(`Unverified: ${report.documents.unverified}`);
  lines.push(`Invalid: ${report.documents.invalid}`);
  lines.push("");
  lines.push(`Source references: ${report.sourceRefs.total}`);
  lines.push(`Valid: ${report.sourceRefs.valid}`);
  lines.push(`Missing: ${report.sourceRefs.missing}`);
  lines.push("");
  lines.push(`Broken links: ${report.brokenLinks}`);
  lines.push(`Diagnostics: ${report.diagnostics.length}`);
  if (report.diagnostics.length > 0) {
    for (const diagnostic of report.diagnostics.slice(0, 10)) {
      lines.push(`  - [${diagnostic.kind}] ${diagnostic.path ?? "(repo)"}: ${diagnostic.message}`);
    }
    if (report.diagnostics.length > 10) {
      lines.push(`  ... ${report.diagnostics.length - 10} more diagnostic(s)`);
    }
  }
  lines.push(`Changed source files: ${report.changedFiles.length}`);
  lines.push(
    report.initialized
      ? `Index: ok (${report.index.files} files, ${report.index.symbols} symbols, ${report.index.routes} routes)`
      : "Index: not initialized (run docgraph_init)",
  );

  if (report.initialized) {
    lines.push(
      `Search index: ${report.index.search.totalFiles} files, ${report.index.search.totalTerms} terms, ${report.index.search.filesSkipped} skipped`,
    );
  }

  if (report.needsAttention.length > 0) {
    lines.push("", "Needs attention:");
    for (const doc of report.needsAttention.slice(0, 20)) {
      lines.push(`  ${doc.path} [${doc.state}]`);
      for (const reason of doc.reasons.slice(0, 5)) lines.push(`  - ${reason}`);
    }
    if (report.needsAttention.length > 20) {
      lines.push(`  ... ${report.needsAttention.length - 20} more document(s)`);
    }
  }

  return lines.join("\n");
}

export function formatSyncReport(
  report: StatusReport,
  action: "sync" | "index" = "sync",
): string {
  const lines: string[] = [];
  if (action === "index") {
    lines.push("INDEXED");
    lines.push(
      `Files: ${report.index.files} (${report.index.parsedFiles} parsed, ${report.index.reusedFiles} cached)`,
    );
    lines.push(
      `Symbols: ${report.index.symbols} · Routes: ${report.index.routes} · Tests: ${report.index.testFiles}`,
    );
    lines.push(
      `Documents: ${report.documents.total} (${report.documents.needsReview} need review, ${report.documents.unverified} unverified, ${report.documents.invalid} invalid)`,
    );
    return lines.join("\n");
  }

  lines.push("SYNCED");
  lines.push(
    `Index: ${report.index.files} files (${report.index.parsedFiles} parsed, ${report.index.reusedFiles} cached), ${report.index.symbols} symbols, ${report.index.routes} routes`,
  );
  lines.push(
    `Documents: ${report.documents.total} total, ${report.documents.verified} verified, ${report.documents.needsReview} need review, ${report.documents.unverified} unverified, ${report.documents.invalid} invalid`,
  );

  if (report.changedFiles.length > 0) {
    lines.push("", "Changed source files:");
    for (const change of report.changedFiles.slice(0, 30)) {
      const label =
        change.status === "renamed" && change.oldPath
          ? `R ${change.oldPath} -> ${change.path}`
          : `${change.status[0]!.toUpperCase()} ${change.path}`;
      lines.push(`  ${label}`);
    }
    if (report.changedFiles.length > 30) {
      lines.push(`  ... ${report.changedFiles.length - 30} more`);
    }
  }

  if (report.initialized) {
    lines.push(
      `Search index: ${report.index.search.totalFiles} files, ${report.index.search.totalTerms} terms, ${report.index.search.filesSkipped} skipped`,
    );
  }
  if (report.diagnostics.length > 0) {
    lines.push("", `Diagnostics (${report.diagnostics.length}):`);
    for (const diagnostic of report.diagnostics.slice(0, 10)) {
      lines.push(`  - [${diagnostic.kind}] ${diagnostic.path ?? "(repo)"}: ${diagnostic.message}`);
    }
    if (report.diagnostics.length > 10) {
      lines.push(`  ... ${report.diagnostics.length - 10} more diagnostic(s)`);
    }
  }

  if (report.needsAttention.length > 0) {
    lines.push("", "Needs attention:");
    for (const doc of report.needsAttention.slice(0, 15)) {
      lines.push(`  ${doc.path} [${doc.state}]`);
      for (const reason of doc.reasons.slice(0, 4)) lines.push(`  - ${reason}`);
    }
    if (report.needsAttention.length > 15) {
      lines.push(`  ... ${report.needsAttention.length - 15} more document(s)`);
    }
  }

  const needsReview = report.needsAttention.filter((d) => d.state !== "verified");
  if (needsReview.length > 0) {
    const names = needsReview.slice(0, 3).map((d) => `"${d.path}"`).join(", ");
    lines.push(
      "",
      `Review docs, then record: docgraph_sync action="review" documents=[${names}]`,
    );
  }
  return lines.join("\n");
}
