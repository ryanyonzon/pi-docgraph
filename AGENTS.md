# AGENTS.md

> **Purpose:** AI coding agent entry point, conventions, and Docgraph usage router.
>
> **Audience:** AI
>
> **Source of Truth:** Codebase (implementation is authoritative)
>
> **Last Updated:** 2026-12-30
>
> **Depends On:** None
>
> **Referenced By:** [README.md](README.md), [docs/OVERVIEW.md](docs/OVERVIEW.md)
>
> **Sources:** src/, package.json

## Project Context

`@ryanyonzon/pi-docgraph` is a Pi coding agent extension for AI-native codebase intelligence and documentation. Entry point: `src/index.ts`, registering 4 tools (`docgraph_init`, `docgraph_context`, `docgraph_read`, `docgraph_sync`), 4 slash commands (`/docgraph:init`, `/docgraph:index`, `/docgraph:sync`, `/docgraph:status`), and 2 event handlers (`session_start`, `before_agent_start`). CLI: `src/cli.ts` (bin `pi-docgraph` from `dist/cli.js`). `docgraph_context` combines structural retrieval with deterministic lexical source-content fallback (line ranges via `.docgraph/search-index.json`); it is not semantic search. Search content is sanitized in memory for recognized inline secrets before tokenization, and the persisted search index is structurally, cross-reference, search-only-metadata, and skipped-entry-metadata validated before use (metadata-only, statuses `current`/`stale`/`missing`/`unverifiable`; metadata is not cryptographic content verification). Normal retrieval returns paths/line ranges without source snippets and performs zero source-content reads; stale, malformed, or oversized search indexes are rejected with a fallback diagnostic instead of triggering an implicit source scan, and `docgraph_sync`/`docgraph_init` rebuild them explicitly. Architecture: [docs/OVERVIEW.md](docs/OVERVIEW.md).

## Commands

- Build (emit to `dist/`): `npm run build` — `tsc`
- Type-check: `npm run check` (also `tsc --noEmit`)
- Tests: `npm test` — `tsx --test "test/**/*.test.ts"`
- Type-check tests: `npm run test:types` — `tsc -p tsconfig.test.json`
- Watch: `npm run dev`
- Retrieval overhead estimate: `npm run benchmark`
- Indexing benchmark (synthetic fixtures, repeated measurements): `npm run benchmark:index`

## Docgraph Usage

- Use `docgraph_context` for relevant project context before reading many files. It returns structural matches and, when needed, lexical source-content file/line references (not semantic matches). `ceil(chars/4)` estimates cover complete returned responses. `budgetMode: "soft"` is a target (may preserve essential content over budget); `"hard"` is a strict estimated maximum including headers, metadata, formatting and omission notices, enforced on error/fallback paths too. Invalid modes fall back to config (default `soft`); non-positive/non-finite/invalid budgets fall back to config defaults and clamp to `maximumBudget`. Results report estimated tokens, overflow, omissions, omitted source chars, recoverability and recovery hints.
- Use `docgraph_read` progressively (`summary`, `headings`, `section`, `relevant`, `full`). `full` and `section` are exact in soft mode; hard mode may truncate with an explicit recoverable marker when over budget. `headings`/`summary` stay budget-trimmed and `relevant` fits/truncates within target in soft mode too. Read source files with Pi `read`; `docgraph_read` is documentation-only.
- Use `docgraph_sync` after implementation changes to detect stale docs and structural issues.
- Use `docgraph_sync` with `action: "status"` (or CLI `status`) for lightweight read-only health: uninitialized repos return without scanning; initialized status uses persisted index/manifest metadata, metadata-only document/source probes, and Git changes without rescans/rebuilds, source/document content reads, or search-index parsing. Validated search-index cache is bounded LRU (8 repositories).
- Record semantic review only after comparing docs with code: `docgraph_sync` with `action: "review"` and `documents`.
- Search results return exact paths, line ranges, and retrieval evidence; they do not return source-code snippets. Read referenced lines with Pi `read` when needed.
- Never treat `Last Updated` or a successful sync as proof of semantic accuracy.
- Source fingerprints in `.docgraph/manifest.json` and `.docgraph/index.json` are authoritative for change detection.

## Conventions

