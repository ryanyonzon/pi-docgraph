import { posix } from "node:path";

import { MANIFEST_PATH, loadConfig } from "./config.js";
import { getGitRevision } from "./git.js";
import { MAX_METADATA_BYTES } from "./limits.js";
import {
  parseHeadings,
  parseMarkdownLinks,
  parseMetadata,
  validateLinks,
  extractTitle,
} from "./markdown.js";
import { validateManifest } from "./metadata-validation.js";
import { scanRepoFiles, scanRepoFilesDetailed } from "./scan.js";
import {
  resolveAccessibleRepoPath,
  type AccessibleRepoPath,
  type RepoPathFailureReason,
  safeExists,
  safeHashFile,
  safeReadFileBounded,
  safeStatFile,
  writeGenerated,
} from "./security.js";
import { sha256 } from "./indexer.js";
import type {
  CachedFileMetadata,
  Diagnostic,
  DocMetadata,
  DocumentAnalysisStats,
  DocumentRecord,
  DocumentVerification,
  Manifest,
  ProjectIndex,
  SourceRef,
  StructuralIssue,
  VerificationState,
} from "./types.js";
import { MANIFEST_VERSION } from "./types.js";

export function createDocumentAnalysisStats(): DocumentAnalysisStats {
  return {
    documents: 0,
    documentReads: 0,
    documentBytesRead: 0,
    sourceFingerprints: 0,
    sourceFingerprintCacheHits: 0,
    directoryScans: 0,
    unreadableDocuments: 0,
    oversizedDocuments: 0,
  };
}

export interface DocumentAnalysisCache {
  fingerprints: Map<
    string,
    { result: FingerprintResult; metadata?: CachedFileMetadata }
  >;
  scanned?: { files: string[]; diagnostics: Diagnostic[] };
  stats: DocumentAnalysisStats;
}

export function createDocumentAnalysisCache(
  stats: DocumentAnalysisStats = createDocumentAnalysisStats(),
): DocumentAnalysisCache {
  return { fingerprints: new Map(), stats };
}

export interface DocumentAnalysisOptions {
  cache?: DocumentAnalysisCache;
  maxDocumentBytes?: number;
}

function scanDocPathsDetailed(root: string, config = loadConfig(root)) {
  const scan = scanRepoFilesDetailed(root, { exclude: config.exclude });
  return {
    paths: scan.files
      .map((f) => f.path)
      .filter((p) => /\.(md|mdx)$/i.test(p))
      .sort(),
    files: scan.files.map((f) => f.path),
    diagnostics: scan.diagnostics,
  };
}

export function scanDocPaths(root: string): string[] {
  return scanDocPathsDetailed(root).paths;
}

function directorySet(index: ProjectIndex): Set<string> {
  const dirs = new Set<string>();
  for (const p of Object.keys(index.files)) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) {
      dirs.add(parts.slice(0, i).join("/"));
    }
  }
  for (const d of index.directories) dirs.add(d.path);
  return dirs;
}

