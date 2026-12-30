import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import { loadConfig, resolveBudget, resolveBudgetMode } from "../config.js";
import { recordMetricSafe } from "../metrics.js";
import { readDocument, type ReadOptions, type ReadResult } from "../read.js";
import { isInitialized } from "../sync.js";
import { createBudgetReport, enforceFinalBudget } from "../tokens.js";
import { SCHEMA_VERSION } from "../types.js";
import { contentText } from "../utils.js";
import { READ_TOOL } from "./definitions.js";

export function registerDocgraphRead(pi: ExtensionAPI): void {
  pi.registerTool({
    ...READ_TOOL,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const started = Date.now();
      const p = params as ReadOptions;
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
            action: "read",
            error,
            budget,
            requestedBudget: budget,
            budgetMode,
            estimatedTokens: enforced.estimatedTokens,
            overBudget: budgetReport.overBudget,
            contentPreserved: budgetReport.contentPreserved,
            recoverable: budgetReport.recoverable,
            omitted: 0,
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

      const mode = p.mode ?? "summary";
      let result: ReadResult;
      try {
        result = readDocument(ctx.cwd, { ...p, mode });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Document read failed";
        return fallback(`Read failed: ${message}`, "read_failed", isInitialized(ctx.cwd));
      }
      recordMetricSafe(
        ctx.cwd,
        {
          kind: "tool",
          tool: READ_TOOL.name,
          action: mode,
          key: `${result.path}#${mode}`,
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
          action: "read",
          path: result.path,
          mode: result.mode,
          verificationState: result.state,
          budget: result.budget,
          requestedBudget: result.requestedBudget,
          budgetMode: result.budgetMode,
          estimatedTokens: result.estimatedTokens,
          overBudget: result.overBudget,
          contentPreserved: result.contentPreserved,
          recoverable: result.recoverable,
          omitted: result.omitted,
          omittedChars: result.omittedChars,
          budgetReport: result.budgetReport,
          truncated: result.truncated,
          ...(result.error ? { error: result.error } : {}),
          state: { initialized: true, schemaVersion: SCHEMA_VERSION },
        },
      };
    },

    renderCall(args, theme) {
      const suffix = args.mode ? ` ${args.mode}` : "";
      return new Text(
        theme.fg("toolTitle", theme.bold("docgraph_read ")) +
          theme.fg("muted", `${args.path}${suffix}`),
        0,
        0,
      );
    },

    renderResult(result, _opts, theme) {
      return new Text(theme.fg("muted", contentText(result.content?.[0]).split("\n")[0] ?? ""), 0, 0);
    },
  });
}
