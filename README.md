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
- **Retrieve** only what a task needs: `docgraph_context` returns ranked paths, symbols, docs, tests, routes, and deterministic lexical source-content line references within a token budget.
- **Verify** documentation against implementation: `docgraph_sync` compares source fingerprints, validates files/symbols/links, identifies affected docs, and reports structural issues separately from semantic review.
- **Optimize** context: progressive `docgraph_read` modes (`summary`, `headings`, `section`, `relevant`, `full`), minimal automatic context injection, incremental indexing, and bounded responses.

Indexing is deterministic and incremental: unchanged same-path files reuse validated metadata cache, Git repositories detect SHA-1 or SHA-256 object formats, require persisted baselines to be canonical full commit IDs, resolve general revision references through Git (including unambiguous abbreviations) and track committed changes since the stored revision separately from working-tree/staged status, so previously indexed unchanged dirty files stay cached while committed changes and dirty-state transitions are verified; abbreviated, invalid, or incompatible Git baselines fall back to conservative content verification; changed files verify content hashes, renamed/moved or extension-changed paths are re-analyzed (analysis can depend on path, extension, and directory structure), and large files stream fingerprints without AST analysis beyond `indexing.maxAnalysisBytes`. All production file reads are size-bounded: source reads enforce `indexing.maxAnalysisBytes` and fall back to streaming fingerprints if a file grows after scan; documentation reads enforce `indexing.maxDocumentBytes` (oversized/unreadable docs are reported as structural diagnostics/preserved records instead of being dropped); metadata/config/package/ignore reads use fixed bounds. Parsed package/workspace/config metadata is cached by content fingerprint and validated with file metadata. A separate versioned lexical search index tracks searchable source content incrementally using the same discovery, Git, fingerprint, and security rules. Validated search indexes are cached in memory by search-index and main-index identity, with search-only/skipped freshness rechecked on every hit and an LRU bound of 8 repositories. Document/source fingerprinting is deduplicated per operation (shared scan + fingerprint cache) and its work is reported in `stats.documentAnalysis`. Indexing statistics distinguish primary source/config content reads and hashes/AST parses from ancillary metadata reads, filesystem metadata operations, search-index work, and document analysis. No embeddings, vector databases, semantic search services, or external inference APIs are used.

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
| `docgraph_context` | Deterministic task-relevant structural context plus lexical source-content line references within a token budget. |
| `docgraph_read` | Progressive documentation retrieval: `summary`, `headings`, `section`, `relevant`, or `full` (exact in soft mode; hard may truncate with a recovery marker). |
| `docgraph_sync` | Refresh index, validate docs, report stale docs/status, or record an explicit semantic review attestation. |

### Examples

```text
docgraph_context({ query: "How does authentication work?", budget: 1200, budgetMode: "soft" })
docgraph_context({ query: "How does the application retry a failed payment?", budget: 1200, budgetMode: "hard" })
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

`dryRun` validates normal sync without writing metadata; it cannot be combined with `action: "review"` (or CLI `--review`), which is rejected without writing anything.

`docgraph_sync` never clears a semantic review requirement automatically. Only an explicit `action: "review"` records that named documents were reviewed against the current source revision and fingerprints. That record is an agent attestation, not proof produced by a static scanner.

`docgraph_sync action: "status"` (and CLI `status`, `/docgraph:status`) is a lightweight read-only path: uninitialized repositories return without scanning or opening source files; initialized repositories use persisted index/manifest metadata, metadata-only document/source freshness probes, and Git changes. Status never rescans/rebuilds the index or manifest, never reads source/document content or the search index, and reports corrupt persisted metadata without repairing it; use `sync` or `index` for full validation/rebuild.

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
    ├── search-index.json
    ├── manifest.json
    └── metrics.json   (opt-in runtime metrics; created only when metrics.enabled is true)
```