function normalizeRefPath(raw: string): string {
  return posix.normalize(raw.replace(/\\/g, "/").replace(/^\.\//, "")).replace(/\/+$/, "");
}

function splitPathSymbol(raw: string): { path: string; symbol?: string } {
  let value = raw.trim().replace(/^`|`$/g, "");
  // Support path:line and path#L12 references as plain paths.
  value = value.replace(/#L\d+$/, "");
  value = value.replace(/:\d+(?::\d+)?$/, "");
  const hash = value.indexOf("#");
  if (hash > 0) {
    const symbol = value.slice(hash + 1).trim();
    return {
      path: normalizeRefPath(value.slice(0, hash)),
      ...(symbol && !/^L\d+$/.test(symbol) ? { symbol } : {}),
    };
  }
  return { path: normalizeRefPath(value) };
}

function refPathFromDoc(sourcePath: string, raw: string): string {
  if (/^(?:\.\.?\/)/.test(raw)) {
    return normalizeRefPath(posix.join(posix.dirname(sourcePath), raw));
  }
  return normalizeRefPath(raw);
}

export function discoverSourceRefs(
  root: string,
  sourcePath: string,
  raw: string,
  metadata: DocMetadata,
  index: ProjectIndex,
): SourceRef[] {
  const refs: SourceRef[] = [];
  const indexDirs = directorySet(index);
  const fileExistsInIndex = (p: string) => !!index.files[p];
  const dirExistsInIndex = (p: string) => indexDirs.has(p);

  const add = (rawPath: string, symbol: string | undefined, kind: SourceRef["kind"], relativeToDoc: boolean) => {
    if (!rawPath) return;
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(rawPath)) return;
    const base = relativeToDoc ? refPathFromDoc(sourcePath, rawPath) : normalizeRefPath(rawPath);
    if (!base || base === "." || base.startsWith("..")) return;
    const exists = fileExistsInIndex(base) || dirExistsInIndex(base) || safeExists(root, base);
    if (!exists && kind !== "explicit") return;
    const key = `${base}#${symbol ?? ""}`;
    const existingIdx = refs.findIndex((r) => `${r.path}#${r.symbol ?? ""}` === key);
    if (existingIdx >= 0) {
      const rank = { explicit: 3, link: 2, mention: 1 } as const;
      if (rank[kind] > rank[refs[existingIdx]!.kind]) {
        refs[existingIdx] = { ...refs[existingIdx]!, kind };
      }
      return;
    }
    refs.push({ path: base, ...(symbol ? { symbol } : {}), kind });
  };

  // Explicit refs from metadata (repo-root-relative).
  for (const token of metadata.sources) {
    const { path, symbol } = splitPathSymbol(token);
    if (path) add(path, symbol, "explicit", false);
  }

  // Markdown links to source files.
  for (const link of parseMarkdownLinks(raw, sourcePath)) {
    if (link.external || !link.target) continue;
    if (/\.(md|mdx)$/i.test(link.target)) continue;
    add(link.target, undefined, "link", false);
  }

  // Inline code path mentions: `src/auth/auth.service.ts`, `src/auth/`, `src/x.ts#Symbol`.
  let scannedPathsSet: Set<string> | null = null;
  const isScannedSourcePath = (p: string): boolean => {
    if (p === ".docgraph" || p.startsWith(".docgraph/")) return false;
    if (!scannedPathsSet) {
      scannedPathsSet = new Set(
        scanRepoFiles(root, { exclude: loadConfig(root).exclude }).map((f) => f.path),
      );
    }
    if (scannedPathsSet.has(p)) return true;
    const prefix = `${p}/`;
    for (const f of scannedPathsSet) {
      if (f.startsWith(prefix)) return true;
    }
    return false;
  };
  const codeRe = /`([^`\n]+)`/g;
  let match: RegExpExecArray | null;
  while ((match = codeRe.exec(raw)) !== null) {
    const token = match[1]!.trim();
    if (!token || /\s/.test(token)) continue;
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(token)) continue;
    if (!/[./]/.test(token)) continue;
    const { path, symbol } = splitPathSymbol(token);
    if (!path) continue;
    const resolved = /^(?:\.\.?\/)/.test(path)
      ? normalizeRefPath(posix.join(posix.dirname(sourcePath), path))
      : path;
    if (!fileExistsInIndex(resolved) && !dirExistsInIndex(resolved)) {
      if (resolved === ".docgraph" || resolved.startsWith(".docgraph/")) continue;
      if (/\.(md|mdx)$/i.test(resolved)) continue;
      if (!safeExists(root, resolved) || !isScannedSourcePath(resolved)) continue;
    }
    // Reject refs captured inside link hrefs (they are links, not code spans).
    add(resolved, symbol, "mention", false);
  }

  return refs;
}

type FingerprintResult =
  | { ok: true; hash: string }
  | { ok: false; reason: "missing" | "unfingerprintable"; message?: string };

type SourceIssueInfo = Pick<StructuralIssue, "kind" | "message">;

function sourceIssueForFailure(target: string, reason: RepoPathFailureReason): SourceIssueInfo {
  switch (reason) {
    case "missing":
      return { kind: "missing-file", message: `Missing source reference: ${target}` };
    case "metadata-unavailable":
      return {
        kind: "unfingerprintable-source",
        message: `Unfingerprintable source reference: ${target} — filesystem metadata unavailable`,
      };
    case "invalid-path":
    case "outside-repository":
      return { kind: "missing-file", message: `Source reference escapes repository: ${target}` };
    case "dangling-symlink":
      return {
        kind: "unfingerprintable-source",
        message: `Unfingerprintable source reference: ${target} — symlink target is missing`,
      };
    case "secret":
      return {
        kind: "unfingerprintable-source",
        message: `Unfingerprintable source reference: ${target} — excluded for security reasons`,
      };
    case "directory-symlink":
      return {
        kind: "unfingerprintable-source",
        message: `Unfingerprintable source reference: ${target} — symlinked directories are not supported`,
      };
    case "binary":
      return {
        kind: "unfingerprintable-source",
        message: `Unfingerprintable source reference: ${target} — binary files cannot be fingerprinted`,
      };
    case "not-a-file":
      return {
        kind: "unfingerprintable-source",
        message: `Unfingerprintable source reference: ${target} — not a regular file`,
      };
  }
}

type SourcePathInspection =
  | { ok: true; info: AccessibleRepoPath }
  | { ok: false; reason: RepoPathFailureReason };

function inspectSourcePath(root: string, refPath: string): SourcePathInspection {
  const resolved = resolveAccessibleRepoPath(root, refPath, {
    requireFile: false,
    rejectBinary: false,
    rejectDirectorySymlinks: true,
  });
  return resolved.ok
    ? { ok: true, info: resolved.path }
    : { ok: false, reason: resolved.reason };
}

/** Fingerprint any readable text source file, independent of AST indexing. */
export function fingerprintSourceFile(
  root: string,
  relPath: string,
  cache?: DocumentAnalysisCache,
): FingerprintResult {
  const cached = cache?.fingerprints.get(relPath);
  if (cached) {
    if (cache) cache.stats.sourceFingerprintCacheHits++;
    return cached.result;
  }
  const hashed = safeHashFile(root, relPath);
  let result: FingerprintResult;
  let metadata: CachedFileMetadata | undefined;
  if (!hashed.ok) {
    result =
      hashed.reason === "missing"
        ? { ok: false, reason: "missing" }
        : {
            ok: false,
            reason: "unfingerprintable",
            message: sourceIssueForFailure(relPath, hashed.reason).message,
          };
  } else {
    result = { ok: true, hash: hashed.hash };
    metadata = hashed.metadata;
  }
  if (cache) {
    cache.fingerprints.set(relPath, { result, ...(metadata ? { metadata } : {}) });
    cache.stats.sourceFingerprints++;
  }
  return result;
}

function resolveRefSources(
  root: string,
  ref: SourceRef,
  index: ProjectIndex,
  scannedPaths?: readonly string[],
): string[] {
  const inspected = inspectSourcePath(root, ref.path);
  if (!inspected.ok) return [];
  const info = inspected.info;
  if (info.isFile) return [ref.path];
  if (!info.isDirectory) return [];
  const prefix = `${ref.path}/`;
  const paths = new Set<string>();
  for (const p of Object.keys(index.files)) {
    if (p.startsWith(prefix)) paths.add(p);
  }
  const scanned =
    scannedPaths ??
    scanRepoFiles(root, { exclude: loadConfig(root).exclude }).map((f) => f.path);
  for (const p of scanned) {
    if (p.startsWith(prefix) && !/\.(md|mdx)$/i.test(p)) paths.add(p);
  }
  return [...paths].sort();
}

function symbolExists(index: ProjectIndex, path: string, symbol: string): boolean {
  const file = index.files[path];
  if (!file) return false;
  return file.symbols.some((s) => s.name === symbol || s.name.endsWith(`.${symbol}`));
}

export function validateDocument(
  root: string,
  sourcePath: string,
  raw: string,
  refs: SourceRef[],
  index: ProjectIndex,
  options: DocumentAnalysisOptions = {},
): StructuralIssue[] {
  const issues: StructuralIssue[] = [];

  for (const ref of refs) {
    const inspected = inspectSourcePath(root, ref.path);
    if (!inspected.ok) {
      const issue = sourceIssueForFailure(ref.path, inspected.reason);
      issues.push({ ...issue, target: ref.path });
      if (
        inspected.reason === "missing" ||
        inspected.reason === "invalid-path" ||
        inspected.reason === "outside-repository"
      ) {
        continue;
      }
    } else if (inspected.info.isFile) {
      const fp = fingerprintSourceFile(root, ref.path, options.cache);
      if (!fp.ok) {
        issues.push({
          kind: fp.reason === "missing" ? "missing-file" : "unfingerprintable-source",
          target: ref.path,
          message:
            fp.message ??
            (fp.reason === "missing"
              ? `Missing source reference: ${ref.path}`
              : `Unfingerprintable source reference: ${ref.path}`),
        });
      }
    }
    if (ref.symbol && !symbolExists(index, ref.path, ref.symbol)) {
      issues.push({
        kind: "missing-symbol",
        target: `${ref.path}#${ref.symbol}`,
        message: `Missing symbol: ${ref.path}#${ref.symbol}`,
      });
    }
  }

  issues.push(
    ...validateLinks(raw, sourcePath, root, options.maxDocumentBytes).issues,
  );
  return issues;
}

