import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";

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

/**
 * Resolve a repo-relative path and guarantee it stays inside the repository.
 * Rejects absolute paths, `..` traversal, NUL bytes, and symlinks that escape
 * the repository root.
 */
export function resolveRepoPath(root: string, relPath: string): string {
  if (typeof relPath !== "string" || relPath.length === 0) {
    throw new PathSecurityError("Path is empty");
  }
  if (relPath.includes("\0")) {
    throw new PathSecurityError("Path contains NUL byte");
  }
  if (isAbsolute(relPath) || /^[a-zA-Z]:[\\/]/.test(relPath)) {
    throw new PathSecurityError("Absolute paths are not allowed");
  }

  const lexRoot = resolve(root);
  const full = resolve(lexRoot, relPath);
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
 * source files are never modified.
 */
export function safeWriteFile(
  root: string,
  relPath: string,
  content: string,
  opts: SafeWriteOptions = {},
): boolean {
  try {
    const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
    if (isSecretPath(normalized)) return false;

    const allowed = opts.generatedOnly
      ? normalized.startsWith(".docgraph/")
      : isGeneratedPath(normalized) || isDocPath(normalized);
    if (!allowed) return false;

    const full = resolveRepoPath(root, normalized);
    if (opts.noOverwrite && lexists(full)) return false;
    if (lexists(full) && lstatSync(full).isSymbolicLink()) return false;

    mkdirSync(dirname(full), { recursive: true });
    // Re-check after directory creation in case a bare symlink was resolved.
    resolveRepoPath(root, normalized);
    writeFileSync(full, content, "utf-8");
    return true;
  } catch {
    return false;
  }
}

export function isGeneratedPath(relPath: string): boolean {
  return relPath.startsWith(".docgraph/");
}

/** Documentation locations Docgraph may create (never source code). */
export function isDocPath(relPath: string): boolean {
  const p = relPath.replace(/\\/g, "/");
  if (p === "README.md" || p === "AGENTS.md") return true;
  if (p.startsWith("docs/") && /\.(md|mdx)$/i.test(p)) return true;
  return false;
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
