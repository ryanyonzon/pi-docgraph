import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";

import type { BigIntStats } from "node:fs";

import { MAX_METADATA_BYTES } from "./limits.js";
import type { CachedFileMetadata } from "./types.js";

export type FileIdentityType = "file" | "directory" | "symlink" | "other";

export interface FileIdentity {
  dev: bigint;
  ino: bigint;
  type: FileIdentityType;
}

function identityFromStat(stat: BigIntStats): FileIdentity | null {
  const dev = (stat as { dev?: unknown }).dev;
  const ino = (stat as { ino?: unknown }).ino;
  if (typeof dev !== "bigint" || typeof ino !== "bigint") return null;
  const candidate = stat as unknown as {
    isFile?: () => boolean;
    isDirectory?: () => boolean;
    isSymbolicLink?: () => boolean;
  };
  if (typeof candidate.isFile !== "function") return null;

  let type: FileIdentityType = "other";
  if (candidate.isFile()) {
    type = "file";
  } else if (
    typeof candidate.isDirectory === "function" &&
    candidate.isDirectory()
  ) {
    type = "directory";
  } else if (
    typeof candidate.isSymbolicLink === "function" &&
    candidate.isSymbolicLink()
  ) {
    type = "symlink";
  }
  return { dev, ino, type };
}

function sameFileIdentity(
  left: FileIdentity | null,
  right: FileIdentity | null,
): boolean {
  return (
    left !== null &&
    right !== null &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.type === right.type
  );
}

/**
 * O_NOFOLLOW is unavailable on some platforms; identity verification still
 * applies. O_NOFOLLOW protects the final component only, so callers must also
 * verify the opened identity against the re-resolved requested path.
 */
const READ_OPEN_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

function closeDescriptorQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    /* best-effort close */
  }
}

export interface FsObserver {
  /** Called before each lstat/stat/exists/realpath metadata operation. */
  statOperation?(): void;
  /** Called with the number of entries yielded by a directory read. */
  directoryEntriesRead?(count: number): void;
}

function observeStat(observer?: FsObserver): void {
  observer?.statOperation?.();
}

export class PathSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathSecurityError";
  }
}

const SECRET_BASENAMES = new Set([
  ".env",
  ".npmrc",
  ".netrc",
  ".htpasswd",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "credentials",
  "credentials.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
]);

const SECRET_DIRS = new Set([".ssh", ".aws", ".gnupg", ".kube", "secrets"]);
const SECRET_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".crt", ".der", ".jks", ".keystore", ".kdbx"];
const SAFE_ENV_EXAMPLES = new Set([".env.example", ".env.sample", ".env.template"]);

const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".tiff",
  ".pdf", ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar",
  ".mp3", ".mp4", ".mov", ".avi", ".wav", ".ogg", ".webm",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".wasm", ".exe", ".dll", ".so", ".dylib", ".class", ".jar",
  ".pyc", ".pyo", ".o", ".a", ".bin", ".dat", ".db", ".sqlite", ".sqlite3",
  ".map", ".lockb", ".DS_Store",
]);

/** True when a repo-relative path has a binary file extension. */
export function isBinaryPath(relPath: string): boolean {
  const base = relPath.split("/").pop() ?? "";
  const lower = base.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot >= 0 && BINARY_EXTENSIONS.has(lower.slice(dot));
}

/** True when a repo-relative path looks like a credential/secret file. */
export function isSecretPath(relPath: string): boolean {
  const posixPath = relPath.replace(/\\/g, "/");
  const base = posixPath.split("/").pop() ?? "";
  const lower = base.toLowerCase();

  if (SAFE_ENV_EXAMPLES.has(lower)) return false;
  if (lower === ".env" || lower.startsWith(".env.")) return true;
  if (SECRET_BASENAMES.has(lower)) return true;
  if (lower.startsWith("secrets.") || lower.startsWith("credentials.")) return true;
  if (lower.endsWith(".secret") || lower.endsWith(".secrets")) return true;
  if (/^service-account.*\.json$/i.test(lower)) return true;
  if (SECRET_EXTENSIONS.some((ext) => lower.endsWith(ext))) return true;

  const segments = posixPath.split("/");
  if (segments.some((s) => SECRET_DIRS.has(s.toLowerCase()))) return true;
  return false;
}

