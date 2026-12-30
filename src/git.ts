import { execFileSync, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed";

export interface ChangedFile {
  path: string;
  status: ChangeStatus;
  oldPath?: string;
  /** True for untracked working-tree files (not content-tracked by Git). */
  untracked?: boolean;
}

export type GitObjectFormat = "sha1" | "sha256";

const REVISION_RE: Record<GitObjectFormat, RegExp> = {
  sha1: /^[0-9a-f]{7,40}$/i,
  sha256: /^[0-9a-f]{7,64}$/i,
};

const FULL_REVISION_RE: Record<GitObjectFormat, RegExp> = {
  sha1: /^[0-9a-f]{40}$/i,
  sha256: /^[0-9a-f]{64}$/i,
};

function git(root: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd: root,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15_000,
    });
  } catch {
    return null;
  }
}

/** Detect the repository's stored Git object format. */
export function getGitObjectFormat(root: string): GitObjectFormat | null {
  const out = git(root, ["rev-parse", "--show-object-format=storage"]);
  if (out !== null) {
    const format = out.trim().toLowerCase();
    return format === "sha1" || format === "sha256" ? format : null;
  }
  // Older Git versions do not support --show-object-format and cannot create
  // SHA-256 repositories. Fall back only after confirming this is a Git repo.
  const gitDir = git(root, ["rev-parse", "--git-dir"]);
  if (gitDir === null || !gitDir.trim()) return null;
  const configured = git(root, ["config", "--get", "extensions.objectformat"]);
  const format = configured?.trim().toLowerCase();
  return format === "sha1" || format === "sha256" ? format : "sha1";
}

/** Validate a revision string against the repository's object format. */
export function isValidGitRevision(
  revision: unknown,
  format: GitObjectFormat,
): revision is string {
  return typeof revision === "string" && REVISION_RE[format].test(revision);
}

function resolveCommitSpec(root: string, spec: string): string | null {
  const args = ["rev-parse", "--verify", "--end-of-options", `${spec}^{commit}`];
  // Keep compatibility with older Git versions lacking --end-of-options. The
  // spec is either HEAD or a lexically validated hexadecimal revision.
  const out = git(root, args) ?? git(root, ["rev-parse", "--verify", `${spec}^{commit}`]);
  const resolved = out?.trim().toLowerCase();
  return resolved || null;
}

/**
 * Resolve a (possibly abbreviated) revision to its canonical full commit ID.
 * Rejects malformed, incompatible, ambiguous, missing, or non-commit revisions.
 */
export function resolveGitRevision(
  root: string,
  revision: unknown,
  format?: GitObjectFormat | null,
): string | null {
  const repoFormat = format === undefined ? getGitObjectFormat(root) : format;
  if (repoFormat !== "sha1" && repoFormat !== "sha256") return null;
  if (!isValidGitRevision(revision, repoFormat)) return null;
  const resolved = resolveCommitSpec(root, revision);
  if (resolved === null || !FULL_REVISION_RE[repoFormat].test(resolved)) return null;
  return resolved;
}

function resolveCanonicalGitBaseline(
  root: string,
  revision: unknown,
  format: GitObjectFormat,
): string | null {
  if (typeof revision !== "string" || !FULL_REVISION_RE[format].test(revision)) {
    return null;
  }
  const resolved = resolveGitRevision(root, revision, format);
  if (resolved === null || resolved !== revision.toLowerCase()) return null;
  return resolved;
}

/**
 * Validate persisted index baseline metadata. Unlike general revision
 * resolution, this requires the canonical full commit ID for the repository's
 * object format and rejects abbreviated revisions even when Git can resolve
 * them.
 */
export function isCanonicalGitBaseline(
  root: string,
  revision: unknown,
  format?: GitObjectFormat | null,
): boolean {
  const repoFormat = format === undefined ? getGitObjectFormat(root) : format;
  if (repoFormat !== "sha1" && repoFormat !== "sha256") return false;
  return resolveCanonicalGitBaseline(root, revision, repoFormat) !== null;
}

function getGitRevisionForFormat(root: string, format: GitObjectFormat): string | null {
  const revision = resolveCommitSpec(root, "HEAD");
  return revision !== null && FULL_REVISION_RE[format].test(revision) ? revision : null;
}

