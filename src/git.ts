import { execFileSync } from "node:child_process";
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

const REVISION_RE = /^[0-9a-f]{7,40}$/i;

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

export function getGitRevision(root: string): string | null {
  const out = git(root, ["rev-parse", "HEAD"]);
  const rev = out?.trim();
  return rev && REVISION_RE.test(rev) ? rev : null;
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
  if (!REVISION_RE.test(rev)) return [];
  const out = git(root, ["diff", "--name-status", "-M", "-z", rev, "HEAD"]);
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

  const revision = getGitRevision(root);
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
  } else if (!REVISION_RE.test(previousRevision)) {
    reliable = false;
  } else if (revision === null) {
    reliable = false;
  } else if (revision !== previousRevision) {
    const diffRaw = git(root, [
      "diff",
      "--name-status",
      "-M",
      "-z",
      previousRevision,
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

  return {
    available: true,
    revision,
    workingTreePaths: [...workingTree].sort(),
    revisionPaths: [...revisionChanged].sort(),
    reliable,
  };
}
