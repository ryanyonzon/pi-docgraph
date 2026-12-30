import { existsSync } from "node:fs";
import type { BudgetMode, CachedConfigFile, DocgraphConfig } from "./types.js";
import { CONFIG_VERSION } from "./types.js";
import {
  resolveRepoPath,
  safeReadFile,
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

function parseConfig(raw: string): DocgraphConfig {
  try {
    const parsed = JSON.parse(raw) as Partial<DocgraphConfig>;
    const defaultBudget = positiveInt(
      parsed.context?.defaultBudget,
      DEFAULT_CONFIG.context.defaultBudget,
    );
    const maximumBudget = positiveInt(
      parsed.context?.maximumBudget,
      DEFAULT_CONFIG.context.maximumBudget,
    );
    const budgetMode: BudgetMode =
      parsed.context?.budgetMode === "hard" ? "hard" : "soft";
    return {
      version: CONFIG_VERSION,
      context: {
        defaultBudget: Math.min(defaultBudget, maximumBudget),
        maximumBudget,
        budgetMode,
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
      metrics: {
        enabled: parsed.metrics?.enabled === true,
      },
    };
  } catch {
    return cloneDefaultConfig();
  }
}

function cloneConfig(config: DocgraphConfig): DocgraphConfig {
  return {
    version: config.version,
    context: { ...config.context },
    exclude: [...config.exclude],
    indexing: { ...config.indexing },
    metrics: { ...config.metrics },
  };
}

export function loadConfig(root: string, observer?: FsObserver): DocgraphConfig {
  try {
    const raw = safeReadFile(root, CONFIG_PATH, observer);
    if (raw === null) return cloneDefaultConfig();
    return parseConfig(raw);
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
      config: cloneConfig(cached.config),
      cache: cached,
      cacheHit: true,
      cacheMiss: false,
      read: false,
      bytesRead: 0,
    };
  }
  const raw = safeReadFile(root, CONFIG_PATH, observer);
  if (raw === null) {
    return {
      config: cloneDefaultConfig(),
      cache: null,
      cacheHit: false,
      cacheMiss: true,
      read: false,
      bytesRead: 0,
    };
  }
  const config = parseConfig(raw);
  return {
    config,
    cache: {
      path: CONFIG_PATH,
      hash: sha256(raw),
      metadata: stat.metadata,
      config,
    },
    cacheHit: false,
    cacheMiss: true,
    read: true,
    bytesRead: Buffer.byteLength(raw),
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
