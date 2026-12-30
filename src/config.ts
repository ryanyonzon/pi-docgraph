import { existsSync } from "node:fs";
import type { DocgraphConfig } from "./types.js";
import { CONFIG_VERSION } from "./types.js";
import { resolveRepoPath, safeReadFile, writeGenerated } from "./security.js";

export const CONFIG_PATH = ".docgraph/config.json";
export const INDEX_PATH = ".docgraph/index.json";
export const MANIFEST_PATH = ".docgraph/manifest.json";
export const METRICS_PATH = ".docgraph/metrics.json";

export const DEFAULT_CONFIG: DocgraphConfig = {
  version: CONFIG_VERSION,
  context: {
    defaultBudget: 1200,
    maximumBudget: 4000,
  },
  exclude: [],
  indexing: {
    maxAnalysisBytes: 512_000,
  },
};

function cloneDefaultConfig(): DocgraphConfig {
  return {
    ...DEFAULT_CONFIG,
    context: { ...DEFAULT_CONFIG.context },
    exclude: [],
    indexing: { ...DEFAULT_CONFIG.indexing },
  };
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

export function loadConfig(root: string): DocgraphConfig {
  try {
    const raw = safeReadFile(root, CONFIG_PATH);
    if (raw === null) return cloneDefaultConfig();
    const parsed = JSON.parse(raw) as Partial<DocgraphConfig>;
    const defaultBudget = positiveInt(
      parsed.context?.defaultBudget,
      DEFAULT_CONFIG.context.defaultBudget,
    );
    const maximumBudget = positiveInt(
      parsed.context?.maximumBudget,
      DEFAULT_CONFIG.context.maximumBudget,
    );
    return {
      version: CONFIG_VERSION,
      context: {
        defaultBudget: Math.min(defaultBudget, maximumBudget),
        maximumBudget,
      },
      exclude: Array.isArray(parsed.exclude)
        ? parsed.exclude.filter((p): p is string => typeof p === "string" && p.length > 0)
        : [],
      indexing: {
        maxAnalysisBytes: positiveInt(
          parsed.indexing?.maxAnalysisBytes,
          DEFAULT_CONFIG.indexing.maxAnalysisBytes,
        ),
      },
    };
  } catch {
    return cloneDefaultConfig();
  }
}

/** Write the default config only if it does not already exist. */
export function ensureConfig(root: string): boolean {
  const full = resolveRepoPath(root, CONFIG_PATH);
  if (existsSync(full)) return false;
  return writeGenerated(root, CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n");
}

export function resolveBudget(
  config: DocgraphConfig,
  requested?: number,
): number {
  const max = config.context.maximumBudget;
  const value = positiveInt(requested, config.context.defaultBudget);
  return Math.max(1, Math.min(value, max));
}