export function computeVerificationState(
  doc: Pick<DocumentRecord, "hash" | "sources" | "structural" | "verification"> & {
    sourceFingerprints?: Record<string, string>;
    refs?: SourceRef[];
  },
  index: ProjectIndex,
): VerificationState {
  // Any structural issue, including unresolved source references, makes the
  // document invalid regardless of its semantic review status.
  if (!doc.structural.valid || doc.structural.issues.length > 0) return "invalid";
  const v = doc.verification;
  if (!v.reviewedAt || !v.reviewedBy || !v.reviewedDocHash || !v.reviewedSources) {
    return "unverified";
  }
  if (v.reviewedDocHash !== doc.hash) return "needs-review";
  const current = [...doc.sources].sort();
  const reviewed = Object.keys(v.reviewedSources).sort();
  if (current.length !== reviewed.length) return "needs-review";
  for (let i = 0; i < current.length; i++) {
    if (current[i] !== reviewed[i]) return "needs-review";
    const currentHash = doc.sourceFingerprints
      ? doc.sourceFingerprints[current[i]!]
      : index.files[current[i]!]?.hash;
    if (!currentHash || currentHash !== v.reviewedSources[current[i]!]) return "needs-review";
  }
  return "verified";
}

export function defaultVerification(): DocumentVerification {
  return {
    state: "unverified",
    reviewedAt: null,
    reviewedRevision: null,
    reviewedBy: null,
    reviewedDocHash: null,
    reviewedSources: null,
  };
}

