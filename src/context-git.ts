import { getGitChangedFiles } from "./git.js";

/** Paths changed in git working tree, used only as a small ranking boost. */
export function gitChangedPathsForBoost(root: string): Set<string> {
  return new Set(getGitChangedFiles(root).map((c) => c.path));
}
