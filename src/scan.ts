import { lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { getGitIgnoredPaths, isGitWorktreeRoot } from "./git.js";
import { MAX_IGNORE_FILE_BYTES } from "./limits.js";
import {
  isBinaryPath,
  isSecretPath,
  safeReadFileBounded,
  safeStatFile,
  type FsObserver,
} from "./security.js";
import type { CachedIgnoreFile, Diagnostic } from "./types.js";
import { sameFileMetadata, sha256 } from "./utils.js";

export { isBinaryPath } from "./security.js";

export const DEFAULT_EXCLUDED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".nyc_output",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".parcel-cache",
  ".venv",
  "venv",
  "__pycache__",
  "vendor",
  "target",
  ".idea",
  ".vscode",
  ".docgraph",
]);

const SKIPPED_FILENAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "composer.lock",
  "Cargo.lock",
  "poetry.lock",
]);

export interface IgnoreRule {
  pattern: string;
  negate: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
  /** Directory containing the ignore file, repo-relative ("" for root). */
  base?: string;
}

function normalizeBaseDir(baseDir: string | undefined): string {
  if (!baseDir || baseDir === ".") return "";
  return baseDir.replace(/^\/+/, "").replace(/\/+$/, "");
}

function escapeRegexChar(ch: string): string {
  return /[\\^$.*+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch;
}

function trimTrailingUnescapedSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === " ") {
    let backslashes = 0;
    for (let i = end - 2; i >= 0 && line[i] === "\\"; i--) backslashes++;
    if (backslashes % 2 === 1) break;
    end--;
  }
  return line.slice(0, end);
}

function globToRegex(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "\\") {
      if (i + 1 < glob.length) {
        out += escapeRegexChar(glob[i + 1]!);
        i++;
      } else {
        out += "\\\\";
      }
      continue;
    }
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        // `**/` matches zero or more leading/intermediate directories.
        if (glob[i + 2] === "/" && (i === 0 || glob[i - 1] === "/")) {
          out += "(?:.*/)?";
          i += 2;
          continue;
        }
        while (glob[i + 1] === "*") i++;
        out += ".*";
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      continue;
    }
    if (ch === "[") {
      let j = i + 1;
      let cls = "[";
      if (j < glob.length && (glob[j] === "!" || glob[j] === "^")) {
        cls += "^";
        j++;
      }
      if (j < glob.length && glob[j] === "]") {
        cls += "\\]";
        j++;
      }
      let closed = false;
      for (; j < glob.length; j++) {
        const c = glob[j]!;
        if (c === "\\" && j + 1 < glob.length) {
          cls += `\\${glob[j + 1]!}`;
          j++;
          continue;
        }
        if (c === "]") {
          cls += "]";
          j++;
          closed = true;
          break;
        }
        if (c === "/") {
          // Character classes do not match path separators; break the class.
          break;
        }
        cls += c === "^" || c === "\\" ? `\\${c}` : c;
      }
      if (closed) {
        out += cls;
        i = j - 1;
      } else {
        out += "\\[";
      }
      continue;
    }
    out += escapeRegexChar(ch);
  }
  return new RegExp(`^${out}$`);
}

export function parseIgnoreLines(
  lines: string[],
  baseDir = "",
): IgnoreRule[] {
  const base = normalizeBaseDir(baseDir);
  const rules: IgnoreRule[] = [];
  for (const raw of lines) {
    let line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    line = trimTrailingUnescapedSpaces(line);
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("\\#")) line = line.slice(1);
    let negate = false;
    if (line.startsWith("!")) {
      negate = true;
      line = line.slice(1);
    } else if (line.startsWith("\\!")) {
      line = line.slice(1);
    }
    if (!line) continue;
    let dirOnly = false;
    if (line.endsWith("/") && !line.endsWith("\\/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    if (!line) continue;
    let anchored = false;
    if (line.startsWith("/")) {
      anchored = true;
      line = line.slice(1);
    } else if (line.includes("/")) {
      anchored = true;
    }
    if (!line) continue;
    const regex = globToRegex(line);
    rules.push({ pattern: line, negate, dirOnly, anchored, regex, base });
  }
  return rules;
}

function matchesRule(relPath: string, isDir: boolean, rule: IgnoreRule): boolean {
  if (rule.dirOnly && !isDir) return false;
  let relative = relPath;
  const base = rule.base ?? "";
  if (base) {
    if (!relPath.startsWith(`${base}/`)) return false;
    relative = relPath.slice(base.length + 1);
  }
  if (rule.anchored) return rule.regex.test(relative);
  const segments = relative.split("/");
  return rule.regex.test(segments[segments.length - 1] ?? relative);
}

export function isIgnored(
  relPath: string,
  isDir: boolean,
  rules: IgnoreRule[],
): boolean {
  const normalized = relPath.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!normalized) return false;
  const segments = normalized.split("/");
  let ignored = false;
  for (let i = 1; i <= segments.length; i++) {
    const prefix = segments.slice(0, i).join("/");
    const prefixIsDir = i < segments.length ? true : isDir;
    let state = false;
    for (const rule of rules) {
      if (matchesRule(prefix, prefixIsDir, rule)) state = !rule.negate;
    }
    if (i < segments.length) {
      // Git never traverses an excluded parent directory, so descendants of an
      // ignored directory cannot be re-included by a later negation rule.
      if (state) return true;
    } else {
      ignored = state;
    }
  }
  return ignored;
}