function ensureScannedPaths(
  root: string,
  cache: DocumentAnalysisCache,
): readonly string[] {
  if (!cache.scanned) {
    const scan = scanRepoFilesDetailed(root, { exclude: loadConfig(root).exclude });
    cache.scanned = {
      files: scan.files.map((f) => f.path),
      diagnostics: scan.diagnostics,
    };
    cache.stats.directoryScans++;
  }
  return cache.scanned.files;
}

function fingerprintMetadata(
  root: string,
  source: string,
  cache?: DocumentAnalysisCache,
): CachedFileMetadata | undefined {
  const cached = cache?.fingerprints.get(source)?.metadata;
  if (cached) return cached;
  const stat = safeStatFile(root, source);
  return stat.ok ? stat.metadata : undefined;
}

export function analyzeDocument(
  root: string,
  path: string,
  raw: string,
  index: ProjectIndex,
  existing?: DocumentRecord,
  options: DocumentAnalysisOptions = {},
): DocumentRecord {
  const metadata = parseMetadata(raw, path);
  const headings = parseHeadings(raw);
  const refs = discoverSourceRefs(root, path, raw, metadata, index);
  const hasDirectoryRef = refs.some((r) => {
    const inspected = inspectSourcePath(root, r.path);
    return inspected.ok && inspected.info.isDirectory;
  });
  let scannedPaths: readonly string[] | undefined;
  if (hasDirectoryRef) {
    if (options.cache) {
      scannedPaths = ensureScannedPaths(root, options.cache);
    } else {
      scannedPaths = scanRepoFiles(root, {
        exclude: loadConfig(root).exclude,
      }).map((f) => f.path);
    }
  }
  const maxDocumentBytes =
    options.maxDocumentBytes ?? loadConfig(root).indexing.maxDocumentBytes;
  const sources = [
    ...new Set(refs.flatMap((r) => resolveRefSources(root, r, index, scannedPaths))),
  ].sort();
  const sourceFingerprints: Record<string, string> = {};
  const sourceMetadata: Record<string, CachedFileMetadata> = {};
  const fingerprintIssues: StructuralIssue[] = [];
  for (const source of sources) {
    const fp = fingerprintSourceFile(root, source, options.cache);
    if (fp.ok) {
      sourceFingerprints[source] = fp.hash;
      const meta = fingerprintMetadata(root, source, options.cache);
      if (meta) sourceMetadata[source] = meta;
    } else {
      fingerprintIssues.push({
        kind: fp.reason === "missing" ? "missing-file" : "unfingerprintable-source",
        target: source,
        message:
          fp.message ??
          (fp.reason === "missing"
            ? `Missing source reference: ${source}`
            : `Unfingerprintable source reference: ${source}`),
      });
    }
  }
  const structuralIssues = validateDocument(root, path, raw, refs, index, {
    cache: options.cache,
    maxDocumentBytes,
  });
  for (const issue of fingerprintIssues) {
    if (!structuralIssues.some((i) => i.kind === issue.kind && i.target === issue.target)) {
      structuralIssues.push(issue);
    }
  }
  const verification = existing?.verification
    ? {
        ...existing.verification,
        reviewedSources: existing.verification.reviewedSources
          ? { ...existing.verification.reviewedSources }
          : null,
      }
    : defaultVerification();
  const docStat = safeStatFile(root, path);
  const record: DocumentRecord = {
    path,
    title: extractTitle(raw, path),
    hash: sha256(raw),
    headings,
    metadata,
    refs,
    sources,
    sourceFingerprints,
    ...(Object.keys(sourceMetadata).length > 0 ? { sourceMetadata } : {}),
    ...(docStat.ok ? { documentMetadata: docStat.metadata } : {}),
    verification,
    structural: {
      valid: structuralIssues.length === 0,
      issues: structuralIssues,
      checkedAt: new Date().toISOString(),
    },
  };
  record.verification.state = computeVerificationState(record, index);
  return record;
}

