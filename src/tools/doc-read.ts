import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import { recordMetricSafe } from "../metrics.js";
import { readDocument, type ReadOptions } from "../read.js";
import { isInitialized } from "../sync.js";
import { SCHEMA_VERSION } from "../types.js";
import { contentText } from "../utils.js";
import { READ_TOOL } from "./definitions.js";

export function registerDocgraphRead(pi: ExtensionAPI): void {
  pi.registerTool({
    ...READ_TOOL,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const started = Date.now();
      const p = params as ReadOptions;

      if (!isInitialized(ctx.cwd)) {
        const text = "Not initialized. Run docgraph_init first.";
        return {
          content: [{ type: "text", text }],
          details: {
            action: "read",
            error: "not_initialized",
            state: { initialized: false, schemaVersion: SCHEMA_VERSION },
          },
        };
      }

      const mode = p.mode ?? "summary";
      const result = readDocument(ctx.cwd, { ...p, mode });
      recordMetricSafe(ctx.cwd, {
        kind: "tool",
        tool: READ_TOOL.name,
        action: mode,
        key: `${result.path}#${mode}`,
        responseText: result.text,
        latencyMs: Date.now() - started,
        budget: p.budget,
        cacheHit: true,
      });
      return {
        content: [{ type: "text", text: result.text }],
        details: {
          action: "read",
          path: result.path,
          mode: result.mode,
          verificationState: result.state,
          estimatedTokens: result.estimatedTokens,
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
