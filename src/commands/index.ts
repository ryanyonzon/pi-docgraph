import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { listTickets, isInitialized } from "../utils.js";

/**
 * /docgraph:tickets — Display the Kanban ticket board.
 */
export function registerDocgraphTicketsCommand(pi: ExtensionAPI): void {
  pi.registerCommand("docgraph:tickets", {
    description: "Display the docgraph ticket board",
    handler: async (_args, ctx) => {
      if (!isInitialized(ctx)) {
        ctx.ui.notify(
          "Docgraph not initialized. Run /docgraph:init or ask the agent to run docgraph_init.",
          "warning",
        );
        return;
      }

      const tickets = listTickets(ctx.cwd);

      if (tickets.length === 0) {
        ctx.ui.notify("No tickets yet. Ask the agent to create one!", "info");
        return;
      }

      // Board sections have a fixed order: DONE first, BACKLOG second, and
      // REVIEW last. REVIEW is only rendered while work awaits human review,
      // so outstanding reviews stay visible as a reminder and are never merged
      // into DONE or BACKLOG.
      const done = tickets.filter((t) => t.status === "done");
      const review = tickets.filter((t) => t.status === "review");
      // Everything else (backlog, ready, in-progress, blocked) is still pending,
      // so it belongs under BACKLOG. Keep the finer-grained status visible on
      // the line rather than losing it.
      const backlogOrder = ["backlog", "ready", "in-progress", "blocked"];
      const backlog = tickets
        .filter((t) => t.status !== "done" && t.status !== "review")
        .sort(
          (a, b) => backlogOrder.indexOf(a.status) - backlogOrder.indexOf(b.status),
        );

      const lines: string[] = [];
      lines.push(`--- Ticket Board (${tickets.length} total) ---`);

      // Empty sections are omitted entirely — no headers and no placeholders.
      const renderSection = (name: string, items: typeof tickets) => {
        if (items.length === 0) return;
        lines.push(`\n[${name}]`);
        for (const t of items) {
          const status = t.status === "backlog" ? "" : ` (${t.status})`;
          lines.push(`  T-${t.id} ${t.priority} ${t.title}${status}`);
        }
      };

      renderSection("DONE", done);
      renderSection("BACKLOG", backlog);
      renderSection("REVIEW", review);

      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}

/**
 * /docgraph:init — Trigger documentation initialization.
 */
export function registerDocgraphInitCommand(pi: ExtensionAPI): void {
  pi.registerCommand("docgraph:init", {
    description: "Initialize docgraph documentation scaffolding",
    handler: async (_args, ctx) => {
      if (isInitialized(ctx)) {
        ctx.ui.notify(
          "Docgraph already initialized. Use /docgraph:sync to refresh, or ask the agent to re-init with force.",
          "info",
        );
        return;
      }

      ctx.ui.notify(
        "Docgraph not initialized. Ask the agent to run the docgraph_init tool.",
        "warning",
      );
    },
  });
}

/**
 * /docgraph:sync — Trigger documentation sync with codebase.
 */
export function registerDocgraphSyncCommand(pi: ExtensionAPI): void {
  pi.registerCommand("docgraph:sync", {
    description: "Sync documentation with codebase",
    handler: async (_args, ctx) => {
      if (!isInitialized(ctx)) {
        ctx.ui.notify(
          "Docgraph not initialized. Run /docgraph:init or ask the agent.",
          "warning",
        );
        return;
      }

      ctx.ui.notify(
        "Ask the agent to run docgraph_sync to validate and update documentation.",
        "info",
      );
    },
  });
}

/**
 * /docgraph:graph — Display the documentation graph structure.
 */
export function registerDocgraphGraphCommand(pi: ExtensionAPI): void {
  pi.registerCommand("docgraph:graph", {
    description: "Display the documentation graph",
    handler: async (_args, ctx) => {
      if (!isInitialized(ctx)) {
        ctx.ui.notify(
          "Docgraph not initialized. Run /docgraph:init or ask the agent.",
          "warning",
        );
        return;
      }

      const lines = [
        "Documentation Graph:",
        "",
        "  README.md ─── Human entry point",
        "    └── AGENTS.md ─── AI entry point",
        "          ├── docs/SPEC.md ─── What & Why",
        "          ├── docs/ARCHITECTURE.md ─── How",
        "          ├── docs/API.md ─── Contracts",
        "          ├── docs/DESIGN.md ─── Design system",
        "          ├── docs/ROADMAP.md ─── Vision",
        "          ├── docs/BACKLOG.md ─── Work queue",
        "          └── docs/tickets/ ─── Individual tickets",
      ];

      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}

/**
 * Register all docgraph commands.
 */
export function registerAllCommands(pi: ExtensionAPI): void {
  registerDocgraphTicketsCommand(pi);
  registerDocgraphInitCommand(pi);
  registerDocgraphSyncCommand(pi);
  registerDocgraphGraphCommand(pi);
}