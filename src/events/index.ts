import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { loadConfig } from "../config.js";
import { recordMetricSafe } from "../metrics.js";
import { isInitialized } from "../sync.js";
import { INITIALIZED_INJECTION, UNINITIALIZED_INJECTION } from "./injection.js";

/**
 * Minimal lifecycle integration:
 * - session_start: compact status bar indicator
 * - before_agent_start: short context injection (never full docs/index)
 */
export function registerEvents(pi: ExtensionAPI): void {
  pi.on("session_start", async (_event, ctx) => {
    ctx.ui.setStatus(
      "docgraph",
      isInitialized(ctx.cwd) ? "Docgraph: ready" : "Docgraph: not initialized",
    );
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const initialized = isInitialized(ctx.cwd);
    const injection = initialized ? INITIALIZED_INJECTION : UNINITIALIZED_INJECTION;
    if (initialized) {
      const config = loadConfig(ctx.cwd);
      recordMetricSafe(
        ctx.cwd,
        {
          kind: "context_injection",
          tool: "before_agent_start",
          responseText: injection,
        },
        { enabled: config.metrics.enabled },
      );
    }
    return {
      systemPrompt: (event.systemPrompt ?? "") + "\n\n" + injection,
    };
  });
}
