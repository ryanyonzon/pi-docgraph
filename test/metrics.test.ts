import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import defaultExport from "../src/index.ts";
import { benchmarkRepository } from "../src/benchmark.ts";
import { loadConfig } from "../src/config.ts";
import { initService } from "../src/init.ts";
import {
  flushMetrics,
  loadMetrics,
  METRICS_FLUSH_EVENT_THRESHOLD,
  recordMetric,
  recordMetricSafe,
  summarizeMetrics,
} from "../src/metrics.ts";
import { buildContext } from "../src/context.ts";
import { readDocument } from "../src/read.ts";
import { estimateTokens, TOKEN_ESTIMATOR } from "../src/tokens.ts";
import { TOOL_SPECS } from "../src/tools/definitions.ts";
import {
  cleanupTemp,
  makeCtx,
  makeTempRepo,
  mockPi,
  readRepoFile,
  runTool,
  toolText,
  writeAuthFixture,
  writeFiles,
} from "./helpers.ts";

function enableMetrics(cwd: string): void {
  mkdirSync(join(cwd, ".docgraph"), { recursive: true });
  writeFileSync(
    join(cwd, ".docgraph/config.json"),
    JSON.stringify({
      version: 1,
      context: { defaultBudget: 1200, maximumBudget: 4000, budgetMode: "soft" },
      exclude: [],
      indexing: { maxAnalysisBytes: 512_000 },
      metrics: { enabled: true },
    }),
  );
}

test("estimateTokens is conservative and labelled as an estimate", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
  assert.match(TOKEN_ESTIMATOR, /estimate/i);
});

test("metrics config is opt-in and disabled by default", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    initService(cwd);
    assert.equal(loadConfig(cwd).metrics.enabled, false);
    assert.equal(existsSync(join(cwd, ".docgraph/metrics.json")), false);

    writeFiles(cwd, {
      ".docgraph/config.json": JSON.stringify({
        version: 1,
        context: { defaultBudget: 1200, maximumBudget: 4000 },
        metrics: { enabled: "yes" },
      }),
    });
    assert.equal(loadConfig(cwd).metrics.enabled, false);

    enableMetrics(cwd);
    assert.equal(loadConfig(cwd).metrics.enabled, true);
  } finally {
    cleanupTemp(cwd);
  }
});

test("disabled metrics write no file and do not affect tool behavior", async () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    initService(cwd);
    const metricsPath = join(cwd, ".docgraph/metrics.json");
    const { pi, tools } = mockPi();
    defaultExport(pi);
    const { ctx } = makeCtx({ cwd });
    const tool = (name: string) => tools.find((t) => t.name === name)!;

    recordMetricSafe(cwd, { kind: "tool", tool: "x", responseText: "secret" });
    await runTool(tool("docgraph_context"), { query: "authentication" }, ctx);
    await runTool(tool("docgraph_read"), { path: "docs/OVERVIEW.md", mode: "summary" }, ctx);
    await runTool(tool("docgraph_sync"), { action: "status" }, ctx);

    assert.equal(existsSync(metricsPath), false);
    assert.equal(loadMetrics(cwd).totals.toolCalls, 0);
  } finally {
    cleanupTemp(cwd);
  }
});

test("metrics record tool responses, latency, cache counts and bounded events", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    enableMetrics(cwd);
    initService(cwd);
    recordMetric(cwd, {
      kind: "tool",
      tool: "docgraph_context",
      action: "context",
      key: "abc",
      responseText: "12345678",
      latencyMs: 12,
      budget: 100,
      cacheHits: 3,
      cacheMisses: 1,
    });
    recordMetric(cwd, {
      kind: "context_injection",
      tool: "before_agent_start",
      responseText: "inject me",
    });
    const data = loadMetrics(cwd);
    assert.equal(data.totals.toolCalls, 1);
    assert.equal(data.totals.estimatedResponseTokens, 2);
    assert.equal(data.totals.cacheHits, 3);
    assert.equal(data.totals.cacheMisses, 1);
    assert.equal(data.totals.totalLatencyMs, 12);
    assert.equal(data.totals.contextInjections, 1);
    assert.ok(data.totals.estimatedContextInjectionTokens > 0);
    assert.equal(data.events.length, 2);

    const summary = summarizeMetrics(cwd);
    assert.equal(summary.toolCalls, 1);
    assert.equal(summary.averageResponseTokens, 2);
    assert.equal(summary.estimator, TOKEN_ESTIMATOR);

    for (let i = 0; i < 120; i++) {
      recordMetricSafe(cwd, { kind: "tool", tool: "x", responseText: "a" });
    }
    const bounded = loadMetrics(cwd);
    assert.equal(bounded.events.length, 100);
    assert.equal(bounded.totals.toolCalls, 121);
  } finally {
    cleanupTemp(cwd);
  }
});

