import { Type } from "typebox";

export const INIT_TOOL = {
  name: "docgraph_init",
  label: "Docgraph Init",
  description:
    "Initialize or refresh Docgraph: index codebase, discover docs, write fingerprints and minimal scaffolding. Idempotent; never overwrites docs.",
  parameters: Type.Object({
    projectName: Type.Optional(Type.String({ description: "Project name for new README" })),
    force: Type.Optional(Type.Boolean({ description: "Ignore index cache" })),
  }),
};

export const CONTEXT_TOOL = {
  name: "docgraph_context",
  label: "Docgraph Context",
  description:
    "Retrieve deterministic task context within a token budget: structural paths, symbols, docs, tests, plus lexical source-content line ranges when structural evidence is insufficient. No embeddings or LLM calls.",
  parameters: Type.Object({
    query: Type.String({ description: "Task question, module, file, symbol, route, or keyword" }),
    budget: Type.Optional(
      Type.Number({ description: "Estimated token budget (ceil(chars/4) estimate, not a tokenizer)" }),
    ),
    budgetMode: Type.Optional(
      Type.Union([Type.Literal("soft"), Type.Literal("hard")], {
        description:
          "soft (target, preserve essential content) or hard (strict estimated max for whole response)",
      }),
    ),
  }),
};

export const READ_TOOL = {
  name: "docgraph_read",
  label: "Docgraph Read",
  description:
    "Read docs progressively: summary, headings, section, relevant, or full. Soft preserves exact full/section content; hard truncates to a strict estimated budget with recovery.",
  parameters: Type.Object({
    path: Type.String({ description: "Document path (e.g. docs/OVERVIEW.md)" }),
    mode: Type.Optional(
      Type.Union([
        Type.Literal("summary"),
        Type.Literal("headings"),
        Type.Literal("section"),
        Type.Literal("relevant"),
        Type.Literal("full"),
      ]),
    ),
    section: Type.Optional(Type.String({ description: "Heading text or slug for section mode" })),
    query: Type.Optional(Type.String({ description: "Query for relevant mode" })),
    budget: Type.Optional(
      Type.Number({ description: "Estimated token budget (ceil(chars/4) estimate, not a tokenizer)" }),
    ),
    budgetMode: Type.Optional(
      Type.Union([Type.Literal("soft"), Type.Literal("hard")], {
        description:
          "soft (target, preserve essential content) or hard (strict estimated max for whole response)",
      }),
    ),
  }),
};

export const SYNC_TOOL = {
  name: "docgraph_sync",
  label: "Docgraph Sync",
  description:
    "Refresh index, validate docs against source, report stale docs, or record explicit semantic review (action='review', documents=[...]). Never auto-verifies docs.",
  parameters: Type.Object({
    action: Type.Optional(
      Type.Union([Type.Literal("sync"), Type.Literal("review"), Type.Literal("status")]),
    ),
    path: Type.Optional(Type.String({ description: "Document path to scope, or 'all'" })),
    documents: Type.Optional(
      Type.Array(Type.String(), { description: "Reviewed document paths (review action)" }),
    ),
    dryRun: Type.Optional(
      Type.Boolean({ description: "Validate without writing metadata (not supported with review)" }),
    ),
    json: Type.Optional(Type.Boolean({ description: "Return machine-readable JSON" })),
  }),
};

export const TOOL_SPECS = [INIT_TOOL, CONTEXT_TOOL, READ_TOOL, SYNC_TOOL] as const;