`docgraph_init` creates only missing minimal docs (`README.md`, `AGENTS.md`, and a code-grounded `docs/OVERVIEW.md` when source files exist). It does not generate SPEC, ROADMAP, BACKLOG, DESIGN, API, or ticket files.

`.docgraph/index.json` is a compact, versioned machine-readable index:

- project metadata, packages/workspaces, technology stack, commands
- directories, entry points, important files
- per-file fingerprints, symbols, imports, exports, routes, env names, models
- internal dependencies, aggregated routes, models, env vars, tests and test targets

`.docgraph/search-index.json` is a versioned lexical source-content index (analyzer/schema/config-hash versioned, atomically written):

- repository-relative file fingerprints and filesystem cache metadata (no duplicated source content)
- inverted term postings with line numbers and token positions for snippet ranges and exact-phrase checks
- skipped oversized/unreadable files with reason and filesystem metadata snapshots (size, nanosecond timestamps, inode, device, mode); skipped entries are freshness-validated metadata-only (`current`/`stale`/`missing`/`unverifiable`) before retrieval, and binary/secret/excluded/ignored files are not indexed
- content is sanitized in memory before tokenization so recognized inline credentials and private-key blocks do not enter postings
- structural, path, posting, main-index cross-reference, and search-only metadata freshness validation rejects inconsistent, stale, or corrupted indexes before use
- the configured search-index size limit is enforced on the opened file before contents are loaded, with bounded reads protecting against growth races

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
    "maxAnalysisBytes": 512000,
    "maxDocumentBytes": 2000000
  },
  "metrics": {
    "enabled": false
  }
}
```

Exclusions are gitignore-style patterns applied in addition to Git ignore rules. Discovery honors root and nested `.gitignore` files, negation patterns, directory patterns/pattern precedence, and repository-specific `.git/info/exclude` rules. In Git worktree roots, discovery uses Git's native ignore engine (`git check-ignore`); when Git is unavailable or the directory is not a Git worktree, a deterministic built-in gitignore-compatible matcher is used. Configured exclusions and secret/binary/symlink safety rules always take precedence. `indexing.maxAnalysisBytes` controls the AST/search analysis limit; larger files are still fingerprinted via streaming hashes and tracked without symbols. `indexing.maxDocumentBytes` bounds Markdown document reads; larger documents are recorded as invalid with an `oversized-document` structural issue and reported in status diagnostics while preserving any existing review attestation.

## Verification states

| State | Meaning |
|-------|---------|
| `verified` | Structural checks pass and an agent explicitly reviewed the document against the current document and source fingerprints. |
| `needs-review` | The document was reviewed before, but the document or an associated source file changed since that review. |
| `invalid` | A required source reference is missing/invalid or unfingerprintable, a symbol is missing, a Markdown link/anchor is broken, or the document is unreadable/oversized. |
| `unverified` | The document has not been reviewed. |

Structural validation (file existence, symbols, links, fingerprints, index integrity) is deterministic. Semantic verification requires examining the implementation; `docgraph_sync` reports structural results and never claims semantic verification by itself.

## Deterministic source-content retrieval

`docgraph_context` performs deterministic **lexical** source-content search, not semantic search. When existing structural retrieval (file/symbol/module/route/model/env/docs metadata) is insufficient, it consults the local `.docgraph/search-index.json` inverted index and returns exact repository-relative paths plus line ranges, match type, associated symbol when available, and a short retrieval reason. Context also revalidates persisted documentation states metadata-only against stored document/source metadata snapshots and Git changes since the manifest revision, downgrading stale `verified` docs to `needs-review` with an explicit reason without reading source content.

- Content: existing indexed code/config files plus explicit text implementation extensions (`.sql`, `.json`, `.yaml`, `.yml`, `.toml`, shell scripts); markdown docs remain in the manifest, and the scanner's root/nested gitignore, repository-exclude, config-exclusion, secret/binary/symlink rules apply before content is considered.
- Tokenization: case-insensitive camelCase/PascalCase/snake_case/kebab-case/acronym splitting with a small conservative stopword list. Negation/exclusion terms (`not`, `no`, `never`, `without`, `except`, `only`) are preserved. No stemmer, NLP, embeddings, or LLM.
- Inline secret protection: deterministic pattern-based sanitization removes recognized provider tokens, sensitive assignment values (JSON/YAML/TOML/env/code), authorization headers/schemes, URL credentials and sensitive query parameters, and multiline PEM private-key blocks before tokenization. Line structure is preserved and original source files are never modified. This is pattern-based protection, not a comprehensive secret scanner; ordinary identifiers, UUIDs, commit hashes, checksums, and configuration values are preserved.
- Ranking: deterministic BM25-style term scoring with query-term coverage, exact phrase/identifier bonuses, exact symbol and path bonuses, test-file down-weighting, and stable score/path/line tie-breaking. Noise filtering requires multiple query terms, minimum coverage/score, and bounded results/snippets with overlapping ranges merged.
- Incremental lifecycle: new/modified/deleted/renamed files update only affected postings using the same metadata/Git/fingerprint caches as the structural index. Analyzer (including sanitization behavior), schema, indexing-policy, config/exclusion, path/posting integrity, fingerprint/reference consistency, skipped-entry metadata freshness, or corruption failures reject the index safely; incompatible indexes are rebuilt with the current sanitized pipeline. Skipped-file validation is metadata-only (`current`/`stale`/`missing`/`unverifiable`) and never reads source content; metadata matching is not cryptographic content verification. Search index persistence is atomic and failure is reported before the project index is marked current; a failed rebuild is never treated as a valid current index.
- Limits and privacy: source content is never duplicated into the index; retrieval returns line references and does not reread source files. Large files above `indexing.maxAnalysisBytes` are fingerprinted structurally where applicable but skipped from search and recorded as skipped. Secret/credential files, symlink aliases, binaries, ignored files, and generated metadata never enter the index.
- Corruption recovery: missing, corrupt, oversized, schema/analyzer-incompatible, metadata-stale, or internally inconsistent search indexes are rejected for the requesting context query; structural results and a stale-index diagnostic are returned without scanning source content. `sync`/`init`/`index` persist repairs atomically, including corrupt/oversized/incompatible manifests; `docgraph_read` reports manifest recovery diagnostics explicitly instead of silently losing verification state. Normal structural and lexical retrieval performs zero source-content reads (`ContextResult.search.sourceReads` stays 0). Validated search indexes are cached in memory keyed by search/main-index identity and revalidated metadata-only for search-only and skipped entries before cache reuse.
- Limitation: lexical matching cannot infer synonyms or semantic intent. If a query uses words absent from source content and metadata, no match is returned; the response explicitly reports when no sufficiently relevant lexical matches exist. Search results provide paths, line ranges, and retrieval evidence; they do not automatically return source-code snippets. Use Pi's `read` tool to inspect the referenced source lines.

## Progressive reading

| Mode | Level | Purpose |
|------|-------|---------|
| `headings` | L0 structure | Document outline and slugs |
| `summary` | L1 | Metadata, state, concise outline |
| `section` | L2 | Exact requested section (including subsections) |
| `relevant` | L2 | Ranked sections for a query within budget |
| `full` | L4 | Exact complete original document in soft mode; hard may truncate to budget |

`full` returns the document byte-for-byte in `soft` budget mode (the default), even when that exceeds the target, and reports the overflow. `section` is the other soft-mode compatibility exception: over-budget section bodies are returned in full with a note. `headings` and `summary` remain budget-trimmed, and `relevant` still trims/fits ranked sections within the target (truncating an oversized first section with an explicit marker). In `hard` budget mode every read mode is a strict estimated maximum: oversized `full` or `section` content is truncated at a line boundary with an explicit omission marker and recovery hint; a larger budget or `budgetMode: "soft"` retrieves the complete original. `context` returns exact paths and symbol line ranges. When content is omitted for a budget, the response says what was omitted and how to recover it (`docgraph_read` headings/section/full or Pi `read` for source).

## Token budgets and measurement

Budgets are estimated tokens using `ceil(chars / 4)` over JavaScript string length (UTF-16 code units), and are explicitly labelled as estimates, not tokenizer measurements. CJK text, emoji, dense symbols, whitespace, long paths/lines, and structured metadata may estimate differently from a real tokenizer; the same deterministic estimate is used for content, formatting, metadata, and omission notices. The configured default mode is `soft` (`context.budgetMode`); callers can pass `budgetMode: "soft" | "hard"` to `docgraph_context` and `docgraph_read`, and a valid request-level mode overrides configuration. Invalid/missing mode values fall back to config (default `soft`).

- **Soft (default):** target budget. Lower-ranked items are omitted with recovery hints, while essential technical content (complete `full` documents and complete `section` bodies) may exceed the target and is reported transparently. `headings`/`summary` stay budget-trimmed, and `relevant` still fits/truncates ranked sections within the target.
- **Hard:** strict estimated maximum for the complete returned text, including document content, headers, paths, metadata, formatting, summaries, footers, omission notices, and recovery instructions. Final responses are measured after all formatting is assembled. Lower-ranked complete results are omitted first; oversized text is truncated only at recoverable line/character boundaries with an explicit omission marker. When a hard budget is smaller than normal framing/omission text, the response falls back to a minimal marker (for example `…`) while metadata reports the omission/truncation or budget constraint; it never silently exceeds the estimate. Error and fallback responses are also budget-enforced.

Budget normalization: positive finite numbers are floored and clamped to `context.maximumBudget` (effective minimum 1). Zero, negative, `NaN`, infinite, non-numeric, or malformed configuration budget values fall back to the configured `defaultBudget`; malformed JSON config falls back to defaults (`defaultBudget: 1200`, `maximumBudget: 4000`, `budgetMode: "soft"`). `requestedBudget` (`budget`) reports the resolved effective budget, not an out-of-range raw value.

Every context/read result and tool detail includes budget accounting:

- `requestedBudget` (`budget`): resolved/clamped effective budget.
- `estimatedTokens`: `ceil(chars / 4)` estimate of the actual final returned text.
- `budgetMode`: resolved `soft` or `hard`.
- `overBudget`: `estimatedTokens > requestedBudget` (false for all hard-mode responses; true for soft overflow).
- `contentPreserved`: true only when the complete requested content was returned; false whenever content, sections, headings, or items were truncated/omitted.
- `truncated`: true when any requested content, section, heading, or item was truncated or omitted.
- `omitted`: count of omitted lower-ranked items/sections/headings/context candidates.
- `omittedChars`: omitted document/source characters (excluding generated headers, footers, and omission notices); `docgraph_read` reports actual omitted source/heading characters, while `docgraph_context` returns references rather than source text and reports `0` when only generated retrieval notes are trimmed.
- `recoverable`: true when omitted/truncated/over-budget output can be recovered with valid existing modes/paths or a larger budget; recovery instructions are provided in the report/text.
- `budgetReport`: the same accounting plus the `estimator` label (`chars/4 (estimate, not a tokenizer)`) and `recovery` instructions when recoverable.

Estimates are never reported as tokenizer measurements.

`npm run benchmark` prints a JSON report of estimated retrieval overhead for this repository: tool description overhead, context injection size, full-docs baseline, progressive summary size, context query sizes, and runtime metrics from `.docgraph/metrics.json`. It measures retrieval overhead only; it is not an end-to-end coding-task benchmark or a task-success claim.

`npm run benchmark:index` runs an indexing benchmark over clearly labelled synthetic fixtures (default 52 and 200 files; pass `-- --files 52,200,1000,10000` for larger opt-in sizes). Each scenario (initial, unchanged, single/multiple-file modification, first dirty index, repeated dirty working tree, commit transition, post-commit unchanged, deletion, rename, large file) runs warm-up plus repeated iterations and reports min/median/p95/max elapsed time alongside per-iteration operation counts from the index and search-index statistics. These are synthetic-fixture measurements, not general claims about arbitrary repositories.

Runtime metrics are opt-in (`metrics.enabled`, disabled by default). When disabled, no metrics file is created or written and no metrics calculations or metrics-file reads occur. When enabled, local metrics record tool invocation/response estimates, context injection size, retrieval latency, cache hits/misses, read modes/full-document reads, budget overflows, omitted content, and repeated/recovery reads. Events are bounded and never store response/source contents, credentials, or secret values. Persistence is buffered and batched (flushed by event threshold, elapsed time, or `flushMetrics`), uses atomic `.docgraph` writes, and failures are ignored so metrics never break core tools.

## Security and filesystem safety

- Repository-root containment checks reject absolute paths, `..` traversal, NUL bytes, and symlinks escaping the root.
- Writes are restricted to `.docgraph/*` generated metadata and new approved docs (`README.md`, `AGENTS.md`, `docs/**/*.md`). Existing docs are never overwritten. Source files are never modified. Approved documentation writes verify canonical containment and reject any symlinked directory ancestry so an internal symlink (for example `docs -> src`) cannot redirect writes outside the approved locations.
- Secrets and credential files (`.env*` except examples, keys, certificates, credential files, `.aws`/`.ssh`) are excluded from discovery, structural indexing, and source-content search indexing.
- Inline source content is sanitized in memory before search tokenization to remove recognized credential patterns and private-key blocks; this is deterministic pattern-based protection, not comprehensive secret scanning.
- Only environment variable **names** are indexed, never values.
- Root and nested `.gitignore` files, `.git/info/exclude`, and configured exclusions are respected (with Git `check-ignore` semantics preferred when available and a deterministic fallback otherwise); symlinked directories are not followed; binaries and lockfiles are skipped.
- All production content reads are size-bounded (documents, config, index/manifest, package/workspace/ignore metadata, source files); source files that grow after scan fall back to streaming fingerprints, and `safeReadFile` itself has a default metadata-sized bound.
- Streaming file hashing uses the same containment, symlink, secret, and binary checks as normal reads.
- Repository mutations (`init`, `sync`, `index`, `review`) hold an exclusive `.docgraph/write.lock`; live concurrent writers fail with a clear locked error, dead-process stale locks are cleaned up under a serialized cleanup guard so concurrent cleaners cannot delete a newly acquired live lock, and locks are released on errors. Persisted index/manifest shapes are schema-validated (including nested config/package/workspace/ignore cache records and statistics) with explicit version/corruption/size diagnostics; unreadable directories/documents and oversized files are reported in status/index/manifest diagnostics instead of silently disappearing, and previously tracked docs/attestations are preserved.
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

Project structure: `src/index.ts` registers 4 tools, 4 commands, and 2 event handlers. Core modules cover discovery/indexing (`scan.ts`, `indexer.ts`, `file-policy.ts`, `languages/`), lexical search (`search-text.ts`, `secret-sanitizer.ts`, `search-index.ts`, `search-query.ts`), markdown/docs (`markdown.ts`, `documents.ts`), sync/health (`sync.ts`, `health.ts`), retrieval (`context.ts`, `read.ts`), security (`security.ts`), config/metrics/benchmark, CLI (`cli.ts`), and Pi integration (`tools/`, `commands/`, `events/`). See [docs/OVERVIEW.md](docs/OVERVIEW.md).

## Documentation

- [AGENTS.md](AGENTS.md) — AI coding agent entry point and conventions
- [docs/OVERVIEW.md](docs/OVERVIEW.md) — code-grounded architecture overview

## License

MIT © Ryan Yonzon
