import { existsSync } from "node:fs";
import { DEFAULT_MAX_DOCUMENT_BYTES, MAX_CONFIG_BYTES } from "./limits.js";
import type { BudgetMode, CachedConfigFile, DocgraphConfig } from "./types.js";
import { CONFIG_VERSION } from "./types.js";
import {
  resolveRepoPath,
  safeReadFileBounded,
  safeStatFile,
  writeGenerated,
  type FsObserver,
} from "./security.js";
import { sameFileMetadata, sha256 } from "./utils.js";

export const CONFIG_PATH = ".docgraph/config.json";
export const INDEX_PATH = ".docgraph/index.json";
export const MANIFEST_PATH = ".docgraph/manifest.json";
export const METRICS_PATH = ".docgraph/metrics.json";
export const SEARCH_INDEX_PATH = ".docgraph/search-index.json";

export const DEFAULT_CONFIG: DocgraphConfig = {
  version: CONFIG_VERSION,
  context: {
    defaultBudget: 1200,
    maximumBudget: 4000,
    budgetMode: "soft",
  },
  exclude: [],
  indexing: {
    maxAnalysisBytes: 512_000,
    maxDocumentBytes: DEFAULT_MAX_DOCUMENT_BYTES,
  },
  metrics: {
    enabled: false,
  },
};

function cloneDefaultConfig(): DocgraphConfig {
  return {
    ...DEFAULT_CONFIG,
    context: { ...DEFAULT_CONFIG.context },
    exclude: [],
    indexing: { ...DEFAULT_CONFIG.indexing },
    metrics: { ...DEFAULT_CONFIG.metrics },
  };
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function normalizeConfig(parsed: Partial<DocgraphConfig> | undefined): DocgraphConfig {
  const value = parsed ?? {};
  const defaultBudget = positiveInt(
    value.context?.defaultBudget,
    DEFAULT_CONFIG.context.defaultBudget,
  );
  const maximumBudget = positiveInt(
    value.context?.maximumBudget,
    DEFAULT_CONFIG.context.maximumBudget,
  );
  const budgetMode: BudgetMode =
    value.context?.budgetMode === "hard" ? "hard" : "soft";
  return {
    version: CONFIG_VERSION,
    context: {
      defaultBudget: Math.min(defaultBudget, maximumBudget),
      maximumBudget,
      budgetMode,
    },
    exclude: Array.isArray(value.exclude)
      ? value.exclude.filter((p): p is string => typeof p === "string" && p.length > 0)
      : [],
    indexing: {
      maxAnalysisBytes: positiveInt(
        value.indexing?.maxAnalysisBytes,
        DEFAULT_CONFIG.indexing.maxAnalysisBytes,
      ),
      maxDocumentBytes: positiveInt(
        value.indexing?.maxDocumentBytes,
        DEFAULT_CONFIG.indexing.maxDocumentBytes,
      ),
    },
    metrics: {
      enabled: value.metrics?.enabled === true,
    },
  };
}

function parseConfig(raw: string): DocgraphConfig {
  try {
    return normalizeConfig(JSON.parse(raw) as Partial<DocgraphConfig>);
  } catch {
    return cloneDefaultConfig();
  }
}

export function loadConfig(root: string, observer?: FsObserver): DocgraphConfig {
  try {
    const read = safeReadFileBounded(root, CONFIG_PATH, MAX_CONFIG_BYTES, observer);
    if (!read.ok) return cloneDefaultConfig();
    return parseConfig(read.content);
  } catch {
    return cloneDefaultConfig();
  }
}

export interface ConfigIndexLoadResult {
  config: DocgraphConfig;
  cache: CachedConfigFile | null;
  cacheHit: boolean;
  cacheMiss: boolean;
  read: boolean;
  bytesRead: number;
}

/** Load config for indexing, reusing a hash/metadata-validated parsed cache. */
export function loadConfigForIndex(
  root: string,
  cached: CachedConfigFile | null,
  observer?: FsObserver,
): ConfigIndexLoadResult {
  const stat = safeStatFile(root, CONFIG_PATH, observer);
  if (!stat.ok) {
    return {
      config: cloneDefaultConfig(),
      cache: null,
      cacheHit: false,
      cacheMiss: cached !== null,
      read: false,
      bytesRead: 0,
    };
  }
  if (
    cached &&
    cached.path === CONFIG_PATH &&
    sameFileMetadata(cached.metadata, stat.metadata)
  ) {
    return {
      config: normalizeConfig(cached.config),
      cache: cached,
      cacheHit: true,
      cacheMiss: false,
      read: false,
      bytesRead: 0,
    };
  }
  const read = safeReadFileBounded(root, CONFIG_PATH, MAX_CONFIG_BYTES, observer);
  if (!read.ok) {
    return {
      config: cloneDefaultConfig(),
      cache: null,
      cacheHit: false,
      cacheMiss: true,
      read: false,
      bytesRead: 0,
    };
  }
  const config = parseConfig(read.content);
  return {
    config,
    cache: {
      path: CONFIG_PATH,
      hash: sha256(read.content),
      metadata: stat.metadata,
      config,
    },
    cacheHit: false,
    cacheMiss: true,
    read: true,
    bytesRead: read.bytes,
  };
}

/** Write the default config only if it does not already exist. */
export function ensureConfig(root: string): boolean {
  const full = resolveRepoPath(root, CONFIG_PATH);
  if (existsSync(full)) return false;
  return writeGenerated(root, CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n");
}

/**
 * Normalize a requested budget: finite positive numbers are floored and
 * clamped to [1, maximumBudget]; non-positive, non-finite, or non-numeric
 * values fall back to the configured defaultBudget.
 */
export function resolveBudget(
  config: DocgraphConfig,
  requested?: number,
): number {
  const max = config.context.maximumBudget;
  const value = positiveInt(requested, config.context.defaultBudget);
  return Math.max(1, Math.min(value, max));
}

/** Request-level mode overrides config when valid; invalid values fall back to config. */
export function resolveBudgetMode(
  config: DocgraphConfig,
  requested?: unknown,
): BudgetMode {
  if (requested === "hard" || requested === "soft") return requested;
  return config.context.budgetMode;
}
