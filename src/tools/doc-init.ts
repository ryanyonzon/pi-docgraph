import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import { initService, summarizeInit } from "../init.js";
import { recordMetricSafe } from "../metrics.js";
import { SCHEMA_VERSION } from "../types.js";
import { contentText } from "../utils.js";
import { INIT_TOOL } from "./definitions.js";

export function registerDocgraphInit(pi: ExtensionAPI): void {
  pi.registerTool({
    ...INIT_TOOL,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const started = Date.now();
      const p = params as { projectName?: string; force?: boolean };
      try {
        const result = initService(ctx.cwd, {
          projectName: p.projectName,
          force: p.force,
        });
        const text = summarizeInit(result);
        ctx.ui.setStatus("docgraph", "Docgraph: ready");
        recordMetricSafe(ctx.cwd, {
          kind: "tool",
          tool: INIT_TOOL.name,
          action: "init",
          responseText: text,
          latencyMs: Date.now() - started,
          cacheHits: result.index.stats.reusedFiles,
          cacheMisses: result.index.stats.parsedFiles,
        });
        return {
          content: [{ type: "text", text }],
          details: {
            action: "init",
            created: result.created,
            skipped: result.skipped,
            files: result.index.stats.files,
            documents: result.docsCount,
            state: { initialized: true, schemaVersion: SCHEMA_VERSION },
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : "Initialization failed";
        return {
          content: [{ type: "text", text: `Init failed: ${message}` }],
          details: {
            action: "init",
            error: "init_failed",
            state: { initialized: false, schemaVersion: SCHEMA_VERSION },
          },
        };
      }
    },

    renderCall(args, theme) {
      return new Text(
        theme.fg("toolTitle", theme.bold("docgraph_init ")) +
          theme.fg("muted", args.projectName ?? "index repository"),
        0,
        0,
      );
    },

    renderResult(result, _opts, theme) {
      return new Text(theme.fg("muted", contentText(result.content?.[0])), 0, 0);
    },
  });
}
