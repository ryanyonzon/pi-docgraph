import { test } from "node:test";
import assert from "node:assert/strict";

import { benchmarkRepository } from "../src/benchmark.ts";
import { initService } from "../src/init.ts";
import {
  loadMetrics,
  recordMetric,
  recordMetricSafe,
  summarizeMetrics,
} from "../src/metrics.ts";
import { buildContext } from "../src/context.ts";
import { readDocument } from "../src/read.ts";
import { estimateTokens, TOKEN_ESTIMATOR } from "../src/tokens.ts";
import { TOOL_SPECS } from "../src/tools/definitions.ts";
import { makeTempRepo, cleanupTemp, writeAuthFixture } from "./helpers.ts";

test("estimateTokens is conservative and labelled as an estimate", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
  assert.match(TOKEN_ESTIMATOR, /estimate/i);
});

test("metrics record tool responses, latency, cache counts and bounded events", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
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
