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
  return rev && /^[0-9a-f]{7,40}$/i.test(rev) ? rev : null;
}

function statusKind(x: string, y: string): ChangeStatus | null {
  if (x === "?" && y === "?") return "added";
  if (x === "!" && y === "!") return null;
  if (x === "R" || y === "R" || x === "C" || y === "C") return "renamed";
  if (x === "D" || y === "D") return "deleted";
  if (x === "A" || y === "A") return "added";
  if (x === "M" || y === "M" || x === "T" || y === "T") return "modified";
  return null;
}

/** Parse `git status --porcelain=v1 -z` output into changed files. */
export function parsePorcelainStatus(raw: string): ChangedFile[] {
  const tokens = raw.split("\0");
  const out: ChangedFile[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.length < 4) continue;
    const x = token[0]!;
    const y = token[1]!;
    const path = token.slice(3);
    const kind = statusKind(x, y);
    if (!kind) continue;
    if (kind === "renamed") {
      const oldPath = tokens[++i] ?? "";
      out.push({ path, status: kind, oldPath });
    } else {
      out.push({ path, status: kind, ...(x === "?" && y === "?" ? { untracked: true } : {}) });
    }
  }
  return out;
}

function parseNameStatus(raw: string): ChangedFile[] {
  const changes: ChangedFile[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const code = parts[0] ?? "";
    if (code.startsWith("R") || code.startsWith("C")) {
      const oldPath = parts[1] ?? "";
      const newPath = parts[2] ?? "";
      if (newPath) changes.push({ path: newPath, status: "renamed", oldPath });
    } else if (code.startsWith("D")) {
      if (parts[1]) changes.push({ path: parts[1], status: "deleted" });
    } else if (code.startsWith("A")) {
      if (parts[1]) changes.push({ path: parts[1], status: "added" });
    } else if (parts[1]) {
      changes.push({ path: parts[1], status: "modified" });
    }
  }
  return changes;
}

export function getGitChangedFiles(root: string): ChangedFile[] {
  const out = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (out === null) return [];
  return parsePorcelainStatus(out);
}

/** Tracked changes between `rev` and the current working tree. */
export function getGitDiffSince(root: string, rev: string): ChangedFile[] {
  const out = git(root, ["diff", "--name-status", "-M", rev]);
  if (out === null) return [];
  return parseNameStatus(out);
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
  /** Tracked paths changed between the previous index revision and the working tree. */
  revisionPaths: string[];
  /** Whether change sets fully describe tracked changes since the previous index. */
  reliable: boolean;
}

/**
 * Compute Git change information for incremental indexing. `previousRevision`
 * is `undefined` when there is no previous index to compare against.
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
  const statusRaw = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (statusRaw === null) {
    return {
      available: false,
      revision: null,
      workingTreePaths: [],
      revisionPaths: [],
      reliable: false,
    };
  }

  const revision = getGitRevision(root);
  const workingTree = new Set<string>();
  for (const change of parsePorcelainStatus(statusRaw)) {
    if (!change.untracked) workingTree.add(change.path);
  }

  const revisionChanged = new Set<string>();
  let reliable = true;
  if (previousRevision === null) {
    // A previous index without a HEAD revision cannot be compared against new commits.
    if (revision !== null) reliable = false;
  } else if (typeof previousRevision === "string" && revision !== previousRevision) {
    const diffRaw = git(root, ["diff", "--name-status", "-M", previousRevision]);
    if (diffRaw === null) {
      reliable = false;
    } else {
      for (const change of parseNameStatus(diffRaw)) revisionChanged.add(change.path);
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