function realRoot(root: string, observer?: FsObserver): string {
  const target = resolve(root);
  observeStat(observer);
  return realpathSync(target);
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + sep);
}

function isMetadataAccessError(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : "";
  return (
    code === "EACCES" ||
    code === "EPERM" ||
    code === "EIO" ||
    code === "EBUSY" ||
    code === "EMFILE" ||
    code === "ENFILE" ||
    code === "ENOMEM"
  );
}

function metadataFailure(
  error: unknown,
  fallback: RepoPathFailureReason,
): RepoPathFailureReason {
  return isMetadataAccessError(error) ? "metadata-unavailable" : fallback;
}

function lexistsStatus(
  path: string,
  observer?: FsObserver,
): "present" | "missing" | "unavailable" {
  observeStat(observer);
  try {
    lstatSync(path);
    return "present";
  } catch (error) {
    return isMetadataAccessError(error) ? "unavailable" : "missing";
  }
}

function lexists(path: string, observer?: FsObserver): boolean {
  return lexistsStatus(path, observer) === "present";
}

function normalizeInputPath(relPath: string): string {
  if (typeof relPath !== "string" || relPath.length === 0) {
    throw new PathSecurityError("Path is empty");
  }
  if (relPath.includes("\0")) {
    throw new PathSecurityError("Path contains NUL byte");
  }
  const slashPath = relPath.replace(/\\/g, "/");
  if (
    isAbsolute(relPath) ||
    isAbsolute(slashPath) ||
    /^[a-zA-Z]:/.test(relPath) ||
    /^[a-zA-Z]:/.test(slashPath) ||
    slashPath.startsWith("//")
  ) {
    throw new PathSecurityError("Absolute paths are not allowed");
  }
  return slashPath;
}

export type RepoRelativePathValidation =
  | { ok: true; path: string }
  | { ok: false; reason: "invalid-path" };

/**
 * Pure canonical validation of a persisted repository-relative path. Uses the
 * same input normalization and containment rules as filesystem access checks
 * without touching the filesystem. Rejects absolute paths, traversal,
 * backslash separators, control characters, and non-canonical forms.
 */
export function validateRepoRelativePath(
  relPath: unknown,
): RepoRelativePathValidation {
  if (typeof relPath !== "string" || relPath.length === 0) {
    return { ok: false, reason: "invalid-path" };
  }
  if (relPath.includes("\\") || /[\x00-\x1f\x7f]/.test(relPath)) {
    return { ok: false, reason: "invalid-path" };
  }
  let normalized: string;
  try {
    normalized = normalizeInputPath(relPath);
  } catch {
    return { ok: false, reason: "invalid-path" };
  }
  if (normalized.includes("\\")) return { ok: false, reason: "invalid-path" };
  const rawSegments = normalized.split("/");
  if (rawSegments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return { ok: false, reason: "invalid-path" };
  }
  let canonical: string;
  try {
    canonical = canonicalWritePath(normalized);
  } catch {
    return { ok: false, reason: "invalid-path" };
  }
  if (canonical !== normalized) return { ok: false, reason: "invalid-path" };
  return { ok: true, path: normalized };
}

/** Normalize a write destination and reject traversal segments outright. */
function canonicalWritePath(relPath: string): string {
  const slashPath = normalizeInputPath(relPath);
  const segments = slashPath.split("/");
  if (segments.some((segment) => segment === "..")) {
    throw new PathSecurityError("Path traversal is not allowed");
  }
  const normalized = posix.normalize(slashPath);
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/")
  ) {
    throw new PathSecurityError("Path escapes repository root");
  }
  return normalized;
}

/**
 * Resolve a repo-relative path and guarantee it stays inside the repository.
 * Rejects absolute paths, `..` traversal, NUL bytes, and symlinks that escape
 * the repository root.
 */
