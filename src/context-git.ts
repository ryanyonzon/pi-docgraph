import { getGitChangedFiles, getGitDiffSince } from "./git.js";

/** Paths changed in git working tree, used only as a small ranking boost. */
export function gitChangedPathsForBoost(root: string): Set<string> {
  return new Set(getGitChangedFiles(root).map((c) => c.path));
}

/** Working-tree and committed paths changed since the manifest revision. */
export function gitChangedPathsSince(
  root: string,
  revision: string | null,
): Set<string> {
  const paths = new Set<string>();
  for (const change of getGitChangedFiles(root)) {
    paths.add(change.path);
    if (change.oldPath) paths.add(change.oldPath);
  }
  if (revision) {
    for (const change of getGitDiffSince(root, revision)) {
      paths.add(change.path);
      if (change.oldPath) paths.add(change.oldPath);
    }
  }
  return paths;
}
