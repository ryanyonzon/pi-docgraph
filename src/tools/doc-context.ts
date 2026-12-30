import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import { buildContext } from "../context.js";
import { recordMetricSafe } from "../metrics.js";
import { isInitialized } from "../sync.js";
import { SCHEMA_VERSION } from "../types.js";
import { contentText, hashKey } from "../utils.js";
import { CONTEXT_TOOL } from "./definitions.js";

export function registerDocgraphContext(pi: ExtensionAPI): void {
  pi.registerTool({
    ...CONTEXT_TOOL,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const started = Date.now();
      const p = params as { query: string; budget?: number };

      if (!isInitialized(ctx.cwd)) {
        const text = "Not initialized. Run docgraph_init first.";
        return {
          content: [{ type: "text", text }],
          details: {
            action: "context",
            error: "not_initialized",
            state: { initialized: false, schemaVersion: SCHEMA_VERSION },
          },
        };
      }

      try {
        const result = buildContext(ctx.cwd, { query: p.query, budget: p.budget });
        recordMetricSafe(ctx.cwd, {
          kind: "tool",
          tool: CONTEXT_TOOL.name,
          action: "context",
          key: hashKey(p.query.trim().toLowerCase()),
          responseText: result.text,
          latencyMs: Date.now() - started,
          budget: result.budget,
          cacheHit: true,
        });
        return {
          content: [{ type: "text", text: result.text }],
          details: {
            action: "context",
            query: result.query,
            budget: result.budget,
            estimatedTokens: result.estimatedTokens,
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
        return {
          content: [{ type: "text", text }],
          details: {
            action: "context",
            error: "context_failed",
            state: { initialized: isInitialized(ctx.cwd), schemaVersion: SCHEMA_VERSION },
          },
        };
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