export function resolveRepoPath(root: string, relPath: string, observer?: FsObserver): string {
  const normalized = normalizeInputPath(relPath);

  const lexRoot = resolve(root);
  const full = resolve(lexRoot, normalized);
  if (!isInside(lexRoot, full)) {
    throw new PathSecurityError("Path escapes repository root");
  }

  const realR = realRoot(root, observer);
  // Walk up to the nearest existing entry (including dangling symlinks),
  // resolving symlinks along the way so a symlink can never escape the root.
  let probe = full;
  while (!lexists(probe, observer)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (lexists(probe, observer)) {
    let realProbe: string;
    try {
      observeStat(observer);
      realProbe = realpathSync(probe);
    } catch {
      throw new PathSecurityError("Path escapes repository root via dangling symlink");
    }
    if (!isInside(realR, realProbe)) {
      throw new PathSecurityError("Path escapes repository root via symlink");
    }
  }

  return full;
}

/**
 * Resolve an approved documentation write destination and guarantee the actual
 * canonical location stays inside the approved location (`README.md`,
 * `AGENTS.md`, or Markdown files under `docs/`). Symlinked ancestry is rejected
 * so writes cannot be redirected into source or secret directories.
 */
function resolveDocWritePath(root: string, relPath: string): string {
  const normalized = canonicalWritePath(relPath);
  if (!isDocPath(normalized)) {
    throw new PathSecurityError("Write destination is not an approved documentation path");
  }
  if (isSecretPath(normalized)) {
    throw new PathSecurityError("Write destination is a secret path");
  }

  const realR = realRoot(root);
  const full = resolve(realR, normalized);
  if (!isInside(realR, full)) {
    throw new PathSecurityError("Documentation path escapes repository root");
  }

  const components = normalized.split("/");
  if (components.length === 1) {
    if (normalized !== "README.md" && normalized !== "AGENTS.md") {
      throw new PathSecurityError("Write destination is not an approved documentation path");
    }
  } else {
    const docsDir = resolve(realR, "docs");
    if (components[0] !== "docs" || !isInside(docsDir, full) || full === docsDir) {
      throw new PathSecurityError("Write destination is not an approved documentation path");
    }
  }

  // Walk every existing lexical component under the real root and reject
  // any symlink (including dangling symlinks) in the ancestry or final path.
  let cursor = realR;
  for (let i = 0; i < components.length; i++) {
    cursor = resolve(cursor, components[i]!);
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (code === "ENOENT") break;
      throw new PathSecurityError("Documentation path cannot be inspected");
    }
    if (stat.isSymbolicLink()) {
      throw new PathSecurityError("Documentation path ancestry must not contain symlinks");
    }
    if (i < components.length - 1 && !stat.isDirectory()) {
      throw new PathSecurityError("Documentation path parent is not a directory");
    }
  }

  // Verify the nearest existing canonical target remains inside the approved
  // root (or the `docs` directory for docs paths).
  let probe = full;
  while (probe !== realR) {
    try {
      lstatSync(probe);
      break;
    } catch {
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  let realProbe: string;
  try {
    realProbe = realpathSync(probe);
  } catch {
    throw new PathSecurityError("Documentation path cannot be resolved");
  }
  if (!isInside(realR, realProbe)) {
    throw new PathSecurityError("Documentation path escapes repository root");
  }
  if (components.length > 1) {
    const docsDir = resolve(realR, "docs");
    if (probe !== realR && !isInside(docsDir, realProbe)) {
      throw new PathSecurityError("Documentation path escapes docs directory");
    }
  }

  return full;
}

/**
 * Resolve a generated-file destination and guarantee it stays inside the real
 * `.docgraph` directory. This validates the lexical path, canonical root,
 * actual `.docgraph` directory, and existing symlink ancestry.
 */
export function resolveGeneratedPath(root: string, relPath: string): string {
  const normalized = canonicalWritePath(relPath);
  const realR = realRoot(root);
  const docDir = resolve(realR, ".docgraph");
  const full = resolve(realR, normalized);
  if (full === docDir || !isInside(docDir, full)) {
    throw new PathSecurityError("Generated path escapes .docgraph");
  }

  if (lexists(docDir)) {
    const docStat = lstatSync(docDir);
    if (docStat.isSymbolicLink()) {
      throw new PathSecurityError("Generated directory must not be a symlink");
    }
    if (!docStat.isDirectory()) {
      throw new PathSecurityError("Generated directory is not a directory");
    }
    let realDocDir: string;
    try {
      realDocDir = realpathSync(docDir);
    } catch {
      throw new PathSecurityError("Generated directory cannot be resolved");
    }
    if (realDocDir !== docDir || !isInside(realR, realDocDir)) {
      throw new PathSecurityError("Generated directory escapes repository root");
    }
  }

  let probe = full;
  while (!lexists(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (lexists(probe)) {
    let realProbe: string;
    try {
      realProbe = realpathSync(probe);
    } catch {
      throw new PathSecurityError("Generated path escapes .docgraph via dangling symlink");
    }
    if (isInside(docDir, probe)) {
      if (!isInside(docDir, realProbe)) {
        throw new PathSecurityError("Generated path escapes .docgraph via symlink");
      }
    } else if (probe !== realR) {
      throw new PathSecurityError("Generated path escapes .docgraph");
    }
  }

  return full;
}

export type RepoPathFailureReason =
  | "invalid-path"
  | "outside-repository"
  | "missing"
  | "metadata-unavailable"
  | "dangling-symlink"
  | "secret"
  | "directory-symlink"
  | "not-a-file"
  | "binary";

export interface AccessibleRepoPath {
  /** Canonical repository root. */
  root: string;
  /** Normalized repository-relative requested path. */
  requestedPath: string;
  /** Lexical absolute path inside the repository. */
  fullPath: string;
  /** Canonical repository-relative target path. */
  canonicalPath: string;
  /** Canonical absolute target path. */
  canonicalFullPath: string;
  /** True when the final requested component is a symlink. */
  isSymlink: boolean;
  isFile: boolean;
  isDirectory: boolean;
  /** Filesystem identity captured during validation. */
  identity: FileIdentity;
}

export interface ResolveAccessibleOptions {
  /** Require the resolved target to be a regular file. */
  requireFile?: boolean;
  /** Reject binary extensions on either requested or canonical path. */
  rejectBinary?: boolean;
  /** Reject directory symlinks anywhere in the requested path (default true). */
  rejectDirectorySymlinks?: boolean;
}

export type ResolveAccessibleResult =
  | { ok: true; path: AccessibleRepoPath }
  | { ok: false; reason: RepoPathFailureReason };

function accessFailure(reason: RepoPathFailureReason): ResolveAccessibleResult {
  return { ok: false, reason };
}

/**
 * Shared safety boundary for reading or fingerprinting repository files.
 * Validates the requested path, containment, lexical and canonical secret
 * rules, symlink resolution, and canonical file type before returning path
 * information. Never reads file contents.
 */
export function resolveAccessibleRepoPath(
  root: string,
  relPath: string,
  opts: ResolveAccessibleOptions = {},
  observer?: FsObserver,
): ResolveAccessibleResult {
  let normalized: string;
  try {
    normalized = normalizeInputPath(relPath);
  } catch {
    return accessFailure("invalid-path");
  }

  const lexRoot = resolve(root);
  const full = resolve(lexRoot, normalized);
  if (!isInside(lexRoot, full)) return accessFailure("outside-repository");

  const requestedRel = relative(lexRoot, full).split(sep).join("/");
  if (isSecretPath(normalized) || isSecretPath(requestedRel)) {
    return accessFailure("secret");
  }

  let realR: string;
  try {
    realR = realRoot(root, observer);
  } catch {
    return accessFailure("outside-repository");
  }

  // Walk up to the nearest existing entry (including dangling symlinks),
  // resolving symlinks along the way so a symlink can never escape the root.
  let probe = full;
  let probeStatus: "present" | "missing" | "unavailable" = "missing";
  for (;;) {
    probeStatus = lexistsStatus(probe, observer);
    if (probeStatus === "unavailable") {
      return accessFailure("metadata-unavailable");
    }
    if (probeStatus === "present") break;
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (probeStatus === "present") {
    let realProbe: string;
    try {
      observeStat(observer);
      realProbe = realpathSync(probe);
    } catch (error) {
      return accessFailure(metadataFailure(error, "dangling-symlink"));
    }
    if (!isInside(realR, realProbe)) return accessFailure("outside-repository");
  }

  const fullStatus = lexistsStatus(full, observer);
  if (fullStatus === "unavailable") {
    return accessFailure("metadata-unavailable");
  }
  if (fullStatus !== "present") return accessFailure("missing");

  let realFull: string;
  try {
    observeStat(observer);
    realFull = realpathSync(full);
  } catch (error) {
    return accessFailure(metadataFailure(error, "dangling-symlink"));
  }
  if (!isInside(realR, realFull)) return accessFailure("outside-repository");

  const canonicalPath = relative(realR, realFull).split(sep).join("/");
  if (isSecretPath(canonicalPath)) return accessFailure("secret");

  let isSymlink = false;
  let isFile = false;
  let isDirectory = false;
  let identity: FileIdentity | null = null;
  try {
    observeStat(observer);
    isSymlink = lstatSync(full).isSymbolicLink();
    observeStat(observer);
    const targetStat = statSync(full, { bigint: true });
    isFile = targetStat.isFile();
    isDirectory = targetStat.isDirectory();
    identity = identityFromStat(targetStat);
  } catch (error) {
    return accessFailure(metadataFailure(error, "dangling-symlink"));
  }
  if (identity === null) return accessFailure("dangling-symlink");

  // Detect directory symlinks in any requested path component. Final file
  // symlinks remain supported, but traversing symlinked directories does not.
  let hasDirectorySymlink = false;
  let cursor = lexRoot;
  for (const segment of requestedRel ? requestedRel.split("/") : []) {
    cursor = resolve(cursor, segment);
    const cursorStatus = lexistsStatus(cursor, observer);
    if (cursorStatus === "unavailable") {
      return accessFailure("metadata-unavailable");
    }
    if (cursorStatus !== "present") break;
    try {
      observeStat(observer);
      if (lstatSync(cursor).isSymbolicLink()) {
        try {
          observeStat(observer);
          if (statSync(cursor).isDirectory()) hasDirectorySymlink = true;
        } catch (error) {
          return accessFailure(metadataFailure(error, "dangling-symlink"));
        }
      }
    } catch (error) {
      return accessFailure(metadataFailure(error, "dangling-symlink"));
    }
  }
  if (hasDirectorySymlink && opts.rejectDirectorySymlinks !== false) {
    return accessFailure("directory-symlink");
  }

  if (opts.requireFile && !isFile) return accessFailure("not-a-file");
  if (
    opts.rejectBinary &&
    (isBinaryPath(requestedRel) || isBinaryPath(canonicalPath))
  ) {
    return accessFailure("binary");
  }

  return {
    ok: true,
    path: {
      root: realR,
      requestedPath: requestedRel,
      fullPath: full,
      canonicalPath,
      canonicalFullPath: realFull,
      isSymlink,
      isFile,
      isDirectory,
      identity,
    },
  };
}

export interface OpenVerifiedRepoFileOptions extends ResolveAccessibleOptions {
  /** Reject regular files larger than this many bytes before reading. */
  maxBytes?: number;
}

export interface VerifiedRepoFile {
  /** Read-only descriptor owned by the caller. The caller must close it. */
  fd: number;
  /** Path metadata validated before opening and revalidated afterward. */
  path: AccessibleRepoPath;
  /** Filesystem identity of the opened descriptor. */
  identity: FileIdentity;
  /** Size reported by fstat on the opened descriptor. */
  size: bigint;
  /** Cache metadata captured from the opened descriptor. */
  metadata: CachedFileMetadata;
}

function metadataFromBigIntStat(stat: BigIntStats): CachedFileMetadata {
  const field = (value: unknown, fallback = "0") =>
    typeof value === "bigint" || typeof value === "number"
      ? String(value)
      : fallback;
  return {
    size: Number(stat.size),
    mtimeNs: field((stat as { mtimeNs?: unknown }).mtimeNs),
    ctimeNs: field((stat as { ctimeNs?: unknown }).ctimeNs),
    ino: field((stat as { ino?: unknown }).ino),
    dev: field((stat as { dev?: unknown }).dev),
    mode: typeof stat.mode === "number" ? stat.mode : 0,
  };
}

export type OpenVerifiedRepoFileResult =
  | { ok: true; file: VerifiedRepoFile }
  | { ok: false; reason: RepoPathFailureReason | "too-large" };

/**
 * Securely open a repository file and return a descriptor whose filesystem
 * identity has been verified.
 *
 * Sequence: resolve/validate the requested path and root containment, capture
 * the expected identity, open the canonical target read-only with O_NOFOLLOW
 * where available, fstat the descriptor, re-resolve the original requested
 * path, and require the opened descriptor and revalidated path to describe the
 * same device/inode/type. The descriptor is transferred to the caller only on
 * success; every failure path closes it before returning.
 *
 * Residual limitation: Node.js does not expose directory-descriptor-relative
 * open/openat operations. O_NOFOLLOW protects only the final component, so
 * parent-directory replacement between open and revalidation cannot be made
 * atomically race-free with these APIs. Post-open identity and pathname
 * revalidation detects replacement before any bytes are read and closes the
 * descriptor instead of using the unexpected object.
 */
export function openVerifiedRepoFile(
  root: string,
  relPath: string,
  opts: OpenVerifiedRepoFileOptions = {},
  observer?: FsObserver,
): OpenVerifiedRepoFileResult {
  const resolveOpts: ResolveAccessibleOptions = {
    requireFile: opts.requireFile ?? true,
    rejectBinary: opts.rejectBinary,
    rejectDirectorySymlinks: opts.rejectDirectorySymlinks,
  };

  const resolved = resolveAccessibleRepoPath(root, relPath, resolveOpts, observer);
  if (!resolved.ok) return { ok: false, reason: resolved.reason };

  // Confirm the canonical repository root still exists and is a directory.
  try {
    observeStat(observer);
    if (!statSync(resolved.path.root, { bigint: true }).isDirectory()) {
      return { ok: false, reason: "outside-repository" };
    }
  } catch {
    return { ok: false, reason: "outside-repository" };
  }

  const expectedIdentity = resolved.path.identity;
  let fd: number | null = null;
  try {
    // Open the canonical target. O_NOFOLLOW blocks a final-component symlink
    // swap at the opened path; internal file symlinks were already resolved.
    fd = openSync(resolved.path.canonicalFullPath, READ_OPEN_FLAGS);
    observeStat(observer);
    const stat = fstatSync(fd, { bigint: true });
    const openedIdentity = identityFromStat(stat);
    if (
      openedIdentity === null ||
      openedIdentity.type !== expectedIdentity.type ||
      (resolveOpts.requireFile === true && openedIdentity.type !== "file")
    ) {
      closeDescriptorQuietly(fd);
      fd = null;
      return { ok: false, reason: "not-a-file" };
    }

    // Revalidate the original requested path after opening so final symlink
    // replacement or intermediate-directory redirection is detected first.
    const current = resolveAccessibleRepoPath(root, relPath, resolveOpts, observer);
    if (!current.ok) {
      closeDescriptorQuietly(fd);
      fd = null;
      return { ok: false, reason: current.reason };
    }
    if (
      current.path.canonicalFullPath !== resolved.path.canonicalFullPath ||
      current.path.canonicalPath !== resolved.path.canonicalPath
    ) {
      closeDescriptorQuietly(fd);
      fd = null;
      return { ok: false, reason: "missing" };
    }

    observeStat(observer);
    const currentStat = lstatSync(current.path.canonicalFullPath, { bigint: true });
    const currentIdentity = identityFromStat(currentStat);
    if (!sameFileIdentity(openedIdentity, currentIdentity)) {
      closeDescriptorQuietly(fd);
      fd = null;
      return { ok: false, reason: "missing" };
    }
    if (!sameFileIdentity(openedIdentity, expectedIdentity)) {
      closeDescriptorQuietly(fd);
      fd = null;
      return { ok: false, reason: "missing" };
    }
    if (!sameFileIdentity(current.path.identity, openedIdentity)) {
      closeDescriptorQuietly(fd);
      fd = null;
      return { ok: false, reason: "missing" };
    }

    if (opts.maxBytes !== undefined && stat.size > BigInt(opts.maxBytes)) {
      closeDescriptorQuietly(fd);
      fd = null;
      return { ok: false, reason: "too-large" };
    }

    const verifiedFd = fd;
    fd = null; // Ownership transfers to the caller.
    return {
      ok: true,
      file: {
        fd: verifiedFd,
        path: resolved.path,
        identity: openedIdentity,
        size: stat.size,
        metadata: metadataFromBigIntStat(stat),
      },
    };
  } catch {
    if (fd !== null) closeDescriptorQuietly(fd);
    return { ok: false, reason: "missing" };
  }
}

export function safeReadFile(
  root: string,
  relPath: string,
  observer?: FsObserver,
  maxBytes = MAX_METADATA_BYTES,
): string | null {
  const read = safeReadFileBounded(root, relPath, maxBytes, observer);
  return read.ok ? read.content : null;
}

export type SafeBoundedReadResult =
  | { ok: true; content: string; bytes: number; metadata: CachedFileMetadata }
  | { ok: false; reason: RepoPathFailureReason | "too-large" };

/**
 * Resolve a readable regular file and read it only when it fits within
 * maxBytes. The verified descriptor is checked before reading, and the read
 * loop remains bounded by maxBytes + 1 so a file that grows after the metadata
 * check cannot cause an unbounded read. Never reads oversized contents.
 */
export function safeReadFileBounded(
  root: string,
  relPath: string,
  maxBytes: number,
  observer?: FsObserver,
): SafeBoundedReadResult {
  const opened = openVerifiedRepoFile(
    root,
    relPath,
    {
      requireFile: true,
      rejectBinary: true,
      maxBytes,
    },
    observer,
  );
  if (!opened.ok) return { ok: false, reason: opened.reason };

  const fd = opened.file.fd;
  try {
    const chunkSize = Math.max(1, Math.min(64 * 1024, maxBytes + 1));
    const buffer = Buffer.allocUnsafe(chunkSize);
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const remaining = maxBytes - total + 1;
      const bytesRead = readSync(
        fd,
        buffer,
        0,
        Math.min(buffer.length, remaining),
        null,
      );
      if (bytesRead <= 0) break;
      if (total + bytesRead > maxBytes) {
        return { ok: false, reason: "too-large" };
      }
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
      total += bytesRead;
    }
    return {
      ok: true,
      content: Buffer.concat(chunks, total).toString("utf-8"),
      bytes: total,
      metadata: opened.file.metadata,
    };
  } catch {
    return { ok: false, reason: "missing" };
  } finally {
    closeDescriptorQuietly(fd);
  }
}

export type SafeHashResult =
  | { ok: true; hash: string; size: number; metadata: CachedFileMetadata }
  | { ok: false; reason: RepoPathFailureReason };

/**
 * Stream a SHA-256 fingerprint through the same shared verified-file
 * containment, symlink, secret, and binary checks as safeReadFile, without
 * loading large files into memory. NUL bytes are treated as binary content
 * even for otherwise text extensions. Hashing reads only from the verified
 * descriptor and never reopens the pathname.
 */
export function safeHashFile(
  root: string,
  relPath: string,
  observer?: FsObserver,
): SafeHashResult {
  const opened = openVerifiedRepoFile(
    root,
    relPath,
    {
      requireFile: true,
      rejectBinary: true,
    },
    observer,
  );
  if (!opened.ok) {
    return {
      ok: false,
      reason: opened.reason === "too-large" ? "missing" : opened.reason,
    };
  }

  const fd = opened.file.fd;
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let size = 0;
    for (;;) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead <= 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      if (chunk.includes(0)) return { ok: false, reason: "binary" };
      hash.update(chunk);
      size += bytesRead;
    }
    return {
      ok: true,
      hash: hash.digest("hex"),
      size,
      metadata: opened.file.metadata,
    };
  } catch {
    return { ok: false, reason: "missing" };
  } finally {
    closeDescriptorQuietly(fd);
  }
}

export interface SafeWriteOptions {
  /** Only allow writing under `.docgraph/`. */
  generatedOnly?: boolean;
  /** Never overwrite an existing file (protects user-authored docs). */
  noOverwrite?: boolean;
}

/**
 * Write a file inside the repository with containment and write-location
 * checks. Only `.docgraph/*` and approved documentation locations are allowed;
 * source files are never modified. Writes are atomic via a temporary file in
 * the destination directory and cleanup on failure.
 */
export function safeWriteFile(
  root: string,
  relPath: string,
  content: string,
  opts: SafeWriteOptions = {},
): boolean {
  let tmpFull: string | null = null;
  try {
    const normalized = canonicalWritePath(relPath);
    if (isSecretPath(normalized)) return false;

    const generated = isGeneratedPath(normalized);
    const allowed = opts.generatedOnly ? generated : generated || isDocPath(normalized);
    if (!allowed) return false;

    const resolveDestination = () =>
      generated ? resolveGeneratedPath(root, normalized) : resolveDocWritePath(root, normalized);

    let full = resolveDestination();
    if (opts.noOverwrite && lexists(full)) return false;
    if (lexists(full) && lstatSync(full).isSymbolicLink()) return false;
    if (lexists(full) && lstatSync(full).isDirectory()) return false;

    mkdirSync(dirname(full), { recursive: true });
    // Re-check after directory creation in case a bare symlink was resolved.
    full = resolveDestination();
    if (opts.noOverwrite && lexists(full)) return false;
    if (lexists(full) && lstatSync(full).isSymbolicLink()) return false;
    if (lexists(full) && lstatSync(full).isDirectory()) return false;

    const dirRel = posix.dirname(normalized);
    const tmpName = `.${basename(full)}.${process.pid}.${Date.now()}.${Math.floor(Math.random() * 1_000_000_000)}.tmp`;
    const tmpRel = dirRel === "." ? tmpName : `${dirRel}/${tmpName}`;
    tmpFull = generated
      ? resolveGeneratedPath(root, tmpRel)
      : resolve(dirname(full), tmpName);
    if (dirname(tmpFull) !== dirname(full)) return false;

    writeFileSync(tmpFull, content, { encoding: "utf-8", flag: "wx" });
    renameSync(tmpFull, full);
    tmpFull = null;
    return true;
  } catch {
    if (tmpFull !== null) {
      try {
        if (lexists(tmpFull)) unlinkSync(tmpFull);
      } catch {
        /* best-effort cleanup */
      }
    }
    return false;
  }
}

export function isGeneratedPath(relPath: string): boolean {
  if (typeof relPath !== "string" || relPath.length === 0) return false;
  try {
    const slashPath = normalizeInputPath(relPath);
    if (slashPath.split("/").some((segment) => segment === "..")) return false;
    return posix.normalize(slashPath).startsWith(".docgraph/");
  } catch {
    return false;
  }
}

/** Documentation locations Docgraph may create (never source code). */
export function isDocPath(relPath: string): boolean {
  if (typeof relPath !== "string" || relPath.length === 0) return false;
  try {
    const slashPath = normalizeInputPath(relPath);
    if (slashPath.split("/").some((segment) => segment === "..")) return false;
    const p = posix.normalize(slashPath);
    if (p === "README.md" || p === "AGENTS.md") return true;
    if (p.startsWith("docs/") && /\.(md|mdx)$/i.test(p)) return true;
    return false;
  } catch {
    return false;
  }
}

export function safeExists(
  root: string,
  relPath: string,
  observer?: FsObserver,
): boolean {
  try {
    const full = resolveRepoPath(root, relPath, observer);
    observeStat(observer);
    return existsSync(full);
  } catch {
    return false;
  }
}

export type SafeStatResult =
  | { ok: true; metadata: CachedFileMetadata }
  | { ok: false; reason: RepoPathFailureReason };

/** Resolve a readable regular file and return validated cache metadata. */
export function safeStatFile(
  root: string,
  relPath: string,
  observer?: FsObserver,
): SafeStatResult {
  const resolved = resolveAccessibleRepoPath(
    root,
    relPath,
    { requireFile: true },
    observer,
  );
  if (!resolved.ok) return { ok: false, reason: resolved.reason };
  try {
    observeStat(observer);
    const stat = lstatSync(resolved.path.canonicalFullPath, { bigint: true });
    if (!stat.isFile()) return { ok: false, reason: "not-a-file" };
    return {
      ok: true,
      metadata: {
        size: Number(stat.size),
        mtimeNs: stat.mtimeNs.toString(),
        ctimeNs: stat.ctimeNs.toString(),
        ino: stat.ino.toString(),
        dev: stat.dev.toString(),
        mode: Number(stat.mode),
      },
    };
  } catch (error) {
    return {
      ok: false,
      reason: metadataFailure(error, "missing"),
    };
  }
}

export function writeGenerated(
  root: string,
  relPath: string,
  content: string,
): boolean {
  return safeWriteFile(root, relPath, content, { generatedOnly: true });
}

export function writeNewDoc(
  root: string,
  relPath: string,
  content: string,
): boolean {
  return safeWriteFile(root, relPath, content, { noOverwrite: true });
}