- **ESM + strict TypeScript** (NodeNext): production imports use `.js` extensions; tests import `.ts` extensions.
- One responsibility per file: tools in `src/tools/`, commands in `src/commands/`, events in `src/events/`, shared logic in focused root modules (`security.ts`, `limits.ts`, `metadata-validation.ts`, `lock.ts`, `scan.ts`, `indexer.ts`, `file-policy.ts`, `search-text.ts`, `secret-sanitizer.ts`, `search-index.ts`, `search-query.ts`, `documents.ts`, `markdown.ts`, `sync.ts`, `health.ts`, `context.ts`, `read.ts`, `config.ts`, `metrics.ts`, `scaffold.ts`, `init.ts`, `cli.ts`). Registration functions are named `registerDocgraph*`.
- Language adapters live under `src/languages/`; TypeScript/JavaScript get AST analysis, unsupported languages file-level only.
- Tests use `node:test` + `node:assert/strict` with helpers from `test/helpers.ts`.
- **Testing is mandatory; TDD is selective.** Validate every meaningful change in proportion to risk. Prefer behavior-focused tests and the smallest meaningful validation strategy. Search changes must preserve incremental posting correctness, ranking determinism, exact line references, inline secret sanitization before tokenization, search-index integrity validation/caching freshness, zero-source-read normal retrieval, and P1 security/exclusion boundaries. Keep all production reads size-bounded, preserve diagnostics/attestations on unreadable inputs, and hold `.docgraph/write.lock` for mutating operations.
- Conventional commits (`fix:`, `feat:`, `test:`, `docs:`, ...).
- Codebase is authoritative; update docs when they disagree.

## Testing and Validation

- Use focused Red-Green-Refactor when it adds value: bug fixes needing regression protection, new core behavior, complex logic, and critical areas (fingerprinting, sync/review states, git change detection, filesystem security/containment, incremental indexing, context ranking/budgeting, progressive reading/recovery). Don't require exhaustive tests before implementation.
- Skip test-first for docs/Markdown, formatting/naming, simple config, internal refactoring, or changes already covered; use the most efficient appropriate validation instead.

| Change type | Recommended validation |
|---|---|
| Bug fix | Regression test, preferably test-first |
| New core functionality | Focused unit/integration tests; prefer TDD |
| Complex logic | TDD and relevant edge cases |
| Security-sensitive change | TDD, boundary tests, security tests |
| Internal refactoring | Existing tests before and after |
| Documentation change | Markdown, link, and reference validation |
| Formatting/naming | Relevant type or lint checks |
| Simple configuration change | Validate affected configuration behavior |
| Performance optimization | Focused correctness and benchmark validation |

- Test observable behavior through public interfaces, workflows, errors, and regressions. Avoid private-method or call-count tests, excessive mocks, brittle implementation assertions, duplicate cases, and coverage-only tests.
- Choose the justified level: unit tests for isolated logic, integration tests for cross-module/filesystem/Git/index/retrieval behavior, extension smoke tests for Pi registration/events/tools, and full regression tests before substantial/shared changes or releases.
- Inspect and reuse existing tests, helpers, and fixtures; extend them when appropriate. Keep tests concise, run focused tests during development, broaden scope when impact justifies it, and avoid repeatedly running unchanged suites or verbose output.
- Before refactoring, inspect implementation and coverage, establish a relevant baseline when practical, and add only missing regression protection. Afterward rerun relevant tests, distinguish existing failures from regressions, and never rewrite or delete tests just to pass incorrect code.
- Complete meaningful changes only after applicable validation: relevant tests, type check, lint (if configured), build verification, integration checks, or Markdown/link validation. For low-risk changes use proportionate checks; for substantial changes run broader regression when practical.
- Report failed or skipped checks and material test gaps. Never report tests as passing without running them or claim verification based only on code inspection.
- Prioritize pi-docgraph's core guarantees: discovery/indexing/Git, documentation integrity and states, retrieval/reading/budgets/recovery, and security (containment, symlinks, secrets, safe writes). No arbitrary coverage target.

## Constraints

- Core direction: discovery, documentation integrity, deterministic structural + lexical context retrieval, token optimization.
- Do not add ticket/Kanban management, roadmaps, backlogs, semantic search/embeddings, or mandatory LLM calls.
- Keep automatic context injection minimal; keep tool descriptions and responses concise.
- Keep structural validation separate from semantic verification; never auto-verify docs.
- Repository writes are restricted to `.docgraph/*` and new approved docs; never overwrite user docs or modify source during indexing.
- Path and symlink containment checks are mandatory; never index or log secret values.
- Managed docs keep a metadata block at the top (Purpose/Audience/Source of Truth/Last Updated/Depends On/Referenced By, optional Sources). Update `Referenced By` and `Sources` when links/implementation relationships change.