export function getGitRevision(root: string): string | null {
  const format = getGitObjectFormat(root);
  return format ? getGitRevisionForFormat(root, format) : null;
}

function statusKind(x: string, y: string): ChangeStatus | null {
  if (x === "?" && y === "?") return "added";
  if (x === "!" && y === "!") return null;
  if (x === "R" || y === "R" || x === "C" || y === "C") return "renamed";
  if (x === "D" || y === "D") return "deleted";
  if (x === "A" || y === "A") return "added";
  if (x === "M" || y === "M" || x === "T" || y === "T") return "modified";
  if (x === "U" || y === "U") return "modified";
  return null;
}

function parsePorcelainStatusChecked(raw: string): ChangedFile[] | null {
  const tokens = raw.split("\0");
  if (tokens.length > 0 && tokens[tokens.length - 1] === "") tokens.pop();
  const out: ChangedFile[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    // Porcelain v1 -z records are `XY PATH`, followed by the original path
    // for rename/copy records.
    if (token.length < 4 || token[2] !== " ") return null;
    const x = token[0]!;
    const y = token[1]!;
    const path = token.slice(3);
    if (!path) return null;
    if (x === "!" && y === "!") continue;
    const kind = statusKind(x, y);
    if (!kind) return null;
    if (kind === "renamed") {
      const oldPath = tokens[++i];
      if (!oldPath) return null;
      out.push({ path, status: kind, oldPath });
    } else {
      out.push({
        path,
        status: kind,
        ...(x === "?" && y === "?" ? { untracked: true } : {}),
      });
    }
  }
  return out;
}

/** Parse `git status --porcelain=v1 -z` output into changed files. */
export function parsePorcelainStatus(raw: string): ChangedFile[] {
  return parsePorcelainStatusChecked(raw) ?? [];
}

/**
 * Parse `git diff --name-status -M -z` output. Rename/copy records contain
 * both the original and destination paths, each NUL-delimited.
 */
export function parseNameStatusZ(raw: string): ChangedFile[] | null {
  const tokens = raw.split("\0");
  if (tokens.length > 0 && tokens[tokens.length - 1] === "") tokens.pop();
  const changes: ChangedFile[] = [];
  for (let i = 0; i < tokens.length; ) {
    const code = tokens[i++]!;
    if (!/^[ACDMRTUXB][0-9]*$/.test(code)) return null;
    const status = code[0]!;
    if (status === "R" || status === "C") {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (!oldPath || !newPath) return null;
      changes.push({ path: newPath, status: "renamed", oldPath });
    } else {
      const path = tokens[i++];
      if (!path) return null;
      if (status === "D") changes.push({ path, status: "deleted" });
      else if (status === "A") changes.push({ path, status: "added" });
      else changes.push({ path, status: "modified" });
    }
  }
  return changes;
}

export function getGitChangedFiles(root: string): ChangedFile[] {
  const out = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (out === null) return [];
  return parsePorcelainStatus(out);
}

/** Committed tracked changes between `rev` and HEAD (excludes working tree). */
export function getGitDiffSince(root: string, rev: string): ChangedFile[] {
  const resolved = resolveGitRevision(root, rev);
  if (resolved === null) return [];
  const out = git(root, ["diff", "--name-status", "-M", "-z", resolved, "HEAD"]);
  if (out === null) return [];
  return parseNameStatusZ(out) ?? [];
}

function gitRootMatches(root: string, topLevel: string): boolean {
  try {
    return realpathSync(resolve(root)) === realpathSync(topLevel.trim());
  } catch {
    return false;
  }
}

/** True when `root` is the top-level worktree of a Git repository. */
export function isGitWorktreeRoot(root: string): boolean {
  const top = git(root, ["rev-parse", "--show-toplevel"]);
  return top !== null && top.trim().length > 0 && gitRootMatches(root, top);
}

/**
 * Ask Git which repository-relative paths are ignored. Uses Git's native
 * ignore engine (root/nested .gitignore, info/exclude, global excludes, and
 * negation/precedence rules). Returns null when Git cannot answer so callers
 * can use the deterministic fallback matcher.
 */