export function loadIgnoreRules(
  root: string,
  extraExclude: string[] = [],
  options: { observer?: FsObserver; gitignoreLines?: string[] | null } = {},
): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  if (options.gitignoreLines) {
    rules.push(...parseIgnoreLines(options.gitignoreLines));
  } else {
    try {
      const read = safeReadFileBounded(
        root,
        ".gitignore",
        MAX_IGNORE_FILE_BYTES,
        options.observer,
      );
      if (read.ok) rules.push(...parseIgnoreLines(read.content.split(/\r?\n/)));
    } catch {
      /* ignore unreadable .gitignore */
    }
  }
  rules.push(...parseIgnoreLines(extraExclude));
  return rules;
}

function ignoreFilePathDepth(path: string): [number, string] {
  if (path === ".git/info/exclude") return [0, path];
  const segments = path.split("/");
  return [segments.length, path];
}

/** Build ordered ignore rules from cached per-path ignore files plus config. */
export function ignoreRulesFromCachedFiles(
  files: readonly CachedIgnoreFile[] | CachedIgnoreFile | null | undefined,
  extraExclude: readonly string[] = [],
): IgnoreRule[] {
  const byPath = new Map<string, CachedIgnoreFile>();
  const list = Array.isArray(files) ? files : files ? [files] : [];
  for (const file of list) {
    if (file && typeof file.path === "string" && Array.isArray(file.lines)) {
      byPath.set(file.path, file);
    }
  }
  const ordered = [...byPath.values()].sort((a, b) => {
    const [da, pa] = ignoreFilePathDepth(a.path);
    const [db, pb] = ignoreFilePathDepth(b.path);
    return da - db || pa.localeCompare(pb);
  });
  const rules: IgnoreRule[] = [];
  for (const file of ordered) {
    if (file.path === ".git/info/exclude") {
      rules.push(...parseIgnoreLines(file.lines, ""));
      continue;
    }
    if (!file.path.endsWith(".gitignore")) continue;
    const base = file.path === ".gitignore"
      ? ""
      : file.path.slice(0, -"/.gitignore".length);
    rules.push(...parseIgnoreLines(file.lines, base));
  }
  rules.push(...parseIgnoreLines([...extraExclude], ""));
  return rules;
}

export function isBinaryOrSkipped(relPath: string): boolean {
  const base = relPath.split("/").pop() ?? "";
  if (SKIPPED_FILENAMES.has(base)) return true;
  if (base.endsWith(".min.js") || base.endsWith(".min.css")) return true;
  return isBinaryPath(relPath);
}

export interface ScannedFile {
  path: string;
  size: number;
  /** Precise filesystem metadata for validated incremental cache checks. */
  mtimeNs?: string;
  ctimeNs?: string;
  ino?: string;
  dev?: string;
  mode?: number;
}

export interface ScanOptions {
  exclude?: string[];
  /** Include markdown docs (default true). */
  includeDocs?: boolean;
  /** Shared filesystem operation observer for indexing statistics. */
  observer?: FsObserver;
  /** Previously validated root .gitignore cache entry (legacy option). */
  ignoreCache?: CachedIgnoreFile | null;
  /** Previously validated root/nested ignore file cache entries. */
  ignoreCaches?: CachedIgnoreFile[] | null;
}

export interface IgnoreFileStats {
  read: boolean;
  cacheHit: boolean;
  cacheMiss: boolean;
  bytesRead: number;
  /** Number of ignore files read (for aggregate stats accounting). */
  reads: number;
  cacheHits: number;
  cacheMisses: number;
}

export interface ScanResult {
  files: ScannedFile[];
  ignoreFileCache: CachedIgnoreFile | null;
  ignoreFilesCache: CachedIgnoreFile[];
  ignoreFileStats: IgnoreFileStats;
  /** Non-fatal discovery/read failures collected during the scan. */
  diagnostics: Diagnostic[];
}