test("metrics detect repeated reads and recovery reads", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    enableMetrics(cwd);
    initService(cwd);
    recordMetric(cwd, {
      kind: "tool",
      tool: "docgraph_read",
      key: "docs/OVERVIEW.md#summary",
      responseText: "summary",
    });
    recordMetric(cwd, {
      kind: "tool",
      tool: "docgraph_read",
      key: "docs/OVERVIEW.md#summary",
      responseText: "summary",
    });
    recordMetric(cwd, {
      kind: "tool",
      tool: "docgraph_read",
      key: "docs/OVERVIEW.md#full",
      responseText: "full",
    });
    const data = loadMetrics(cwd);
    assert.equal(data.totals.repeatedReads, 1);
    assert.equal(data.totals.recoveryReads, 1);
  } finally {
    cleanupTemp(cwd);
  }
});

test("enabled metrics record modes, budgets, omissions and full reads through tools", async () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    enableMetrics(cwd);
    initService(cwd);
    const { pi, tools } = mockPi();
    defaultExport(pi);
    const { ctx } = makeCtx({ cwd });
    const readTool = tools.find((t) => t.name === "docgraph_read")!;
    const contextTool = tools.find((t) => t.name === "docgraph_context")!;

    const full = await runTool(
      readTool,
      { path: "docs/OVERVIEW.md", mode: "full", budget: 1, budgetMode: "soft" },
      ctx,
    );
    assert.match(toolText(full), /Overview/);
    const summary = await runTool(
      readTool,
      { path: "docs/OVERVIEW.md", mode: "summary", budget: 40, budgetMode: "hard" },
      ctx,
    );
    assert.ok((summary.details as { estimatedTokens: number }).estimatedTokens <= 40);
    await runTool(contextTool, { query: "authentication", budget: 120 }, ctx);

    const data = loadMetrics(cwd);
    assert.equal(data.totals.fullDocumentReads, 1);
    assert.equal(data.totals.readsByMode.full, 1);
    assert.equal(data.totals.readsByMode.summary, 1);
    assert.equal(data.totals.budgetOverflows, 1);
    assert.ok(data.totals.omittedItems > 0);
    assert.ok(data.totals.omittedChars > 0);
    const fullEvent = data.events.find((e) => e.action === "full");
    assert.equal(fullEvent?.budgetMode, "soft");
    assert.equal(fullEvent?.overBudget, true);
    const contextEvent = data.events.find((e) => e.tool === "docgraph_context");
    assert.ok(contextEvent?.latencyMs !== undefined);
    assert.equal(contextEvent?.budgetMode, "soft");
  } finally {
    cleanupTemp(cwd);
  }
});

test("metrics persist in bounded batches and flush explicitly", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    enableMetrics(cwd);
    initService(cwd);
    const metricsPath = join(cwd, ".docgraph/metrics.json");

    recordMetric(cwd, { kind: "tool", tool: "x", responseText: "a" });
    assert.equal(existsSync(metricsPath), false);
    assert.equal(loadMetrics(cwd).totals.toolCalls, 1);

    for (let i = 1; i < METRICS_FLUSH_EVENT_THRESHOLD; i++) {
      recordMetric(cwd, { kind: "tool", tool: "x", responseText: "a" });
    }
    assert.equal(existsSync(metricsPath), true);
    const persisted = JSON.parse(readFileSync(metricsPath, "utf-8")) as {
      totals: { toolCalls: number };
    };
    assert.equal(persisted.totals.toolCalls, METRICS_FLUSH_EVENT_THRESHOLD);

    recordMetric(cwd, { kind: "tool", tool: "x", responseText: "a" });
    const before = readFileSync(metricsPath, "utf-8");
    recordMetric(cwd, { kind: "tool", tool: "x", responseText: "a" });
    assert.equal(readFileSync(metricsPath, "utf-8"), before);
    assert.equal(loadMetrics(cwd).totals.toolCalls, METRICS_FLUSH_EVENT_THRESHOLD + 2);

    assert.equal(flushMetrics(cwd), true);
    const flushed = JSON.parse(readFileSync(metricsPath, "utf-8")) as {
      totals: { toolCalls: number };
    };
    assert.equal(flushed.totals.toolCalls, METRICS_FLUSH_EVENT_THRESHOLD + 2);
  } finally {
    cleanupTemp(cwd);
  }
});

