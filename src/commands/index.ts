import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { formatStatusReport, formatSyncReport } from "../health.js";
import { initService, summarizeInit } from "../init.js";
import { indexService, statusService, syncService } from "../sync.js";

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** /docgraph:init — initialize or refresh the workspace. */
export function registerDocgraphInitCommand(pi: ExtensionAPI): void {
  pi.registerCommand("docgraph:init", {
    description: "Initialize or refresh Docgraph",
    handler: async (_args, ctx) => {
      try {
        const result = initService(ctx.cwd);
        ctx.ui.notify(summarizeInit(result), "info");
      } catch (err) {
        ctx.ui.notify(`Init failed: ${messageOf(err)}`, "error");
      }
    },
  });
}

/** /docgraph:index — rebuild or refresh the codebase index. */
export function registerDocgraphIndexCommand(pi: ExtensionAPI): void {
  pi.registerCommand("docgraph:index", {
    description: "Rebuild the codebase index",
    handler: async (_args, ctx) => {
      try {
        const snapshot = indexService(ctx.cwd);
        ctx.ui.notify(formatSyncReport(snapshot.report, "index"), "info");
      } catch (err) {
        ctx.ui.notify(`Index failed: ${messageOf(err)}`, "error");
      }
    },
  });
}

/** /docgraph:sync — refresh index and report stale documentation. */
export function registerDocgraphSyncCommand(pi: ExtensionAPI): void {
  pi.registerCommand("docgraph:sync", {
    description: "Validate docs against source changes",
    handler: async (_args, ctx) => {
      try {
        const snapshot = syncService(ctx.cwd);
        ctx.ui.notify(formatSyncReport(snapshot.report, "sync"), "info");
      } catch (err) {
        ctx.ui.notify(`Sync failed: ${messageOf(err)}`, "error");
      }
    },
  });
}

/** /docgraph:status — show documentation health. */
export function registerDocgraphStatusCommand(pi: ExtensionAPI): void {
  pi.registerCommand("docgraph:status", {
    description: "Show documentation health",
    handler: async (_args, ctx) => {
      try {
        const snapshot = statusService(ctx.cwd);
        ctx.ui.notify(formatStatusReport(snapshot.report), "info");
      } catch (err) {
        ctx.ui.notify(`Status failed: ${messageOf(err)}`, "error");
      }
    },
  });
}

export function registerAllCommands(pi: ExtensionAPI): void {
  registerDocgraphInitCommand(pi);
  registerDocgraphIndexCommand(pi);
  registerDocgraphSyncCommand(pi);
  registerDocgraphStatusCommand(pi);
}
