import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, posix, resolve, sep } from "node:path";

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

const SECRET_DIRS = new Set([".ssh", ".aws", ".gnupg", ".kube"]);
const SECRET_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".crt", ".der", ".jks", ".keystore", ".kdbx"];
const SAFE_ENV_EXAMPLES = new Set([".env.example", ".env.sample", ".env.template"]);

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

function realRoot(root: string): string {
  return realpathSync(resolve(root));
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + sep);
}

function lexists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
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
export function resolveRepoPath(root: string, relPath: string): string {
  const normalized = normalizeInputPath(relPath);

  const lexRoot = resolve(root);
  const full = resolve(lexRoot, normalized);
  if (!isInside(lexRoot, full)) {
    throw new PathSecurityError("Path escapes repository root");
  }

  const realR = realRoot(root);
  // Walk up to the nearest existing entry (including dangling symlinks),
  // resolving symlinks along the way so a symlink can never escape the root.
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
      throw new PathSecurityError("Path escapes repository root via dangling symlink");
    }
    if (!isInside(realR, realProbe)) {
      throw new PathSecurityError("Path escapes repository root via symlink");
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

export function safeReadFile(root: string, relPath: string): string | null {
  try {
    const full = resolveRepoPath(root, relPath);
    if (isSecretPath(relPath)) return null;
    return readFileSync(full, "utf-8");
  } catch {
    return null;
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
      generated ? resolveGeneratedPath(root, normalized) : resolveRepoPath(root, normalized);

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
    tmpFull = generated ? resolveGeneratedPath(root, tmpRel) : resolveRepoPath(root, tmpRel);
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

export function safeExists(root: string, relPath: string): boolean {
  try {
    const full = resolveRepoPath(root, relPath);
    return existsSync(full);
  } catch {
    return false;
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
