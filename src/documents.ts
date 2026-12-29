import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";

import { MANIFEST_PATH, loadConfig } from "./config.js";
import { getGitRevision } from "./git.js";
import {
  parseHeadings,
  parseMarkdownLinks,
  parseMetadata,
  validateLinks,
  extractTitle,
} from "./markdown.js";
import { scanRepoFiles } from "./scan.js";
import {
  PathSecurityError,
  resolveRepoPath,
  safeExists,
  safeReadFile,
  writeGenerated,
} from "./security.js";
import { sha256 } from "./indexer.js";
import type {
  DocMetadata,
  DocumentRecord,
  DocumentVerification,
  Manifest,
  ProjectIndex,
  SourceRef,
  StructuralIssue,
  VerificationState,
} from "./types.js";
import { MANIFEST_VERSION } from "./types.js";

export function scanDocPaths(root: string): string[] {
  const config = loadConfig(root);
  return scanRepoFiles(root, { exclude: config.exclude })
    .map((f) => f.path)
    .filter((p) => /\.(md|mdx)$/i.test(p))
    .sort();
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
    if (!fileExistsInIndex(resolved) && !dirExistsInIndex(resolved)) continue;
    // Reject refs captured inside link hrefs (they are links, not code spans).
    add(resolved, symbol, "mention", false);
  }

  return refs;
}

function resolveRefSources(ref: SourceRef, index: ProjectIndex, indexDirs: Set<string>): string[] {
  if (index.files[ref.path]) return [ref.path];
  if (indexDirs.has(ref.path)) {
    const prefix = `${ref.path}/`;
    return Object.keys(index.files)
      .filter((p) => p.startsWith(prefix))
      .sort();
  }
  return [];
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
): StructuralIssue[] {
  const issues: StructuralIssue[] = [];

  for (const ref of refs) {
    let exists = false;
    try {
      const full = resolveRepoPath(root, ref.path);
      exists = existsSync(full);
    } catch (err) {
      const message =
        err instanceof PathSecurityError
          ? `Source reference escapes repository: ${ref.path}`
          : `Missing source reference: ${ref.path}`;
      issues.push({ kind: "missing-file", target: ref.path, message });
      continue;
    }
    if (!exists) {
      issues.push({
        kind: "missing-file",
        target: ref.path,
        message: `Missing source reference: ${ref.path}`,
      });
      continue;
    }
    if (ref.symbol && !symbolExists(index, ref.path, ref.symbol)) {
      issues.push({
        kind: "missing-symbol",
        target: `${ref.path}#${ref.symbol}`,
        message: `Missing symbol: ${ref.path}#${ref.symbol}`,
      });
    }
  }

  issues.push(...validateLinks(raw, sourcePath, root).issues);
  return issues;
}

export function computeVerificationState(
  doc: Pick<DocumentRecord, "hash" | "sources" | "structural" | "verification">,
  index: ProjectIndex,
): VerificationState {
  if (!doc.structural.valid) return "invalid";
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
    const currentHash = index.files[current[i]!]?.hash;
    if (currentHash !== v.reviewedSources[current[i]!]) return "needs-review";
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

export function analyzeDocument(
  root: string,
  path: string,
  raw: string,
  index: ProjectIndex,
  existing?: DocumentRecord,
): DocumentRecord {
  const metadata = parseMetadata(raw, path);
  const headings = parseHeadings(raw);
  const refs = discoverSourceRefs(root, path, raw, metadata, index);
  const indexDirs = directorySet(index);
  const sources = [...new Set(refs.flatMap((r) => resolveRefSources(r, index, indexDirs)))].sort();
  const structuralIssues = validateDocument(root, path, raw, refs, index);
  const verification = existing?.verification
    ? { ...existing.verification, reviewedSources: existing.verification.reviewedSources ? { ...existing.verification.reviewedSources } : null }
    : defaultVerification();
  const record: DocumentRecord = {
    path,
    title: extractTitle(raw, path),
    hash: sha256(raw),
    headings,
    metadata,
    refs,
    sources,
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

export function loadManifest(root: string): Manifest | null {
  try {
    const full = resolveRepoPath(root, MANIFEST_PATH);
    if (!existsSync(full)) return null;
    const parsed = JSON.parse(readFileSync(full, "utf-8")) as Manifest;
    if (parsed.version !== MANIFEST_VERSION || !parsed.documents) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeManifest(root: string, manifest: Manifest): boolean {
  return writeGenerated(root, MANIFEST_PATH, JSON.stringify(manifest));
}

export function buildManifest(
  root: string,
  index: ProjectIndex,
  existing: Manifest | null,
): Manifest {
  const docs: Record<string, DocumentRecord> = {};
  for (const path of scanDocPaths(root)) {
    const raw = safeReadFile(root, path);
    if (raw === null) continue;
    docs[path] = analyzeDocument(root, path, raw, index, existing?.documents[path]);
  }
  return {
    version: MANIFEST_VERSION,
    generatedAt: new Date().toISOString(),
    revision: getGitRevision(root),
    documents: docs,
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
      const hash = index.files[sourcePath]?.hash;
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
