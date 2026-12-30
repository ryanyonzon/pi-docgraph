import { performance } from "node:perf_hooks";

import { loadConfig, resolveBudget } from "./config.js";
import { buildContext } from "./context.js";
import { loadManifest } from "./documents.js";
import { INITIALIZED_INJECTION } from "./events/injection.js";
import { summarizeMetrics } from "./metrics.js";
import { readDocument } from "./read.js";
import { isInitialized, statusService } from "./sync.js";
import { safeReadFileBounded } from "./security.js";
import { TOOL_SPECS } from "./tools/definitions.js";
import { estimateTokens, TOKEN_ESTIMATOR } from "./tokens.js";

export interface BenchmarkOptions {
  queries?: string[];
  budget?: number;
}

function defaultQueries(index: ReturnType<typeof statusService>["index"]): string[] {
  const dirs = index.directories
    .map((d) => d.path.split("/").filter(Boolean).pop() ?? "")
    .filter((n) => n && !["src", "lib", "app", "packages"].includes(n.toLowerCase()));
  const unique: string[] = [];
  for (const d of dirs) {
    if (!unique.includes(d)) unique.push(d);
    if (unique.length >= 3) break;
  }
  if (unique.length === 0) return ["entry point", "test"];
  return unique;
}

export function benchmarkRepository(root: string, opts: BenchmarkOptions = {}) {
  if (!isInitialized(root)) {
    throw new Error("Run docgraph_init before benchmarking.");
  }
  const snapshot = statusService(root);
  const index = snapshot.index;
  const manifest = loadManifest(root);
  const config = loadConfig(root);
  const budget = resolveBudget(config, opts.budget);
  const maxBudget = config.context.maximumBudget;

  const toolTokens = TOOL_SPECS.map((t) => ({
    name: t.name,
    estimatedTokens: estimateTokens(
      `${t.name} ${t.description} ${JSON.stringify(t.parameters)}`,
    ),
  }));
  const toolOverheadTokens = toolTokens.reduce((n, t) => n + t.estimatedTokens, 0);
  const injectionTokens = estimateTokens(INITIALIZED_INJECTION);

  const docPaths = Object.keys(manifest?.documents ?? {});
  let rawDocsTokens = 0;
  let summaryDocsTokens = 0;
  for (const path of docPaths) {
    const read = safeReadFileBounded(root, path, config.indexing.maxDocumentBytes);
    const raw = read.ok ? read.content : "";
    rawDocsTokens += estimateTokens(raw);
    const summary = readDocument(root, { path, mode: "summary", budget: maxBudget });
    summaryDocsTokens += summary.estimatedTokens;
  }

  const queries = opts.queries && opts.queries.length > 0 ? opts.queries : defaultQueries(index);
  const contextQueries = queries.map((query) => {
    const started = performance.now();
    const result = buildContext(root, { query, budget });
    const latencyMs = performance.now() - started;
    return {
      query,
      budget: result.budget,
      estimatedTokens: result.estimatedTokens,
      truncated: result.truncated,
      omitted: result.omitted,
      latencyMs,
      search: result.search,
    };
  });
  const contextTokens = contextQueries.reduce((n, q) => n + q.estimatedTokens, 0);

  const withoutDocgraph = rawDocsTokens;
  const withDocgraph = injectionTokens + toolOverheadTokens + contextTokens;
  const singleTask =
    injectionTokens + toolOverheadTokens + (contextQueries[0]?.estimatedTokens ?? 0);

  return {
    estimator: TOKEN_ESTIMATOR,
    note: "Estimated retrieval overhead, not an end-to-end coding-agent benchmark or task-success measurement.",
    root,
    documents: docPaths.length,
    index: {
      discoveredFiles: index.stats.discoveredFiles,
      files: index.stats.files,
      symbols: index.stats.symbols,
      routes: index.routes.length,
      tests: index.stats.testFiles,
      parsedFiles: index.stats.parsedFiles,
      astParses: index.stats.astParses,
      reusedFiles: index.stats.reusedFiles,
      filesRead: index.stats.filesRead,
      bytesRead: index.stats.bytesRead,
      fingerprintReads: index.stats.fingerprintReads,
      filesHashed: index.stats.filesHashed,
      metadataCacheHits: index.stats.metadataCacheHits,
      metadataCacheMisses: index.stats.metadataCacheMisses,
      packageMetadataReads: index.stats.packageMetadataReads,
      packageMetadataCacheHits: index.stats.packageMetadataCacheHits,
      packageMetadataCacheMisses: index.stats.packageMetadataCacheMisses,
      workspaceConfigReads: index.stats.workspaceConfigReads,
      workspaceConfigCacheHits: index.stats.workspaceConfigCacheHits,
      workspaceConfigCacheMisses: index.stats.workspaceConfigCacheMisses,
      configReads: index.stats.configReads,
      configCacheHits: index.stats.configCacheHits,
      configCacheMisses: index.stats.configCacheMisses,
      indexCacheReads: index.stats.indexCacheReads,
      ancillaryContentReads: index.stats.ancillaryContentReads,
      filesystemStatOperations: index.stats.filesystemStatOperations,
      directoryEntriesRead: index.stats.directoryEntriesRead,
      skippedAnalysisFiles: index.stats.skippedAnalysisFiles,
      durationMs: index.stats.durationMs,
      search: { ...index.stats.search },
    },
    toolOverhead: {
      estimatedTokens: toolOverheadTokens,
      tools: toolTokens,
    },
    contextInjection: {
      estimatedTokens: injectionTokens,
    },
    retrieval: {
      rawDocsEstimatedTokens: rawDocsTokens,
      summaryDocsEstimatedTokens: summaryDocsTokens,
      contextQueries,
      contextEstimatedTokens: contextTokens,
    },
    comparison: {
      baseline: "full-docs read (read every discovered document in full)",
      withoutDocgraphFullDocsEstimatedTokens: withoutDocgraph,
      withDocgraphSingleTaskEstimatedTokens: singleTask,
      withDocgraphAllQueriesEstimatedTokens: withDocgraph,
      withDocgraphOverheadEstimatedTokens: withDocgraph,
      note: "Compares estimated retrieval input only (tool schemas + injection + one or all context queries); official tokenizer measurements differ from chars/4 estimates. Not a coding-task outcome measurement.",
    },
    metrics: summarizeMetrics(root),
  };
}
