import { CONFIG_PATH, ensureConfig, loadConfig } from "./config.js";
import {
  buildManifest,
  createDocumentAnalysisStats,
  loadManifest,
  writeManifest,
} from "./documents.js";
import { buildIndexWithSearch, readIndex, writeIndex } from "./indexer.js";
import { withRepoLock } from "./lock.js";
import { writeSearchIndex } from "./search-index.js";
import { scaffoldDocs, type ScaffoldResult } from "./scaffold.js";
import { safeExists } from "./security.js";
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
  return withRepoLock(root, () => {
    const hadConfig = safeExists(root, CONFIG_PATH);
    if (!ensureConfig(root) && !hadConfig) {
      throw new Error(
        "Failed to persist Docgraph config (.docgraph/config.json). Check repository write permissions.",
      );
    }
    loadConfig(root);

    const oldIndex = opts.force ? null : readIndex(root);
    const built = buildIndexWithSearch(root, {
      previous: oldIndex,
      force: opts.force,
      write: false,
    });
    const index = built.index;

    const scaffold: ScaffoldResult = scaffoldDocs(root, index, {
      projectName: opts.projectName,
    });

    // Docs are not part of the source index, so no re-index is needed after
    // scaffolding; build the manifest from the generated + existing docs.
    const existingManifest = loadManifest(root);
    const documentStats = createDocumentAnalysisStats();
    const manifest = buildManifest(root, index, existingManifest, documentStats);
    index.stats.documentAnalysis = documentStats;

    if (built.searchChanged && !writeSearchIndex(root, built.searchIndex)) {
      throw new Error(
        "Failed to persist Docgraph search index (.docgraph/search-index.json). Check repository write permissions.",
      );
    }
    if (!writeIndex(root, index)) {
      throw new Error(
        "Failed to persist Docgraph index (.docgraph/index.json). Check repository write permissions.",
      );
    }
    if (!writeManifest(root, manifest)) {
      throw new Error(
        "Failed to persist Docgraph manifest (.docgraph/manifest.json). Check repository write permissions.",
      );
    }

    return {
      index,
      manifest,
      created: scaffold.created,
      skipped: scaffold.skipped,
      docsCount: Object.keys(manifest.documents).length,
    };
  });
}

export function summarizeInit(result: InitResult): string {
  const parts = [`Initialized: ${result.index.stats.files} file(s) indexed, ${result.docsCount} doc(s) tracked.`];
  if (result.created.length > 0) parts.push(`Created: ${result.created.join(", ")}.`);
  return parts.join(" ");
}
