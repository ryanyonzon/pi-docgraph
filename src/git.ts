import { execFileSync } from "node:child_process";

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed";

export interface ChangedFile {
  path: string;
  status: ChangeStatus;
  oldPath?: string;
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
      out.push({ path, status: kind });
    }
  }
  return out;
}

export function getGitChangedFiles(root: string): ChangedFile[] {
  const out = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (!out) return [];
  return parsePorcelainStatus(out);
}

/** Tracked changes between `rev` and the current working tree. */
export function getGitDiffSince(root: string, rev: string): ChangedFile[] {
  const out = git(root, ["diff", "--name-status", "-M", rev]);
  if (!out) return [];
  const changes: ChangedFile[] = [];
  for (const line of out.split("\n")) {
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
