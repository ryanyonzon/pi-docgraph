export const INITIALIZED_INJECTION = [
  "Docgraph enabled.",
  "",
  "Code is the source of truth.",
  "Use docgraph_context for relevant project context.",
  "Use docgraph_read for exact documentation.",
  "Use docgraph_sync after implementation changes.",
  "Never trust documentation over source code.",
].join("\n");

export const UNINITIALIZED_INJECTION = [
  "Docgraph not initialized.",
  "Run docgraph_init to index this project.",
].join("\n");
