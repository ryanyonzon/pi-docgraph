import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { isSecretPath, resolveRepoPath } from "./security.js";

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

const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".tiff",
  ".pdf", ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar",
  ".mp3", ".mp4", ".mov", ".avi", ".wav", ".ogg", ".webm",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".wasm", ".exe", ".dll", ".so", ".dylib", ".class", ".jar",
  ".pyc", ".pyo", ".o", ".a", ".bin", ".dat", ".db", ".sqlite", ".sqlite3",
  ".map", ".lockb", ".DS_Store",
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

export function loadIgnoreRules(root: string, extraExclude: string[] = []): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  try {
    const full = resolveRepoPath(root, ".gitignore");
    if (existsSync(full)) {
      rules.push(...parseIgnoreLines(readFileSync(full, "utf-8").split("\n")));
    }
  } catch {
    /* ignore unreadable .gitignore */
  }
  rules.push(...parseIgnoreLines(extraExclude));
  return rules;
}

export function isBinaryPath(relPath: string): boolean {
  const base = relPath.split("/").pop() ?? "";
  const lower = base.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot >= 0 && BINARY_EXTENSIONS.has(lower.slice(dot));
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
}

export interface ScanOptions {
  exclude?: string[];
  /** Include markdown docs (default true). */
  includeDocs?: boolean;
}

/** Walk the repository deterministically, respecting ignores and safety rules. */
export function scanRepoFiles(root: string, opts: ScanOptions = {}): ScannedFile[] {
  const absRoot = resolve(root);
  const rules = loadIgnoreRules(root, opts.exclude ?? []);
  const out: ScannedFile[] = [];

  const walk = (dirAbs: string, dirRel: string) => {
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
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
        let size = 0;
        try {
          size = lstatSync(join(dirAbs, entry.name)).size;
        } catch {
          continue;
        }
        out.push({ path: rel, size });
      }
    }
  };

  walk(absRoot, "");
  return out;
}