export type ManifestReadFailure =
  | "missing"
  | "corrupt-json"
  | "too-large"
  | "unreadable"
  | "invalid-schema"
  | "incompatible-version";

export interface ManifestReadResult {
  manifest: Manifest | null;
  failure: ManifestReadFailure | null;
  bytesRead: number;
}

export function loadManifestDetailed(root: string): ManifestReadResult {
  try {
    const read = safeReadFileBounded(root, MANIFEST_PATH, MAX_METADATA_BYTES);
    if (!read.ok) {
      return {
        manifest: null,
        failure:
          read.reason === "too-large"
            ? "too-large"
            : read.reason === "missing"
              ? "missing"
              : "unreadable",
        bytesRead: 0,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.content) as unknown;
    } catch {
      return { manifest: null, failure: "corrupt-json", bytesRead: read.bytes };
    }
    const validated = validateManifest(parsed);
    if (!validated.ok) {
      return { manifest: null, failure: validated.reason, bytesRead: read.bytes };
    }
    return { manifest: validated.manifest, failure: null, bytesRead: read.bytes };
  } catch {
    return { manifest: null, failure: "unreadable", bytesRead: 0 };
  }
}

export function loadManifest(root: string): Manifest | null {
  return loadManifestDetailed(root).manifest;
}

