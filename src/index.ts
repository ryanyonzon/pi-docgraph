/**
 * pi-docgraph — AI-native codebase intelligence and documentation for Pi.
 *
 * Tools:
 * - docgraph_init     initialize/refresh index, docs, fingerprints
 * - docgraph_context  deterministic task-relevant context within a budget
 * - docgraph_read     progressive documentation retrieval
 * - docgraph_sync     source-aware validation and explicit review recording
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerAllCommands } from "./commands/index.js";
import { registerEvents } from "./events/index.js";
import {
  registerDocgraphContext,
  registerDocgraphInit,
  registerDocgraphRead,
  registerDocgraphSync,
} from "./tools/index.js";

export default function (pi: ExtensionAPI): void {
  registerDocgraphInit(pi);
  registerDocgraphContext(pi);
  registerDocgraphRead(pi);
  registerDocgraphSync(pi);

  registerAllCommands(pi);
  registerEvents(pi);
}
