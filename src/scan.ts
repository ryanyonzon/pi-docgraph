import { lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  isBinaryPath,
  isSecretPath,
  safeReadFile,
  safeStatFile,
  type FsObserver,
} from "./security.js";
import type { CachedIgnoreFile } from "./types.js";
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

interface IgnoreRule {
  pattern: string;
  negate: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
}

function globToRegex(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      out += "\\" + ch;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`);
}

export function parseIgnoreLines(lines: string[]): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of lines) {
    let line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    let negate = false;
    if (line.startsWith("!")) {
      negate = true;
      line = line.slice(1);
    }
    let dirOnly = false;
    if (line.endsWith("/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    if (!line) continue;
    const anchored = line.startsWith("/") || line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    const regex = globToRegex(line);
    rules.push({ pattern: line, negate, dirOnly, anchored, regex });
  }
  return rules;
}

function matchesRule(relPath: string, isDir: boolean, rule: IgnoreRule): boolean {
  if (rule.dirOnly && !isDir) {
    // A directory-only rule also matches descendants; handled by caller.
  }
  const segments = relPath.split("/");
  if (rule.anchored) {
    return rule.regex.test(relPath);
  }
  return segments.some((seg) => rule.regex.test(seg)) || rule.regex.test(relPath);
}

export function isIgnored(
  relPath: string,
  isDir: boolean,
  rules: IgnoreRule[],
): boolean {
  let ignored = false;
  const segments = relPath.split("/");
  for (const rule of rules) {
    // Check the path itself and each ancestor directory for directory rules.
    let matched = matchesRule(relPath, isDir, rule);
    if (!matched && rule.dirOnly) {
      for (let i = 1; i < segments.length; i++) {
        const prefix = segments.slice(0, i).join("/");
        if (matchesRule(prefix, true, rule)) {
          matched = true;
          break;
        }
      }
    }
    if (matched) ignored = !rule.negate;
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
      const raw = safeReadFile(root, ".gitignore", options.observer);
      if (raw !== null) rules.push(...parseIgnoreLines(raw.split("\n")));
    } catch {
      /* ignore unreadable .gitignore */
    }
  }
  rules.push(...parseIgnoreLines(extraExclude));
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
}

export interface ScanOptions {
  exclude?: string[];
  /** Include markdown docs (default true). */
  includeDocs?: boolean;
  /** Shared filesystem operation observer for indexing statistics. */
  observer?: FsObserver;
  /** Previously validated .gitignore cache entry. */
  ignoreCache?: CachedIgnoreFile | null;
}

export interface IgnoreFileStats {
  read: boolean;
  cacheHit: boolean;
  cacheMiss: boolean;
  bytesRead: number;
}

export interface ScanResult {
  files: ScannedFile[];
  ignoreFileCache: CachedIgnoreFile | null;
  ignoreFileStats: IgnoreFileStats;
}

/** Walk the repository deterministically, respecting ignores and safety rules. */
export function scanRepoFiles(root: string, opts: ScanOptions = {}): ScannedFile[] {
  return scanRepoFilesDetailed(root, opts).files;
}

/** Walk the repository while validating and reporting .gitignore cache usage. */
export function scanRepoFilesDetailed(root: string, opts: ScanOptions = {}): ScanResult {
  const absRoot = resolve(root);
  const ignoreFileStats: IgnoreFileStats = {
    read: false,
    cacheHit: false,
    cacheMiss: false,
    bytesRead: 0,
  };
  let gitignoreLines: string[] | null = null;
  let ignoreFileCache: CachedIgnoreFile | null = null;
  const ignorePath = ".gitignore";
  const cachedIgnore =
    opts.ignoreCache && opts.ignoreCache.path === ignorePath ? opts.ignoreCache : null;
  const ignoreStat = safeStatFile(root, ignorePath, opts.observer);
  if (ignoreStat.ok) {
    if (cachedIgnore && sameFileMetadata(cachedIgnore.metadata, ignoreStat.metadata)) {
      gitignoreLines = cachedIgnore.lines;
      ignoreFileCache = cachedIgnore;
      ignoreFileStats.cacheHit = true;
    } else {
      ignoreFileStats.cacheMiss = true;
      const raw = safeReadFile(root, ignorePath, opts.observer);
      if (raw !== null) {
        gitignoreLines = raw.split("\n");
        ignoreFileStats.read = true;
        ignoreFileStats.bytesRead = Buffer.byteLength(raw);
        ignoreFileCache = {
          path: ignorePath,
          hash: sha256(raw),
          metadata: ignoreStat.metadata,
          lines: gitignoreLines,
        };
      }
    }
  } else if (cachedIgnore) {
    ignoreFileStats.cacheMiss = true;
  }

  const rules = [
    ...parseIgnoreLines(gitignoreLines ?? []),
    ...parseIgnoreLines(opts.exclude ?? []),
  ];
  const out: ScannedFile[] = [];

  const walk = (dirAbs: string, dirRel: string) => {
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    opts.observer?.directoryEntriesRead?.(entries.length);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
      // Never follow symlinks: avoids cycles and repo-root escapes.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (DEFAULT_EXCLUDED_DIRS.has(entry.name)) continue;
        if (isSecretPath(rel)) continue;
        if (isIgnored(rel, true, rules)) continue;
        const full = join(dirAbs, entry.name);
        try {
          opts.observer?.statOperation?.();
          if (!lstatSync(full).isDirectory()) continue;
        } catch {
          continue;
        }
        walk(full, rel);
      } else if (entry.isFile()) {
        if (isSecretPath(rel)) continue;
        if (isIgnored(rel, false, rules)) continue;
        if (isBinaryOrSkipped(rel)) continue;
        if (opts.includeDocs === false && /\.(md|mdx)$/i.test(entry.name)) continue;
        let stat;
        try {
          opts.observer?.statOperation?.();
          stat = lstatSync(join(dirAbs, entry.name), { bigint: true });
        } catch {
          continue;
        }
        if (!stat.isFile()) continue;
        out.push({
          path: rel,
          size: Number(stat.size),
          mtimeNs: stat.mtimeNs.toString(),
          ctimeNs: stat.ctimeNs.toString(),
          ino: stat.ino.toString(),
          dev: stat.dev.toString(),
        });
      }
    }
  };

  walk(absRoot, "");
  return { files: out, ignoreFileCache, ignoreFileStats };
}

