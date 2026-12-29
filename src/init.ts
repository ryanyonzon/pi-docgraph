import { ensureConfig, loadConfig } from "./config.js";
import { buildManifest, loadManifest, writeManifest } from "./documents.js";
import { buildIndex, readIndex, writeIndex } from "./indexer.js";
import { scaffoldDocs, type ScaffoldResult } from "./scaffold.js";
import type { Manifest, ProjectIndex } from "./types.js";

export interface InitOptions {
  projectName?: string;
  force?: boolean;
}

export interface InitResult {
  index: ProjectIndex;
  manifest: Manifest;
  created: string[];
  skipped: string[];
  docsCount: number;
}

/** Initialize or refresh the workspace. Idempotent; never overwrites user docs. */
export function initService(root: string, opts: InitOptions = {}): InitResult {
  ensureConfig(root);
  loadConfig(root);

  const oldIndex = opts.force ? null : readIndex(root);
  let index = buildIndex(root, { previous: oldIndex, force: opts.force, write: false });

  const scaffold: ScaffoldResult = scaffoldDocs(root, index, {
    projectName: opts.projectName,
  });

  // Docs are not part of the source index, so no re-index is needed after
  // scaffolding; build the manifest from the generated + existing docs.
  const existingManifest = loadManifest(root);
  const manifest = buildManifest(root, index, existingManifest);

  writeIndex(root, index);
  writeManifest(root, manifest);

  return {
    index,
    manifest,
    created: scaffold.created,
    skipped: scaffold.skipped,
    docsCount: Object.keys(manifest.documents).length,
  };
}

export function summarizeInit(result: InitResult): string {
  const parts = [`Initialized: ${result.index.stats.files} file(s) indexed, ${result.docsCount} doc(s) tracked.`];
  if (result.created.length > 0) parts.push(`Created: ${result.created.join(", ")}.`);
  return parts.join(" ");
}
