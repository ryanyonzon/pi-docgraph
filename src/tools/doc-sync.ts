import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import { formatStatusReport, formatSyncReport } from "../health.js";
import { recordMetricSafe } from "../metrics.js";
import {
  isInitialized,
  reviewService,
  statusService,
  syncService,
} from "../sync.js";
import { SCHEMA_VERSION } from "../types.js";
import { contentText } from "../utils.js";
import { SYNC_TOOL } from "./definitions.js";

interface SyncParams {
  action?: "sync" | "review" | "status";
  path?: string;
  documents?: string[];
  dryRun?: boolean;
  json?: boolean;
}

export function registerDocgraphSync(pi: ExtensionAPI): void {
  pi.registerTool({
    ...SYNC_TOOL,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const started = Date.now();
      const p = params as SyncParams;
      const action = p.action ?? "sync";

      if (action !== "status" && !isInitialized(ctx.cwd)) {
        const text = "Not initialized. Run docgraph_init first.";
        return {
          content: [{ type: "text", text }],
          details: {
            action,
            error: "not_initialized",
            state: { initialized: false, schemaVersion: SCHEMA_VERSION },
          },
        };
      }

      try {
        if (action === "status") {
          const snapshot = statusService(ctx.cwd);
          const text = p.json
            ? JSON.stringify(snapshot.report)
            : formatStatusReport(snapshot.report);
          recordMetricSafe(ctx.cwd, {
            kind: "tool",
            tool: SYNC_TOOL.name,
            action: "status",
            responseText: text,
            latencyMs: Date.now() - started,
            cacheHit: true,
          });
          return {
            content: [{ type: "text", text }],
            details: {
              action: "status",
              report: p.json ? undefined : snapshot.report,
              state: { initialized: isInitialized(ctx.cwd), schemaVersion: SCHEMA_VERSION },
            },
          };
        }

        if (action === "review") {
          if (p.dryRun) {
            const text =
              "Review cannot be combined with dryRun; no metadata was written. Omit dryRun to record a review.";
            return {
              content: [{ type: "text", text }],
              details: {
                action: "review",
                error: "dry_run_review_unsupported",
                state: { initialized: isInitialized(ctx.cwd), schemaVersion: SCHEMA_VERSION },
              },
            };
          }
          const docs = p.documents ?? (p.path && p.path !== "all" ? [p.path] : []);
          const result = reviewService(ctx.cwd, docs);
          const lines: string[] = [];
          for (const r of result.reviewed) {
            lines.push(`Reviewed ${r.path} [${r.state}]`);
            if (r.state === "invalid" && r.issueCount > 0) {
              lines.push(`  ${r.issueCount} structural issue(s) remain; document is invalid.`);
            }
          }
          for (const m of result.missing) lines.push(`Not tracked: ${m}`);
          if (lines.length === 0) lines.push("No documents reviewed.");
          const text = p.json
            ? JSON.stringify({
                action: "review",
                reviewed: result.reviewed,
                missing: result.missing,
                report: result.report,
              })
            : lines.join("\n");
          recordMetricSafe(ctx.cwd, {
            kind: "tool",
            tool: SYNC_TOOL.name,
            action: "review",
            responseText: text,
            latencyMs: Date.now() - started,
            cacheHit: true,
          });
          return {
            content: [{ type: "text", text }],
            details: {
              action: "review",
              reviewed: result.reviewed,
              missing: result.missing,
              state: { initialized: true, schemaVersion: SCHEMA_VERSION },
            },
          };
        }

        const snapshot = syncService(ctx.cwd, {
          dryRun: p.dryRun,
          path: p.path,
        });
        const reportText = p.json
          ? JSON.stringify(snapshot.report)
          : formatSyncReport(snapshot.report, "sync") +
            (p.dryRun ? "\n\n(dry run — no metadata written)" : "");
        recordMetricSafe(ctx.cwd, {
          kind: "tool",
          tool: SYNC_TOOL.name,
          action: "sync",
          responseText: reportText,
          latencyMs: Date.now() - started,
          cacheHits: snapshot.index.stats.reusedFiles,
          cacheMisses: snapshot.index.stats.parsedFiles,
        });
        return {
          content: [{ type: "text", text: reportText }],
          details: {
            action: "sync",
            dryRun: !!p.dryRun,
            report: p.json ? undefined : snapshot.report,
            state: { initialized: true, schemaVersion: SCHEMA_VERSION },
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : "Sync failed";
        return {
          content: [{ type: "text", text: `Sync failed: ${message}` }],
          details: {
            action,
            error: "sync_failed",
            state: { initialized: isInitialized(ctx.cwd), schemaVersion: SCHEMA_VERSION },
          },
        };
      }
    },

    renderCall(args, theme) {
      return new Text(
        theme.fg("toolTitle", theme.bold("docgraph_sync ")) +
          theme.fg("muted", args.action ?? args.path ?? "sync"),
        0,
        0,
      );
    },

    renderResult(result, _opts, theme) {
      return new Text(theme.fg("muted", contentText(result.content?.[0]).split("\n")[0] ?? ""), 0, 0);
    },
  });
}