function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : "UNKNOWN";
}

/** Walk the repository deterministically, respecting ignores and safety rules. */
export function scanRepoFiles(root: string, opts: ScanOptions = {}): ScannedFile[] {
  return scanRepoFilesDetailed(root, opts).files;
}

interface PendingDir {
  abs: string;
  rel: string;
  rules: IgnoreRule[];
}

interface PendingFile {
  abs: string;
  rel: string;
  rules: IgnoreRule[];
}

/** Walk the repository while validating and reporting ignore-file cache usage. */
export function scanRepoFilesDetailed(root: string, opts: ScanOptions = {}): ScanResult {
  const absRoot = resolve(root);
  const ignoreFileStats: IgnoreFileStats = {
    read: false,
    cacheHit: false,
    cacheMiss: false,
    bytesRead: 0,
    reads: 0,
    cacheHits: 0,
    cacheMisses: 0,
  };
  const cachedByPath = new Map<string, CachedIgnoreFile>();
  const diagnostics: Diagnostic[] = [];
  const seedCaches =
    opts.ignoreCaches ?? (opts.ignoreCache ? [opts.ignoreCache] : []);
  for (const cached of seedCaches) {
    if (cached && cached.path) cachedByPath.set(cached.path, cached);
  }
  const activePaths = new Set<string>();

  const loadIgnore = (relPath: string): CachedIgnoreFile | null => {
    const stat = safeStatFile(root, relPath, opts.observer);
    const cached = cachedByPath.get(relPath);
    if (!stat.ok) {
      if (cached) {
        cachedByPath.delete(relPath);
        if (relPath.endsWith(".gitignore")) {
          ignoreFileStats.cacheMiss = true;
          ignoreFileStats.cacheMisses++;
        }
      }
      if (stat.reason !== "missing") {
        diagnostics.push({
          kind: "unreadable-ignore-file",
          path: relPath,
          code: stat.reason,
          message: `Cannot inspect ignore file ${relPath} (${stat.reason}).`,
        });
      }
      return null;
    }
    if (cached && sameFileMetadata(cached.metadata, stat.metadata)) {
      activePaths.add(relPath);
      ignoreFileStats.cacheHit = true;
      ignoreFileStats.cacheHits++;
      return cached;
    }
    ignoreFileStats.cacheMiss = true;
    ignoreFileStats.cacheMisses++;
    const read = safeReadFileBounded(
      root,
      relPath,
      MAX_IGNORE_FILE_BYTES,
      opts.observer,
    );
    if (!read.ok) {
      diagnostics.push({
        kind: read.reason === "too-large" ? "oversized-ignore-file" : "unreadable-ignore-file",
        path: relPath,
        code: read.reason,
        message:
          read.reason === "too-large"
            ? `Ignore file ${relPath} exceeds the supported size limit.`
            : `Cannot read ignore file ${relPath} (${read.reason}).`,
      });
      return null;
    }
    const raw = read.content;
    const lines = raw.split(/\r?\n/);
    const entry: CachedIgnoreFile = {
      path: relPath,
      hash: sha256(raw),
      metadata: stat.metadata,
      lines,
    };
    cachedByPath.set(relPath, entry);
    activePaths.add(relPath);
    ignoreFileStats.read = true;
    ignoreFileStats.reads++;
    ignoreFileStats.bytesRead += Buffer.byteLength(raw);
    return entry;
  };

  let gitMode = isGitWorktreeRoot(absRoot);

  const rootRules: IgnoreRule[] = [];
  if (!gitMode) {
    // Git handles .git/info/exclude itself; read it in deterministic fallback.
    const repoExclude = loadIgnore(".git/info/exclude");
    if (repoExclude) {
      rootRules.push(...parseIgnoreLines(repoExclude.lines, ""));
    }
  }
  const rootIgnore = loadIgnore(".gitignore");
  if (rootIgnore) {
    rootRules.push(...parseIgnoreLines(rootIgnore.lines, ""));
  }

  const configRules = parseIgnoreLines(opts.exclude ?? [], "");
  const out: ScannedFile[] = [];
  let level: PendingDir[] = [{ abs: absRoot, rel: "", rules: rootRules }];

  while (level.length > 0) {
    const pendingDirs: PendingDir[] = [];
    const pendingFiles: PendingFile[] = [];

    for (const task of level) {
      let entries;
      try {
        entries = readdirSync(task.abs, { withFileTypes: true });
      } catch (error) {
        diagnostics.push({
          kind: "unreadable-directory",
          path: task.rel || ".",
          code: errorCode(error),
          message: `Cannot read directory ${task.rel || "."} (${errorCode(error)}).`,
        });
        continue;
      }
      opts.observer?.directoryEntriesRead?.(entries.length);
      entries.sort((a, b) => a.name.localeCompare(b.name));

      let rules = task.rules;
      if (task.rel !== "") {
        const ignoreRel = `${task.rel}/.gitignore`;
        const hasLocalIgnore = entries.some(
          (entry) => entry.name === ".gitignore" && entry.isFile(),
        );
        if (hasLocalIgnore) {
          const localIgnore = loadIgnore(ignoreRel);
          if (localIgnore) {
            rules = [
              ...rules,
              ...parseIgnoreLines(localIgnore.lines, task.rel),
            ];
          }
        } else if (cachedByPath.has(ignoreRel)) {
          cachedByPath.delete(ignoreRel);
          ignoreFileStats.cacheMiss = true;
          ignoreFileStats.cacheMisses++;
        }
      }

      for (const entry of entries) {
        const rel = task.rel ? `${task.rel}/${entry.name}` : entry.name;
        // Never follow symlinks: avoids cycles and repo-root escapes.
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (DEFAULT_EXCLUDED_DIRS.has(entry.name)) continue;
          if (isSecretPath(rel)) continue;
          pendingDirs.push({
            abs: join(task.abs, entry.name),
            rel,
            rules,
          });
        } else if (entry.isFile()) {
          if (isSecretPath(rel)) continue;
          if (isBinaryOrSkipped(rel)) continue;
          if (opts.includeDocs === false && /\.(md|mdx)$/i.test(entry.name)) continue;
          pendingFiles.push({
            abs: join(task.abs, entry.name),
            rel,
            rules,
          });
        }
      }
    }

    const candidatePaths = [
      ...pendingDirs.map((d) => d.rel),
      ...pendingFiles.map((f) => f.rel),
    ];
    let gitIgnored: Set<string> | null = null;
    if (gitMode && candidatePaths.length > 0) {
      gitIgnored = getGitIgnoredPaths(absRoot, candidatePaths);
      if (gitIgnored === null) gitMode = false;
    }

    const nextLevel: PendingDir[] = [];
    for (const dir of pendingDirs) {
      if (isIgnored(dir.rel, true, configRules)) continue;
      if (gitIgnored !== null) {
        if (gitIgnored.has(dir.rel)) continue;
      } else if (isIgnored(dir.rel, true, dir.rules)) {
        continue;
      }
      try {
        opts.observer?.statOperation?.();
        if (!lstatSync(dir.abs).isDirectory()) continue;
      } catch (error) {
        diagnostics.push({
          kind: "unreadable-directory",
          path: dir.rel,
          code: errorCode(error),
          message: `Cannot inspect directory ${dir.rel} (${errorCode(error)}).`,
        });
        continue;
      }
      nextLevel.push(dir);
    }

    for (const file of pendingFiles) {
      if (isIgnored(file.rel, false, configRules)) continue;
      if (gitIgnored !== null) {
        if (gitIgnored.has(file.rel)) continue;
      } else if (isIgnored(file.rel, false, file.rules)) {
        continue;
      }
      let stat;
      try {
        opts.observer?.statOperation?.();
        stat = lstatSync(file.abs, { bigint: true });
      } catch (error) {
        diagnostics.push({
          kind: "unreadable-file",
          path: file.rel,
          code: errorCode(error),
          message: `Cannot inspect file ${file.rel} (${errorCode(error)}).`,
        });
        continue;
      }
      if (!stat.isFile()) continue;
      out.push({
        path: file.rel,
        size: Number(stat.size),
        mtimeNs: stat.mtimeNs.toString(),
        ctimeNs: stat.ctimeNs.toString(),
        ino: stat.ino.toString(),
        dev: stat.dev.toString(),
        mode: Number(stat.mode),
      });
    }

    level = nextLevel;
  }

  for (const path of [...cachedByPath.keys()]) {
    if (activePaths.has(path)) continue;
    cachedByPath.delete(path);
    if (path.endsWith(".gitignore")) {
      ignoreFileStats.cacheMiss = true;
      ignoreFileStats.cacheMisses++;
    }
  }

  const ignoreFilesCache = [...cachedByPath.values()].sort((a, b) =>
    a.path.localeCompare(b.path),
  );
  const ignoreFileCache =
    ignoreFilesCache.find((entry) => entry.path === ".gitignore") ?? null;
  out.sort((a, b) => a.path.localeCompare(b.path));
  return { files: out, ignoreFileCache, ignoreFilesCache, ignoreFileStats, diagnostics };
}