export function writeManifest(root: string, manifest: Manifest): boolean {
  return writeGenerated(root, MANIFEST_PATH, JSON.stringify(manifest));
}

function emptyDocMetadata(): DocMetadata {
  return {
    purpose: "",
    audience: "Both",
    sourceOfTruth: "Codebase (implementation is authoritative)",
    lastUpdated: "",
    dependsOn: [],
    referencedBy: [],
    sources: [],
  };
}

function placeholderDocument(
  path: string,
  issueKind: StructuralIssue["kind"],
  message: string,
  index: ProjectIndex,
): DocumentRecord {
  const issue: StructuralIssue = { kind: issueKind, target: path, message };
  const record: DocumentRecord = {
    path,
    title: posix.basename(path).replace(/\.md$/i, ""),
    hash: sha256(""),
    headings: [],
    metadata: emptyDocMetadata(),
    refs: [],
    sources: [],
    sourceFingerprints: {},
    verification: defaultVerification(),
    structural: {
      valid: false,
      issues: [issue],
      checkedAt: new Date().toISOString(),
    },
  };
  record.verification.state = computeVerificationState(record, index);
  return record;
}

function withStructuralIssue(
  existing: DocumentRecord,
  path: string,
  issueKind: StructuralIssue["kind"],
  message: string,
  index: ProjectIndex,
): DocumentRecord {
  const issue: StructuralIssue = { kind: issueKind, target: path, message };
  const issues = [
    ...existing.structural.issues.filter(
      (i) => !(i.kind === issue.kind && i.target === issue.target),
    ),
    issue,
  ];
  const record: DocumentRecord = {
    ...existing,
    path,
    verification: {
      ...existing.verification,
      reviewedSources: existing.verification.reviewedSources
        ? { ...existing.verification.reviewedSources }
        : null,
    },
    structural: {
      valid: false,
      issues,
      checkedAt: new Date().toISOString(),
    },
  };
  record.verification.state = computeVerificationState(record, index);
  return record;
}

function underDirectory(path: string, dir: string): boolean {
  if (!dir || dir === ".") return true;
  return path === dir || path.startsWith(`${dir}/`);
}