export function getGitIgnoredPaths(root: string, paths: string[]): Set<string> | null {
  if (paths.length === 0) return new Set();
  const input = `${paths.join("\0")}\0`;
  let result;
  try {
    result = spawnSync("git", ["check-ignore", "--stdin", "-z"], {
      cwd: root,
      input,
      encoding: "utf-8",
      maxBuffer: Math.max(1024 * 1024, input.length * 4),
      timeout: 15_000,
    });
  } catch {
    return null;
  }
  if (result.error) return null;
  // Git exits 0 when at least one path is ignored and 1 when none are.
  if (result.status !== 0 && result.status !== 1) return null;
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const ignored = new Set<string>();
  for (const token of stdout.split("\0")) {
    if (token) ignored.add(token);
  }
  return ignored;
}

export interface GitChangeSet {
  /** Git is available and this repository root is the Git worktree root. */
  available: boolean;
  revision: string | null;
  /** Tracked paths currently staged/unstaged/deleted/renamed relative to HEAD. */
  workingTreePaths: string[];
  /** Committed paths changed between the previous index revision and HEAD. */
  revisionPaths: string[];
  /** Whether change sets fully describe tracked changes since the previous index. */
  reliable: boolean;
}

/**
 * Compute Git change information for incremental indexing. `previousRevision`
 * is `undefined` when there is no previous index to compare against.
 *
 * Committed changes (`revisionPaths`) are computed only between the previously
 * indexed revision and HEAD. Working-tree changes (`workingTreePaths`) are
 * computed independently from Git status relative to HEAD, so uncommitted
 * modifications never leak into the committed change set.
 */
export function getGitChangeSet(
  root: string,
  previousRevision: string | null | undefined,
): GitChangeSet {
  const top = git(root, ["rev-parse", "--show-toplevel"]);
  if (top === null || !top.trim() || !gitRootMatches(root, top)) {
    return {
      available: false,
      revision: null,
      workingTreePaths: [],
      revisionPaths: [],
      reliable: false,
    };
  }

  const format = getGitObjectFormat(root);
  const revision = format ? getGitRevisionForFormat(root, format) : null;
  const statusRaw = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (statusRaw === null) {
    return {
      available: true,
      revision,
      workingTreePaths: [],
      revisionPaths: [],
      reliable: false,
    };
  }

  let reliable = true;
  const statusChanges = parsePorcelainStatusChecked(statusRaw);
  if (statusChanges === null) reliable = false;
  const workingTree = new Set<string>();
  for (const change of statusChanges ?? []) {
    if (change.untracked) continue;
    workingTree.add(change.path);
    if (change.oldPath) workingTree.add(change.oldPath);
  }

  const revisionChanged = new Set<string>();
  if (previousRevision === undefined) {
    // No previous index exists yet; there is no committed baseline to compare.
  } else if (previousRevision === null) {
    // A previous index without a HEAD revision cannot be compared against new commits.
    if (revision !== null) reliable = false;
  } else {
    // Validate the persisted baseline as a canonical full commit ID. Abbreviated,
    // malformed, incompatible, missing, or non-commit revisions make the
    // baseline unreliable even when Git could resolve them.
    const resolvedPrevious =
      format === null
        ? null
        : resolveCanonicalGitBaseline(root, previousRevision, format);
    if (resolvedPrevious === null) {
      reliable = false;
    } else if (revision === null) {
      reliable = false;
    } else if (revision !== resolvedPrevious) {
      const diffRaw = git(root, [
        "diff",
        "--name-status",
        "-M",
        "-z",
        resolvedPrevious,
        "HEAD",
      ]);
      if (diffRaw === null) {
        reliable = false;
      } else {
        const changes = parseNameStatusZ(diffRaw);
        if (changes === null) {
          reliable = false;
        } else {
          for (const change of changes) {
            revisionChanged.add(change.path);
            if (change.oldPath) revisionChanged.add(change.oldPath);
          }
        }
      }
    }
  }

  return {
    available: true,
    revision,
    workingTreePaths: [...workingTree].sort(),
    revisionPaths: [...revisionChanged].sort(),
    reliable,
  };
}
