import { existsSync, readFileSync } from "node:fs";

import { METRICS_PATH } from "./config.js";
import { resolveRepoPath, writeGenerated } from "./security.js";
import { estimateTokens, TOKEN_ESTIMATOR } from "./tokens.js";
import { METRICS_VERSION } from "./types.js";

export interface MetricEvent {
  at: string;
  kind: "tool" | "context_injection";
  tool: string;
  action?: string;
  key?: string;
  chars: number;
  estimatedTokens: number;
  latencyMs?: number;
  budget?: number;
  cacheHit?: boolean;
  cacheHits?: number;
  cacheMisses?: number;
  repeated?: boolean;
  recovery?: boolean;
}

export interface MetricsData {
  version: number;
  updatedAt: string;
  estimator: string;
  totals: {
    toolCalls: number;
    estimatedResponseTokens: number;
    contextInjections: number;
    estimatedContextInjectionTokens: number;
    cacheHits: number;
    cacheMisses: number;
    repeatedReads: number;
    recoveryReads: number;
    totalLatencyMs: number;
  };
  events: MetricEvent[];
}

const EMPTY_TOTALS = {
  toolCalls: 0,
  estimatedResponseTokens: 0,
  contextInjections: 0,
  estimatedContextInjectionTokens: 0,
  cacheHits: 0,
  cacheMisses: 0,
  repeatedReads: 0,
  recoveryReads: 0,
  totalLatencyMs: 0,
};

export function loadMetrics(root: string): MetricsData {
  try {
    const full = resolveRepoPath(root, METRICS_PATH);
    if (!existsSync(full)) throw new Error("missing");
    const parsed = JSON.parse(readFileSync(full, "utf-8")) as MetricsData;
    if (parsed.version !== METRICS_VERSION || !parsed.totals) throw new Error("bad version");
    return {
      version: METRICS_VERSION,
      updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      estimator: TOKEN_ESTIMATOR,
      totals: { ...EMPTY_TOTALS, ...parsed.totals },
      events: Array.isArray(parsed.events) ? parsed.events.slice(-100) : [],
    };
  } catch {
    return {
      version: METRICS_VERSION,
      updatedAt: new Date().toISOString(),
      estimator: TOKEN_ESTIMATOR,
      totals: { ...EMPTY_TOTALS },
      events: [],
    };
  }
}

export interface RecordMetricInput {
  kind: "tool" | "context_injection";
  tool: string;
  action?: string;
  key?: string;
  responseText?: string;
  latencyMs?: number;
  budget?: number;
  cacheHit?: boolean;
  cacheHits?: number;
  cacheMisses?: number;
}

export function recordMetric(root: string, input: RecordMetricInput): MetricsData {
  const data = loadMetrics(root);
  const text = input.responseText ?? "";
  const tokens = estimateTokens(text);
  const recent = data.events.slice(-30);

  let repeated = false;
  let recovery = false;
  if (input.kind === "tool" && input.key) {
    if (input.tool === "docgraph_read") {
      const pathKey = input.key.split("#")[0] ?? input.key;
      const mode = input.key.split("#")[1] ?? "";
      const priorSamePath = recent.filter(
        (e) => e.kind === "tool" && e.tool === "docgraph_read" && (e.key ?? "").split("#")[0] === pathKey,
      );
      repeated = priorSamePath.some((e) => e.key === input.key);
      recovery =
        priorSamePath.length > 0 &&
        (mode === "full" || mode === "section") &&
        priorSamePath.some((e) => {
          const priorMode = (e.key ?? "").split("#")[1] ?? "";
          return priorMode !== mode && priorMode !== "";
        });
    } else {
      repeated = recent.some(
        (e) => e.kind === "tool" && e.tool === input.tool && e.key === input.key,
      );
    }
  }

  const event: MetricEvent = {
    at: new Date().toISOString(),
    kind: input.kind,
    tool: input.tool,
    chars: text.length,
    estimatedTokens: tokens,
    ...(input.action ? { action: input.action } : {}),
    ...(input.key ? { key: input.key } : {}),
    ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
    ...(input.budget !== undefined ? { budget: input.budget } : {}),
    ...(input.cacheHit !== undefined ? { cacheHit: input.cacheHit } : {}),
    ...(input.cacheHits ? { cacheHits: input.cacheHits } : {}),
    ...(input.cacheMisses ? { cacheMisses: input.cacheMisses } : {}),
    ...(repeated ? { repeated: true } : {}),
    ...(recovery ? { recovery: true } : {}),
  };

  if (input.kind === "tool") {
    data.totals.toolCalls += 1;
    data.totals.estimatedResponseTokens += tokens;
    if (input.latencyMs) data.totals.totalLatencyMs += input.latencyMs;
    if (input.cacheHits) data.totals.cacheHits += input.cacheHits;
    if (input.cacheMisses) data.totals.cacheMisses += input.cacheMisses;
    if (repeated) data.totals.repeatedReads += 1;
    if (recovery) data.totals.recoveryReads += 1;
  } else {
    data.totals.contextInjections += 1;
    data.totals.estimatedContextInjectionTokens += tokens;
  }

  data.events.push(event);
  if (data.events.length > 100) data.events = data.events.slice(-100);
  data.updatedAt = event.at;
  writeGenerated(root, METRICS_PATH, JSON.stringify(data));
  return data;
}

export function recordMetricSafe(root: string, input: RecordMetricInput): void {
  try {
    recordMetric(root, input);
  } catch {
    /* metrics must never break tool execution */
  }
}

export function summarizeMetrics(root: string) {
  const data = loadMetrics(root);
  const calls = data.totals.toolCalls;
  return {
    estimator: data.estimator,
    ...data.totals,
    averageResponseTokens:
      calls > 0 ? Math.round((data.totals.estimatedResponseTokens / calls) * 10) / 10 : 0,
    averageLatencyMs:
      calls > 0 ? Math.round((data.totals.totalLatencyMs / calls) * 10) / 10 : 0,
    eventCount: data.events.length,
  };
}