export function buildManifest(
  root: string,
  index: ProjectIndex,
  existing: Manifest | null,
  stats?: DocumentAnalysisStats,
): Manifest {
  const config = loadConfig(root);
  const scan = scanDocPathsDetailed(root, config);
  const analysisStats = stats ?? createDocumentAnalysisStats();
  Object.assign(analysisStats, createDocumentAnalysisStats());
  const cache = createDocumentAnalysisCache(analysisStats);
  cache.scanned = { files: scan.files, diagnostics: scan.diagnostics };
  analysisStats.directoryScans = 1;
  analysisStats.documents = scan.paths.length;

  const diagnostics: Diagnostic[] = [...scan.diagnostics];
  const docs: Record<string, DocumentRecord> = {};
  const maxDocumentBytes = config.indexing.maxDocumentBytes;

  for (const path of scan.paths) {
    const existingDoc = existing?.documents[path];
    const read = safeReadFileBounded(root, path, maxDocumentBytes);
    if (!read.ok) {
      const oversized = read.reason === "too-large";
      const kind = oversized ? "oversized-document" : "unreadable-document";
      const message = oversized
        ? `Document exceeds maximum supported size (${maxDocumentBytes} bytes): ${path}`
        : `Cannot read document ${path} (${read.reason}).`;
      diagnostics.push({ kind, path, code: read.reason, message });
      if (oversized) analysisStats.oversizedDocuments++;
      else analysisStats.unreadableDocuments++;
      docs[path] = existingDoc
        ? withStructuralIssue(existingDoc, path, kind, message, index)
        : placeholderDocument(path, kind, message, index);
      continue;
    }
    analysisStats.documentReads++;
    analysisStats.documentBytesRead += read.bytes;
    docs[path] = analyzeDocument(root, path, read.content, index, existingDoc, {
      cache,
      maxDocumentBytes,
    });
  }

  // Preserve previously tracked documents whose parent directory could not be
  // read during this scan instead of silently dropping records/attestations.
  const unreadableDirs = scan.diagnostics
    .filter((d) => d.kind === "unreadable-directory")
    .map((d) => d.path ?? ".");
  if (existing && unreadableDirs.length > 0) {
    for (const [path, existingDoc] of Object.entries(existing.documents)) {
      if (docs[path]) continue;
      const blockedDir = unreadableDirs.find((dir) => underDirectory(path, dir));
      if (!blockedDir) continue;
      const message = `Cannot read document ${path}: directory ${blockedDir} is unreadable.`;
      docs[path] = withStructuralIssue(
        existingDoc,
        path,
        "unreadable-document",
        message,
        index,
      );
      analysisStats.unreadableDocuments++;
    }
  }

  return {
    version: MANIFEST_VERSION,
    generatedAt: new Date().toISOString(),
    revision: getGitRevision(root),
    documents: docs,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
  };
}

export interface ReviewRecord {
  path: string;
  state: VerificationState;
  issueCount: number;
}

/**
 * Explicit agent attestation: records that these documents were reviewed
 * against the current source hashes and revision. Never called by sync alone.
 */
export function recordReview(
  root: string,
  manifest: Manifest,
  index: ProjectIndex,
  documentPaths: string[],
  note?: string,
): { manifest: Manifest; reviewed: ReviewRecord[]; missing: string[] } {
  const documents: Record<string, DocumentRecord> = {};
  for (const [p, d] of Object.entries(manifest.documents)) {
    documents[p] = {
      ...d,
      verification: {
        ...d.verification,
        reviewedSources: d.verification.reviewedSources
          ? { ...d.verification.reviewedSources }
          : null,
      },
    };
  }

  const revision = getGitRevision(root);
  const now = new Date().toISOString();
  const reviewed: ReviewRecord[] = [];
  const missing: string[] = [];

  for (const docPath of documentPaths) {
    const normalized = normalizeRefPath(docPath);
    const doc = documents[normalized];
    if (!doc) {
      missing.push(docPath);
      continue;
    }
    const reviewedSources: Record<string, string> = {};
    for (const sourcePath of doc.sources) {
      const hash = doc.sourceFingerprints
        ? doc.sourceFingerprints[sourcePath]
        : index.files[sourcePath]?.hash;
      if (hash) reviewedSources[sourcePath] = hash;
    }
    doc.verification = {
      state: "unverified",
      reviewedAt: now,
      reviewedRevision: revision,
      reviewedBy: "agent",
      reviewedDocHash: doc.hash,
      reviewedSources,
      ...(note ? { note } : {}),
    };
    doc.verification.state = computeVerificationState(doc, index);
    reviewed.push({
      path: normalized,
      state: doc.verification.state,
      issueCount: doc.structural.issues.length,
    });
  }

  return {
    manifest: {
      ...manifest,
      generatedAt: now,
      revision,
      documents,
    },
    reviewed,
    missing,
  };
}
