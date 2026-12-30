import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import { loadConfig, resolveBudget, resolveBudgetMode } from "../config.js";
import { buildContext } from "../context.js";
import { recordMetricSafe } from "../metrics.js";
import { isInitialized } from "../sync.js";
import { createBudgetReport, enforceFinalBudget } from "../tokens.js";
import { SCHEMA_VERSION } from "../types.js";
import { contentText, hashKey } from "../utils.js";
import { CONTEXT_TOOL } from "./definitions.js";

export function registerDocgraphContext(pi: ExtensionAPI): void {
  pi.registerTool({
    ...CONTEXT_TOOL,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const started = Date.now();
      const p = params as { query: string; budget?: number; budgetMode?: string };
      const config = loadConfig(ctx.cwd);
      const budget = resolveBudget(config, p.budget);
      const budgetMode = resolveBudgetMode(config, p.budgetMode);
      const fallback = (text: string, error: string, initialized: boolean) => {
        const recovery = "Use a larger budget for the complete response.";
        const enforced = enforceFinalBudget(text, budget, budgetMode, recovery);
        const contentPreserved = !enforced.truncated;
        const recoverable = enforced.truncated;
        const budgetReport = createBudgetReport({
          requestedBudget: budget,
          estimatedTokens: enforced.estimatedTokens,
          budgetMode,
          truncated: enforced.truncated,
          omitted: 0,
          omittedChars: 0,
          contentPreserved,
          recoverable,
          ...(recoverable ? { recovery } : {}),
        });
        return {
          content: [{ type: "text" as const, text: enforced.text }],
          details: {
            action: "context",
            error,
            budget,
            requestedBudget: budget,
            budgetMode,
            estimatedTokens: enforced.estimatedTokens,
            overBudget: budgetReport.overBudget,
            contentPreserved: budgetReport.contentPreserved,
            recoverable: budgetReport.recoverable,
            omittedChars: 0,
            budgetReport,
            truncated: enforced.truncated,
            state: { initialized, schemaVersion: SCHEMA_VERSION },
          },
        };
      };

      if (!isInitialized(ctx.cwd)) {
        return fallback("Not initialized. Run docgraph_init first.", "not_initialized", false);
      }

      try {
        const result = buildContext(ctx.cwd, {
          query: p.query,
          budget: p.budget,
          budgetMode: p.budgetMode,
        });
        recordMetricSafe(
          ctx.cwd,
          {
            kind: "tool",
            tool: CONTEXT_TOOL.name,
            action: "context",
            key: hashKey(p.query.trim().toLowerCase()),
            responseText: result.text,
            latencyMs: Date.now() - started,
            budget: result.requestedBudget,
            budgetMode: result.budgetMode,
            overBudget: result.overBudget,
            omitted: result.omitted,
            omittedChars: result.omittedChars,
            cacheHit: true,
          },
          { enabled: config.metrics.enabled },
        );
        return {
          content: [{ type: "text", text: result.text }],
          details: {
            action: "context",
            query: result.query,
            budget: result.budget,
            requestedBudget: result.requestedBudget,
            budgetMode: result.budgetMode,
            estimatedTokens: result.estimatedTokens,
            overBudget: result.overBudget,
            contentPreserved: result.contentPreserved,
            recoverable: result.recoverable,
            omittedChars: result.omittedChars,
            budgetReport: result.budgetReport,
            truncated: result.truncated,
            omitted: result.omitted,
            matches: result.matches.map((m) => ({
              file: m.file,
              symbols: m.symbols.map((s) => s.name),
              docs: m.docs.map((d) => d.path),
              ...(m.source ? { source: m.source } : {}),
            })),
            search: {
              executed: result.search.executed,
              reason: result.search.reason,
              returnedFiles: result.search.returnedFiles,
              returnedSnippets: result.search.returnedSnippets,
              sourceReads: result.search.sourceReads,
            },
            state: { initialized: true, schemaVersion: SCHEMA_VERSION },
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : "Context retrieval failed";
        const text = message.includes("not initialized")
          ? "Not initialized. Run docgraph_init first."
          : `Context failed: ${message}`;
        return fallback(text, "context_failed", isInitialized(ctx.cwd));
      }
    },

    renderCall(args, theme) {
      return new Text(
        theme.fg("toolTitle", theme.bold("docgraph_context ")) +
          theme.fg("muted", args.query),
        0,
        0,
      );
    },

    renderResult(result, _opts, theme) {
      const text = contentText(result.content?.[0]);
      const first = text.split("\n")[0] ?? "";
      return new Text(theme.fg("muted", first), 0, 0);
    },
  });
}

