import { loadConfig, METRICS_PATH } from "./config.js";
import { MAX_METRICS_BYTES } from "./limits.js";
import { safeReadFileBounded, writeGenerated } from "./security.js";
import { estimateTokens, TOKEN_ESTIMATOR } from "./tokens.js";
import { METRICS_VERSION } from "./types.js";

export const METRICS_FLUSH_EVENT_THRESHOLD = 20;
export const METRICS_FLUSH_INTERVAL_MS = 1000;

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
  budgetMode?: "soft" | "hard";
  overBudget?: boolean;
  omitted?: number;
  omittedChars?: number;
  cacheHit?: boolean;
  cacheHits?: number;
  cacheMisses?: number;
  repeated?: boolean;
  recovery?: boolean;
}

export interface MetricsTotals {
  toolCalls: number;
  estimatedResponseTokens: number;
  contextInjections: number;
  estimatedContextInjectionTokens: number;
  cacheHits: number;
  cacheMisses: number;
  repeatedReads: number;
  recoveryReads: number;
  totalLatencyMs: number;
  fullDocumentReads: number;
  budgetOverflows: number;
  omittedItems: number;
  omittedChars: number;
  readsByMode: Record<string, number>;
}

export interface MetricsData {
  version: number;
  updatedAt: string;
  estimator: string;
  totals: MetricsTotals;
  events: MetricEvent[];
}

function emptyTotals(): MetricsTotals {
  return {
    toolCalls: 0,
    estimatedResponseTokens: 0,
    contextInjections: 0,
    estimatedContextInjectionTokens: 0,
    cacheHits: 0,
    cacheMisses: 0,
    repeatedReads: 0,
    recoveryReads: 0,
    totalLatencyMs: 0,
    fullDocumentReads: 0,
    budgetOverflows: 0,
    omittedItems: 0,
    omittedChars: 0,
    readsByMode: {},
  };
}

function emptyMetrics(): MetricsData {
  return {
    version: METRICS_VERSION,
    updatedAt: new Date().toISOString(),
    estimator: TOKEN_ESTIMATOR,
    totals: emptyTotals(),
    events: [],
  };
}