test("metrics failures do not break tools or metric callers", async () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    enableMetrics(cwd);
    initService(cwd);
    // A directory at the metrics path makes generated metrics writes fail.
    mkdirSync(join(cwd, ".docgraph/metrics.json"), { recursive: true });

    for (let i = 0; i < METRICS_FLUSH_EVENT_THRESHOLD + 2; i++) {
      recordMetricSafe(cwd, { kind: "tool", tool: "x", responseText: "a" });
    }
    assert.equal(flushMetrics(cwd), false);

    const { pi, tools } = mockPi();
    defaultExport(pi);
    const { ctx } = makeCtx({ cwd });
    const result = await runTool(
      tools.find((t) => t.name === "docgraph_context")!,
      { query: "authentication" },
      ctx,
    );
    assert.match(toolText(result), /AUTHENTICATION/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("metrics never store response contents or credentials", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    enableMetrics(cwd);
    initService(cwd);
    const secret = "sk-live-supersecret-token-value";
    recordMetric(cwd, {
      kind: "tool",
      tool: "docgraph_context",
      action: "context",
      key: "query-hash",
      responseText: `const PASSWORD = "${secret}";\nfunction hiddenImplementation() {}`,
    });
    const serialized = JSON.stringify(loadMetrics(cwd));
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes("hiddenImplementation"), false);
    assert.equal(readRepoFile(cwd, ".docgraph/metrics.json"), null);
    flushMetrics(cwd);
    const persisted = readRepoFile(cwd, ".docgraph/metrics.json")!;
    assert.equal(persisted.includes(secret), false);
    assert.equal(persisted.includes("hiddenImplementation"), false);
  } finally {
    cleanupTemp(cwd);
  }
});

test("benchmark measures retrieval overhead with explicit estimates", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    initService(cwd);
    const result = benchmarkRepository(cwd, { queries: ["authentication"] });
    assert.match(result.estimator, /estimate/i);
    assert.match(result.note, /not an end-to-end/i);
    assert.equal(result.documents, 3);
    assert.ok(result.toolOverhead.estimatedTokens > 0);
    assert.equal(result.toolOverhead.tools.length, TOOL_SPECS.length);
    assert.ok(result.contextInjection.estimatedTokens > 0);
    assert.ok(result.retrieval.rawDocsEstimatedTokens > 0);
    assert.ok(result.retrieval.summaryDocsEstimatedTokens < result.retrieval.rawDocsEstimatedTokens);
    assert.equal(result.retrieval.contextQueries.length, 1);
    assert.ok(result.retrieval.contextQueries[0]!.estimatedTokens > 0);
    assert.ok(result.comparison.withDocgraphOverheadEstimatedTokens > 0);
    assert.equal(result.comparison.withoutDocgraphFullDocsEstimatedTokens, result.retrieval.rawDocsEstimatedTokens);
    assert.ok(result.metrics.toolCalls >= 0);
  } finally {
    cleanupTemp(cwd);
  }
});

test("benchmark requires initialization", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    assert.throws(() => benchmarkRepository(cwd), /docgraph_init/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("context and read outputs are token-bounded on retrieval", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    initService(cwd);
    const context = buildContext(cwd, { query: "authentication", budget: 250 });
    assert.ok(context.estimatedTokens < 350);
    const summary = readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "summary", budget: 100 });
    assert.ok(summary.estimatedTokens < 180);
  } finally {
    cleanupTemp(cwd);
  }
});
