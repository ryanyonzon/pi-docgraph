# AGENTS.md

> **Purpose:** AI coding agent entry point, conventions, and Docgraph usage router.
>
> **Audience:** AI
>
> **Source of Truth:** Codebase (implementation is authoritative)
>
> **Last Updated:** 2026-12-29
>
> **Depends On:** None
>
> **Referenced By:** [README.md](README.md), [docs/OVERVIEW.md](docs/OVERVIEW.md)
>
> **Sources:** src/, package.json

## Project Context

`@ryanyonzon/pi-docgraph` is a Pi coding agent extension for AI-native codebase intelligence and documentation. Entry point: `src/index.ts`, registering 4 tools (`docgraph_init`, `docgraph_context`, `docgraph_read`, `docgraph_sync`), 4 slash commands (`/docgraph:init`, `/docgraph:index`, `/docgraph:sync`, `/docgraph:status`), and 2 event handlers (`session_start`, `before_agent_start`). CLI: `src/cli.ts` (bin `pi-docgraph` from `dist/cli.js`). Architecture: [docs/OVERVIEW.md](docs/OVERVIEW.md).

## Commands

- Build (emit to `dist/`): `npm run build` — `tsc`
- Type-check: `npm run check` (also `tsc --noEmit`)
- Tests: `npm test` — `tsx --test "test/**/*.test.ts"`
- Type-check tests: `npm run test:types` — `tsc -p tsconfig.test.json`
- Watch: `npm run dev`
- Retrieval overhead estimate: `npm run benchmark`

## Docgraph Usage

- Use `docgraph_context` for relevant project context before reading many files.
- Use `docgraph_read` progressively (`summary`, `headings`, `section`, `relevant`, `full`). `full` is exact original content.
- Use `docgraph_sync` after implementation changes to detect stale docs and structural issues.
- Record semantic review only after comparing docs with code: `docgraph_sync` with `action: "review"` and `documents`.
- Never treat `Last Updated` or a successful sync as proof of semantic accuracy.
- Source fingerprints in `.docgraph/manifest.json` and `.docgraph/index.json` are authoritative for change detection.

## Conventions

- **ESM + strict TypeScript** (NodeNext): production imports use `.js` extensions; tests import `.ts` extensions.
- One responsibility per file: tools in `src/tools/`, commands in `src/commands/`, events in `src/events/`, shared logic in focused root modules (`security.ts`, `scan.ts`, `indexer.ts`, `documents.ts`, `markdown.ts`, `sync.ts`, `health.ts`, `context.ts`, `read.ts`, `config.ts`, `metrics.ts`, `scaffold.ts`, `init.ts`, `cli.ts`). Registration functions are named `registerDocgraph*`.
- Language adapters live under `src/languages/`; TypeScript/JavaScript get AST analysis, unsupported languages file-level only.
- Tests use `node:test` + `node:assert/strict` with helpers from `test/helpers.ts`.
- **TDD is mandatory**: write the failing test first, implement, refactor.
- Conventional commits (`fix:`, `feat:`, `test:`, `docs:`, ...).
- Codebase is authoritative; update docs when they disagree.

## Constraints

- Core direction: discovery, documentation integrity, context retrieval, token optimization.
- Do not add ticket/Kanban management, roadmaps, backlogs, semantic search/embeddings, or mandatory LLM calls.
- Keep automatic context injection minimal; keep tool descriptions and responses concise.
- Keep structural validation separate from semantic verification; never auto-verify docs.
- Repository writes are restricted to `.docgraph/*` and new approved docs; never overwrite user docs or modify source during indexing.
- Path and symlink containment checks are mandatory; never index or log secret values.
- Managed docs keep a metadata block at the top (Purpose/Audience/Source of Truth/Last Updated/Depends On/Referenced By, optional Sources). Update `Referenced By` and `Sources` when links/implementation relationships change.