function cloneMetrics(data: MetricsData): MetricsData {
  return {
    version: data.version,
    updatedAt: data.updatedAt,
    estimator: data.estimator,
    totals: {
      ...data.totals,
      readsByMode: { ...data.totals.readsByMode },
    },
    events: data.events.map((event) => ({ ...event })),
  };
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

function normalizeTotals(raw: Partial<MetricsTotals> | undefined): MetricsTotals {
  const totals = emptyTotals();
  if (!raw || typeof raw !== "object") return totals;
  totals.toolCalls = count(raw.toolCalls);
  totals.estimatedResponseTokens = count(raw.estimatedResponseTokens);
  totals.contextInjections = count(raw.contextInjections);
  totals.estimatedContextInjectionTokens = count(raw.estimatedContextInjectionTokens);
  totals.cacheHits = count(raw.cacheHits);
  totals.cacheMisses = count(raw.cacheMisses);
  totals.repeatedReads = count(raw.repeatedReads);
  totals.recoveryReads = count(raw.recoveryReads);
  totals.totalLatencyMs = count(raw.totalLatencyMs);
  totals.fullDocumentReads = count(raw.fullDocumentReads);
  totals.budgetOverflows = count(raw.budgetOverflows);
  totals.omittedItems = count(raw.omittedItems);
  totals.omittedChars = count(raw.omittedChars);
  if (raw.readsByMode && typeof raw.readsByMode === "object" && !Array.isArray(raw.readsByMode)) {
    for (const [mode, value] of Object.entries(raw.readsByMode)) {
      const n = count(value);
      if (n > 0) totals.readsByMode[mode] = n;
    }
  }
  return totals;
}

function loadPersistedMetrics(root: string): MetricsData {
  try {
    const read = safeReadFileBounded(root, METRICS_PATH, MAX_METRICS_BYTES);
    if (!read.ok) throw new Error("missing");
    const parsed = JSON.parse(read.content) as Partial<MetricsData>;
    if (parsed.version !== METRICS_VERSION || !parsed.totals) throw new Error("bad version");
    return {
      version: METRICS_VERSION,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      estimator: TOKEN_ESTIMATOR,
      totals: normalizeTotals(parsed.totals),
      events: Array.isArray(parsed.events) ? parsed.events.slice(-100) : [],
    };
  } catch {
    return emptyMetrics();
  }
}

interface PendingMetrics {
  data: MetricsData;
  /** Events recorded since the last successful metrics file write. */
  buffered: number;
  firstBufferedAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

const pendingByRoot = new Map<string, PendingMetrics>();

function clearTimer(state: PendingMetrics): void {
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = undefined;
  }
}

function clearPending(root: string): void {
  const state = pendingByRoot.get(root);
  if (!state) return;
  clearTimer(state);
  pendingByRoot.delete(root);
}

export function loadMetrics(root: string): MetricsData {
  const pending = pendingByRoot.get(root);
  if (pending) return cloneMetrics(pending.data);
  return loadPersistedMetrics(root);
}

export interface RecordMetricOptions {
  /** Explicitly override config lookup for callers that already loaded config. */
  enabled?: boolean;
}

function metricsEnabled(root: string, options?: RecordMetricOptions): boolean {
  if (options?.enabled !== undefined) return options.enabled === true;
  try {
    return loadConfig(root).metrics.enabled === true;
  } catch {
    return false;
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
  budgetMode?: "soft" | "hard";
  overBudget?: boolean;
  omitted?: number;
  omittedChars?: number;
  cacheHit?: boolean;
  cacheHits?: number;
  cacheMisses?: number;
}

function writePending(root: string, state: PendingMetrics): boolean {
  try {
    const ok = writeGenerated(root, METRICS_PATH, JSON.stringify(state.data));
    if (ok) {
      state.buffered = 0;
      state.firstBufferedAt = 0;
      clearTimer(state);
    }
    return ok;
  } catch {
    return false;
  }
}

function scheduleFlush(root: string, state: PendingMetrics): void {
  if (state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = undefined;
    try {
      const current = pendingByRoot.get(root);
      if (!current || current.buffered === 0) return;
      if (!metricsEnabled(root)) {
        clearPending(root);
        return;
      }
      writePending(root, current);
    } catch {
      /* metrics must never break host execution */
    }
  }, METRICS_FLUSH_INTERVAL_MS);
  state.timer.unref?.();
}

function maybeFlush(root: string, state: PendingMetrics): void {
  const now = Date.now();
  const dueByCount = state.buffered >= METRICS_FLUSH_EVENT_THRESHOLD;
  const dueByTime =
    state.firstBufferedAt > 0 && now - state.firstBufferedAt >= METRICS_FLUSH_INTERVAL_MS;
  if (dueByCount || dueByTime) {
    writePending(root, state);
  }
  if (state.buffered > 0) scheduleFlush(root, state);
}

/** Flush buffered metrics to disk. Returns false when nothing could be persisted. */
export function flushMetrics(root: string): boolean {
  const state = pendingByRoot.get(root);
  if (!state) return true;
  if (state.buffered === 0) return true;
  if (!metricsEnabled(root)) {
    clearPending(root);
    return false;
  }
  return writePending(root, state);
}

export function recordMetric(
  root: string,
  input: RecordMetricInput,
  options?: RecordMetricOptions,
): MetricsData {
  if (!metricsEnabled(root, options)) {
    // Disabled metrics must not create files, read metrics state, or keep timers.
    clearPending(root);
    return emptyMetrics();
  }

  let state = pendingByRoot.get(root);
  if (!state) {
    state = {
      data: loadPersistedMetrics(root),
      buffered: 0,
      firstBufferedAt: 0,
    };
    pendingByRoot.set(root, state);
  }
  const data = state.data;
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
    ...(input.budgetMode ? { budgetMode: input.budgetMode } : {}),
    ...(input.overBudget !== undefined ? { overBudget: input.overBudget } : {}),
    ...(input.omitted !== undefined ? { omitted: input.omitted } : {}),
    ...(input.omittedChars !== undefined ? { omittedChars: input.omittedChars } : {}),
    ...(input.cacheHit !== undefined ? { cacheHit: input.cacheHit } : {}),
    ...(input.cacheHits ? { cacheHits: input.cacheHits } : {}),
    ...(input.cacheMisses ? { cacheMisses: input.cacheMisses } : {}),
    ...(repeated ? { repeated: true } : {}),
    ...(recovery ? { recovery: true } : {}),
  };

  if (input.kind === "tool") {
    data.totals.toolCalls += 1;
    data.totals.estimatedResponseTokens += tokens;
    if (input.latencyMs !== undefined) data.totals.totalLatencyMs += input.latencyMs;
    if (input.cacheHits) data.totals.cacheHits += input.cacheHits;
    if (input.cacheMisses) data.totals.cacheMisses += input.cacheMisses;
    if (repeated) data.totals.repeatedReads += 1;
    if (recovery) data.totals.recoveryReads += 1;
    if (input.overBudget === true) data.totals.budgetOverflows += 1;
    if (input.omitted !== undefined) data.totals.omittedItems += count(input.omitted);
    if (input.omittedChars !== undefined) data.totals.omittedChars += count(input.omittedChars);
    if (input.tool === "docgraph_read") {
      const mode = input.action ?? (input.key ? input.key.split("#")[1] : undefined) ?? "unknown";
      data.totals.readsByMode[mode] = (data.totals.readsByMode[mode] ?? 0) + 1;
      if (mode === "full") data.totals.fullDocumentReads += 1;
    }
  } else {
    data.totals.contextInjections += 1;
    data.totals.estimatedContextInjectionTokens += tokens;
  }

  data.events.push(event);
  if (data.events.length > 100) data.events = data.events.slice(-100);
  data.updatedAt = event.at;

  state.buffered += 1;
  if (state.firstBufferedAt === 0) state.firstBufferedAt = Date.now();
  maybeFlush(root, state);
  return cloneMetrics(data);
}

export function recordMetricSafe(
  root: string,
  input: RecordMetricInput,
  options?: RecordMetricOptions,
): void {
  try {
    recordMetric(root, input, options);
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
    readsByMode: { ...data.totals.readsByMode },
    averageResponseTokens:
      calls > 0 ? Math.round((data.totals.estimatedResponseTokens / calls) * 10) / 10 : 0,
    averageLatencyMs:
      calls > 0 ? Math.round((data.totals.totalLatencyMs / calls) * 10) / 10 : 0,
    eventCount: data.events.length,
  };
}
