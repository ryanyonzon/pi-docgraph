# pi-docgraph

> **Purpose:** Human entry point for installing, using, and understanding pi-docgraph.
>
> **Audience:** Human
>
> **Source of Truth:** Codebase (implementation is authoritative)
>
> **Last Updated:** 2026-12-30
>
> **Depends On:** None
>
> **Referenced By:** [AGENTS.md](AGENTS.md), [docs/OVERVIEW.md](docs/OVERVIEW.md)
>
> **Sources:** src/, package.json

**pi-docgraph** is an AI-native codebase intelligence and documentation extension for the [Pi coding agent](https://pi.dev/). It keeps project context accurate, retrievable, and inexpensive for agents.

Core principle: **code is always the source of truth**. Documentation explains and navigates implementation; it never overrides it. A recent `Last Updated` value is not proof of accuracy.

## What it does

- **Discover** the codebase deterministically: filesystem, package metadata, stack, workspaces, entry points, TypeScript/JavaScript symbols, imports/exports, routes, models, environment variable names, tests, and fingerprints.
- **Retrieve** only what a task needs: `docgraph_context` returns ranked paths, symbols, docs, tests, routes, and doc status within a token budget.
- **Verify** documentation against implementation: `docgraph_sync` compares source fingerprints, validates files/symbols/links, identifies affected docs, and reports structural issues separately from semantic review.
- **Optimize** context: progressive `docgraph_read` modes (`summary`, `headings`, `section`, `relevant`, `full`), minimal automatic context injection, incremental indexing, and bounded responses.

Indexing is deterministic and incremental: unchanged same-path files reuse validated metadata cache, Git repositories detect SHA-1 or SHA-256 object formats, require persisted baselines to be canonical full commit IDs, resolve general revision references through Git (including unambiguous abbreviations) and track committed changes since the stored revision separately from working-tree/staged status, so previously indexed unchanged dirty files stay cached while committed changes and dirty-state transitions are verified; abbreviated, invalid, or incompatible Git baselines fall back to conservative content verification; changed files verify content hashes, renamed/moved or extension-changed paths are re-analyzed (analysis can depend on path, extension, and directory structure), and large files stream fingerprints without AST analysis beyond `indexing.maxAnalysisBytes`. Parsed package/workspace/config metadata is cached by content fingerprint and validated with file metadata. Indexing statistics distinguish primary source/config content reads and hashes/AST parses from ancillary metadata reads and filesystem metadata operations. No embeddings, vector databases, semantic search services, or external inference APIs are used.

## Installation

Prerequisites: Node.js >= 22 and the Pi coding agent.

```bash
pi install npm:@ryanyonzon/pi-docgraph
```

For local development:

```bash
npm install
npm run build
```

## Agent tools

The extension registers four tools:

| Tool | Purpose |
|------|---------|
| `docgraph_init` | Initialize or refresh the workspace: index codebase, discover docs, write fingerprints, and create minimal docs only when missing. Idempotent; never overwrites existing docs. |
| `docgraph_context` | Deterministic task-relevant context within a token budget. |
| `docgraph_read` | Progressive documentation retrieval: `summary`, `headings`, `section`, `relevant`, or exact `full`. |
| `docgraph_sync` | Refresh index, validate docs, report stale docs/status, or record an explicit semantic review attestation. |

### Examples

```text
docgraph_context({ query: "How does authentication work?", budget: 1200 })
```

```text
docgraph_read({ path: "docs/OVERVIEW.md", mode: "summary" })
docgraph_read({ path: "docs/OVERVIEW.md", section: "Authentication", mode: "section" })
docgraph_read({ path: "docs/OVERVIEW.md", query: "auth token", mode: "relevant" })
docgraph_read({ path: "docs/OVERVIEW.md", mode: "full" })
```

```text
docgraph_sync({})
docgraph_sync({ action: "status" })
docgraph_sync({ dryRun: true })
docgraph_sync({ action: "review", documents: ["docs/OVERVIEW.md"] })
```

`docgraph_sync` never clears a semantic review requirement automatically. Only an explicit `action: "review"` records that named documents were reviewed against the current source revision and fingerprints. That record is an agent attestation, not proof produced by a static scanner.

## Slash commands

| Command | Description |
|---------|-------------|
| `/docgraph:init` | Initialize or refresh Docgraph |
| `/docgraph:index` | Rebuild or refresh the codebase index |
| `/docgraph:sync` | Detect source changes and validate documentation |
| `/docgraph:status` | Show documentation health |

## CLI

The package exposes `pi-docgraph` (built to `dist/cli.js`). CLI and Pi tools share the same services.

```bash
pi-docgraph init [--project-name <name>] [--force] [--json]
pi-docgraph index [--force] [--json]
pi-docgraph sync [--dry-run] [--path <doc>] [--review <doc>]... [--json]
pi-docgraph status [--json]
```

Global options: `--cwd <dir>`, `--json`, `--help`, `--version`.

Examples:

```bash
pi-docgraph init
pi-docgraph status
pi-docgraph sync --review docs/OVERVIEW.md
node dist/cli.js status --json
```

## Files and configuration

Default project structure after initialization:

```text
project/
├── README.md
├── AGENTS.md
├── docs/
│   └── OVERVIEW.md
└── .docgraph/
    ├── config.json
    ├── index.json
    ├── manifest.json
    └── metrics.json   (runtime measurement, optional)
```

`docgraph_init` creates only missing minimal docs (`README.md`, `AGENTS.md`, and a code-grounded `docs/OVERVIEW.md` when source files exist). It does not generate SPEC, ROADMAP, BACKLOG, DESIGN, API, or ticket files.

`.docgraph/index.json` is a compact, versioned machine-readable index:

- project metadata, packages/workspaces, technology stack, commands
- directories, entry points, important files
- per-file fingerprints, symbols, imports, exports, routes, env names, models
- internal dependencies, aggregated routes, models, env vars, tests and test targets

`.docgraph/manifest.json` tracks documentation:

- headings and metadata
- explicit/discovered source references and resolved source files (including non-AST text files)
- current and reviewed source fingerprints, verification state, review attestation fields, doc hash
- structural validation results (including missing/unfingerprintable sources)

Optional `.docgraph/config.json`:

```json
{
  "version": 1,
  "context": {
    "defaultBudget": 1200,
    "maximumBudget": 4000
  },
  "exclude": ["dist", "generated"],
  "indexing": {
    "maxAnalysisBytes": 512000
  }
}
```

Exclusions are gitignore-style patterns applied in addition to `.gitignore`. `indexing.maxAnalysisBytes` controls the AST analysis limit; larger files are still fingerprinted via streaming hashes and tracked without symbols.

## Verification states

| State | Meaning |
|-------|---------|
| `verified` | Structural checks pass and an agent explicitly reviewed the document against the current document and source fingerprints. |
| `needs-review` | The document was reviewed before, but the document or an associated source file changed since that review. |
| `invalid` | A required source reference is missing/invalid or unfingerprintable, a symbol is missing, or a Markdown link/anchor is broken. |
| `unverified` | The document has not been reviewed. |

Structural validation (file existence, symbols, links, fingerprints, index integrity) is deterministic. Semantic verification requires examining the implementation; `docgraph_sync` reports structural results and never claims semantic verification by itself.

## Progressive reading

| Mode | Level | Purpose |
|------|-------|---------|
| `headings` | L0 structure | Document outline and slugs |
| `summary` | L1 | Metadata, state, concise outline |
| `section` | L2 | Exact requested section (including subsections) |
| `relevant` | L2 | Ranked sections for a query within budget |
| `full` | L4 | Exact complete original document |

`full` returns the document byte-for-byte. `context` returns exact paths and symbol line ranges. When content is omitted for a budget, the response says what was omitted and how to recover it (`docgraph_read` section/full or Pi `read` for source).

## Token budgets and measurement

Budgets are estimated tokens using `ceil(chars / 4)` and are explicitly labelled as estimates, not tokenizer measurements. Responses trim lower-ranked items and report omissions instead of silently truncating critical details.

`npm run benchmark` prints a JSON report of estimated retrieval overhead for this repository: tool description overhead, context injection size, full-docs baseline, progressive summary size, context query sizes, and runtime metrics from `.docgraph/metrics.json`. It measures retrieval overhead only; it is not an end-to-end coding-task benchmark or a task-success claim.

`npm run benchmark:index` runs an indexing benchmark over clearly labelled synthetic fixtures (default 52 and 200 files; pass `-- --files 52,200,1000,10000` for larger opt-in sizes). Each scenario (initial, unchanged, single/multiple-file modification, first dirty index, repeated dirty working tree, commit transition, post-commit unchanged, deletion, rename, large file) runs warm-up plus repeated iterations and reports min/median/p95/max elapsed time alongside per-iteration operation counts from the index statistics. These are synthetic-fixture measurements, not general claims about arbitrary repositories.

Runtime metrics (where practical) record: tool response size/token estimates, context injection size, latency, cache hits/misses, repeated reads, and recovery reads. Events are bounded and never store source or secret values.

## Security and filesystem safety

- Repository-root containment checks reject absolute paths, `..` traversal, NUL bytes, and symlinks escaping the root.
- Writes are restricted to `.docgraph/*` generated metadata and new approved docs (`README.md`, `AGENTS.md`, `docs/**/*.md`). Existing docs are never overwritten. Source files are never modified.
- Secrets and credential files (`.env*` except examples, keys, certificates, credential files, `.aws`/`.ssh`) are excluded from discovery and indexing.
- Only environment variable **names** are indexed, never values.
- `.gitignore` and configured exclusions are respected; symlinked directories are not followed; binaries and lockfiles are skipped.
- Streaming file hashing uses the same containment, symlink, secret, and binary checks as normal reads.
- Unsupported languages get file-level discovery only; no misleading symbol parsing.

## Development

```bash
npm run build      # emit JS to dist/ (includes CLI bin)
npm run check      # type-check only
npm test           # node:test via tsx
npm run test:types # type-check tests
npm run benchmark        # estimated retrieval overhead report
npm run benchmark:index  # synthetic indexing benchmark (repeated measurements)
```

Testing is mandatory and validation should match risk: focused tests during development, broader regression tests for substantial or shared changes, and `npm run check`, `npm run test:types`, and `npm run build` as applicable. TDD is encouraged for bug fixes, core logic, and security-sensitive work, but is not required for documentation or low-risk changes. See [AGENTS.md](AGENTS.md) for the full testing and validation guidelines.

Project structure: `src/index.ts` registers 4 tools, 4 commands, and 2 event handlers. Core modules cover discovery/indexing (`scan.ts`, `indexer.ts`, `languages/`), markdown/docs (`markdown.ts`, `documents.ts`), sync/health (`sync.ts`, `health.ts`), retrieval (`context.ts`, `read.ts`), security (`security.ts`), config/metrics/benchmark, CLI (`cli.ts`), and Pi integration (`tools/`, `commands/`, `events/`). See [docs/OVERVIEW.md](docs/OVERVIEW.md).

## Documentation

- [AGENTS.md](AGENTS.md) — AI coding agent entry point and conventions
- [docs/OVERVIEW.md](docs/OVERVIEW.md) — code-grounded architecture overview

## License

MIT © Ryan Yonzon
