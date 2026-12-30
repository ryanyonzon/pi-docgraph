# Project Overview

> **Purpose:** Code-grounded architecture overview of pi-docgraph: discovery, indexing, documentation validation, retrieval, security, and integration.
>
> **Audience:** Both
>
> **Source of Truth:** Codebase (implementation is authoritative)
>
> **Last Updated:** 2026-12-30
>
> **Depends On:** [AGENTS.md](../AGENTS.md)
>
> **Referenced By:** [README.md](../README.md), [AGENTS.md](../AGENTS.md)
>
> **Sources:** src/, package.json

## Overview

`@ryanyonzon/pi-docgraph` is a Pi extension and CLI. Pi integration registers four tools (`docgraph_init`, `docgraph_context`, `docgraph_read`, `docgraph_sync`), four slash commands, and two lifecycle handlers in `src/index.ts`. The same services drive `src/cli.ts` (`init`, `index`, `sync`, `status`).

Core invariant: code is the source of truth. Documentation is associated with source paths/symbols, fingerprinted, and only marked `verified` by explicit agent attestation.

## Data flow

1. **Discovery** (`src/scan.ts`, `src/indexer.ts`, `src/languages/`) walks the repository respecting `.gitignore`, config exclusions, secret/binary/lockfile filters, and skips symlinks.
2. **Indexing** writes `.docgraph/index.json`: project/workspace metadata, stack, commands, directories, entry points, important files, per-file hashes/symbols/imports/exports/routes/env names/models, internal dependencies, aggregated routes/models/env vars, tests and test targets. It also incrementally maintains `.docgraph/search-index.json` (versioned inverted lexical index) from the same scan, Git, metadata, and safe-read pipeline; searchable text artifacts beyond AST-indexed code/config are indexed only in the search index. Unchanged same-path files reuse cached analysis through validated filesystem metadata. In Git repositories, the stored object format (SHA-1 or SHA-256) is detected and persisted baselines must be canonical full commit IDs matching that format and resolving to the same commit ID through Git (`rev-parse --verify <rev>^{commit}`); general revision resolution still supports valid unambiguous abbreviations, while abbreviated, malformed, incompatible, missing, or non-commit baselines are treated as unreliable and fall back to conservative content verification. Committed changes (`previousRevision..HEAD`) and current working-tree/staged changes (Git status) are tracked independently: previously indexed unchanged dirty files remain eligible for the metadata-cache fast path, while committed changes and dirty-state transitions force verification; changed or uncertain files verify their SHA-256 content fingerprint, renamed/moved or extension-changed paths are re-analyzed because analysis can depend on path/extension/directory structure, and large files stream hashes without AST analysis above `indexing.maxAnalysisBytes`. Parsed `package.json`, workspace configuration, `.gitignore`, and config metadata are cached by content fingerprint and validated with file metadata so unchanged config files avoid rereads. Cache metadata stores size, precise timestamps, file identity, analyzer version, config hash, Git revision, and parsed metadata caches so schema/config/adapter/content changes invalidate it safely. Statistics separate primary file content reads/hashes/AST parses from ancillary metadata reads and filesystem metadata operations.
3. **Documentation analysis** (`src/markdown.ts`, `src/documents.ts`) parses metadata, headings, links, and source references (`Sources` metadata, Markdown links to source files, inline code path mentions; directories expand to all referenced text files). Referenced text sources are fingerprinted independently of AST indexing, so SQL/JSON/YAML/configuration and unsupported-language files still participate in change detection; missing or unfingerprintable references are reported as structural issues. `.docgraph/manifest.json` stores document hashes, headings, refs/sources, current source fingerprints, structural issues, verification attestation, reviewed source hashes, and revision.
4. **Sync/health** (`src/sync.ts`, `src/health.ts`, `src/git.ts`) refreshes index/docs, combines index and referenced-source fingerprint diffs with Git working-tree status changes and committed diffs since the manifest revision, validates refs/links, and computes states: `verified`, `needs-review`, `unverified`, `invalid`.
5. **Retrieval** (`src/context.ts`, `src/search-*.ts`, `src/read.ts`) serves deterministic ranked structural context with a deterministic lexical source-content fallback and progressive documentation reads within configured token budgets.
6. **Integration** (`src/tools/`, `src/commands/`, `src/events/`, `src/cli.ts`) exposes the services to Pi and the shell; `src/metrics.ts` and `src/benchmark.ts` measure retrieval overhead, and `src/index-benchmark.ts` provides repeated synthetic-fixture indexing benchmarks with operation counts.

## Discovery and index

`src/languages/index.ts` provides an extensible adapter registry. The TypeScript adapter (`src/languages/typescript.ts`) uses the TypeScript compiler AST for symbols (functions, classes/methods, interfaces, types, enums, consts, components), imports/exports, Express/Fastify/Hono-style route calls, Nest decorators, Next.js file routes, env var names (`process.env.*`, `import.meta.env.*`, `Deno.env.get`), and model/validation names. Unsupported languages get file-level language/size/hash discovery only.

Project metadata comes from `package.json` files (root + workspace packages), lockfiles for package manager detection, dependency names for framework detection, scripts for commands, and convention/package fields for entry points. Secrets are excluded by path; only env variable names are stored.

## Documentation sync and verification

Explicit source references come from the `Sources:` metadata field; links and inline code paths are discovered automatically. `docs` headers list `Sources` and `Depends On`/`Referenced By` links.

Structural validation is deterministic: referenced files exist inside the repository, referenced text sources are fingerprintable, symbols exist in indexed files, and internal Markdown links and heading anchors resolve. `invalid` means structural issues exist. Semantic verification is never inferred: `docgraph_sync` preserves existing attestations and marks `unverified` or `needs-review` when the document or any referenced source fingerprint changes; only `action: "review"` records `reviewedAt`, `reviewedRevision`, `reviewedBy: "agent"`, `reviewedDocHash`, and `reviewedSources` fingerprints for the current resolved sources.

`src/health.ts` formats status: document counts by state, source references total/valid/missing, broken links, changed source files, index summary, and per-document reasons such as `src/x.ts changed`, `removed`, `document changed since review`, or missing refs.

## Context retrieval

`buildContext` (`src/context.ts`) tokenizes the query (stopword/camelCase/acronym aware) and scores indexed files/symbols/routes/models/env vars and manifest documents. Signals include exact/stem file/symbol matches, path/module matches, route/model/env matches, documentation heading matches, source-reference overlap (explicit vs inferred labelled), tests linked to matched files, and a small boost for git-changed files. No embeddings or LLM calls.

When structural evidence is insufficient (no strong structural match, low query-term coverage, or behavior-style queries), `buildContext` runs deterministic lexical source-content search against `.docgraph/search-index.json` (`src/search-query.ts`). Exact path/symbol/route/model/env matches and sufficient structural coverage skip the broad search. Source results merge with structural matches with stable score/path ordering and render under `Relevant implementation:` as exact file path, line range, `Match: source-content`, associated symbol when available, and a brief reason (`exact phrase`, `exact identifier`, matched terms/coverage). Results are bounded (max files/snippets), overlapping ranges are merged, and no source files are reread during normal retrieval. Search results provide paths, line ranges, and retrieval evidence; they do not automatically return source-code snippets. `ContextResult.search` reports execution, trigger reason, candidates/matches, index read stats, recovery, source-read counts, latency, and empty status. Missing/corrupt/oversized/stale/invalid search indexes are rejected with a fallback diagnostic and never trigger an implicit source scan during retrieval; structural results are retained, `sourceReads` stays 0, and `sync`/`init` persist any repair explicitly.

Tokenization (`src/search-text.ts`) splits camelCase/PascalCase/snake_case/kebab-case/acronyms, lowercases, removes a small conservative stopword list (including common syntax keywords), and preserves negation/exclusion terms (`not`, `no`, `never`, `without`, `except`, `only`). Ranking combines BM25-style term scoring, coverage weighting, exact phrase/identifier bonuses, exact symbol/path bonuses, test down-weighting, and stable tie-breaking; minimum matched-term/coverage/score thresholds filter single-word noise. This is lexical content search only: it does not understand synonyms or perform semantic reasoning, and explicitly reports when no sufficiently relevant lexical matches exist.

The search index (`src/search-index.ts`) stores file fingerprints/metadata, skipped oversized/unreadable limitations, and inverted term postings with line numbers/token positions (never full source content). Before tokenization, `src/secret-sanitizer.ts` deterministically removes recognized inline credentials (provider tokens, sensitive assignment values, authorization headers/schemes, URL credentials/sensitive query parameters) and multiline PEM private-key blocks in memory while preserving line structure; original source files are untouched. This is pattern-based protection, not comprehensive secret scanning, and preserves ordinary identifiers, UUIDs, hashes, checksums, and config values. It uses the same scan/exclusion/Git/metadata/safe-read rules as the structural index: new/modified files replace their postings, deleted/renamed/excluded paths remove stale postings, unchanged files reuse cached postings without content reads, binary/secret/symlink/ignored/generated files never enter, analyzer/schema/config changes invalidate safely, and persistence uses atomic `.docgraph` writes. Search-index validation rejects malformed shapes/types/numbers, unsafe or excluded paths, invalid posting line/position relationships and token-frequency totals, limits-exceeded structures, wrong analyzer/schema/config versions, and cross-reference/fingerprint mismatches against the main project index; search-only text files are checked with containment-safe metadata probes and exact size/nanosecond-timestamp/inode/device comparison against the persisted entry, rejecting missing metadata. The configured index size limit is checked on the opened file handle before reading, and reads remain bounded against file-growth races. Validation reads the search/main indexes (and cached ignore metadata), never source content. Search index persistence failures are reported and prevent the project index from being marked current; an incompatible index is never trusted after a failed rebuild. Files above `indexing.maxAnalysisBytes` are skipped from search with recorded limitation.

Output is compact sections: entry points, relevant files, relevant implementation source line references, components with `file:line`, related documentation with heading anchor and live state `(explicit|inferred)` plus a short reason, relevant tests, routes, models, configuration names. Budgets come from `.docgraph/config.json` (`context.defaultBudget`, `context.maximumBudget`) and are clamped; lower-ranked items are trimmed and an omission count plus recovery hints (`docgraph_read`, Pi `read`) is reported.

## Progressive documentation reading

`readDocument` (`src/read.ts`) supports:

- `headings` (structure/slugs, budget-trimmed with recovery hint)
- `summary` (metadata/state/outline, no body)
- `section` (exact section including subsections; over-budget sections are returned in full with a note to preserve technical accuracy)
- `relevant` (sections ranked by query; trimmed/fitted with explicit omission and `section`/`full` recovery)
- `full` (exact byte-for-byte original document)

Reads reject non-documentation paths, secrets, and traversal. Verification state is recomputed live from the current index and manifest attestation.

## Security and filesystem safety

`src/security.ts` resolves repo-relative paths with lexical containment and nearest-existing-ancestor `realpath` checks to reject symlink escapes; `safeReadFile` and streaming `safeHashFile` share the same secret/binary/symlink boundary so hashing large files never bypasses access validation. Pure canonical repo-relative path validation is reused by persisted search-index validation alongside file-policy, secret/binary, excluded-directory, and ignore checks. Generated-only writes validate the canonical repository root and exact `.docgraph` directory, rejecting traversal, absolute paths, alternate-separator bypasses, and symlink escapes. Safe writes allow only `.docgraph/*` (with `generatedOnly`) or approved doc locations (`README.md`, `AGENTS.md`, `docs/**/*.md`); `noOverwrite` protects existing user docs; existing symlink targets are rejected. Writes are atomic via a temporary file in the destination directory with cleanup on failure, and init/sync/review fail when required index or manifest persistence fails rather than reporting success. `isSecretPath` excludes `.env*` (except examples), keys/certificates, credential files, `.ssh`/`.aws`/`.gnupg`/`.kube`. Indexing never writes source files.

## CLI, tools, events, and metrics

- `src/cli.ts`: `init` (idempotent scaffold/index/manifest), `index` (refresh index + manifest), `sync` (`--dry-run`, `--path`, `--review`, `--json`), `status` (`--json`).
- Tools (`src/tools/definitions.ts` holds shared schemas/descriptions) validate initialized state, return concise text, record metrics, and render compact TUI lines.
- Events (`src/events/index.ts`, `src/events/injection.ts`): `session_start` sets a short status; `before_agent_start` appends a minimal constant injection (source-of-truth reminder + tool usage), never full docs/index.
- `src/metrics.ts` records bounded events in `.docgraph/metrics.json` with estimated tokens, latency, cache counts, repeated/recovery read detection, and context injection size. `src/benchmark.ts` / `npm run benchmark` reports estimated retrieval overhead (tool descriptions, injection, full-docs baseline vs progressive/context retrieval) plus search index/retrieval execution evidence using `ceil(chars/4)` estimates, clearly labelled as estimates. `src/index-benchmark.ts` / `npm run benchmark:index` runs repeated synthetic-fixture indexing scenarios (initial, unchanged, single/multiple modifications, first dirty index, repeated dirty working tree, commit transition, post-commit unchanged, deletion, rename, large file) and reports min/median/p95/max timing plus structural and search-index operation counts.

## Testing

`test/` covers security/path/symlink/secret handling and canonical generated-write containment, markdown parsing/link validation, discovery/indexing/incremental metadata and Git-aware cache/large-file streaming/config invalidation/unsupported languages, non-AST source fingerprinting, sync verification states/structural vs semantic/review/changes/deletions/renames/git, persistence failure propagation and atomic-write cleanup, context ranking/budgets/status, lexical tokenization/source-content retrieval/ranking, incremental search-index lifecycle/corruption/persistence failures/exclusions/security, progressive read modes/recovery/errors, init idempotency/protected docs/minimal template, tool/command/event Pi integration, CLI behavior, and metrics/benchmarks. Commands: `npm test`, `npm run check`, `npm run test:types`, `npm run build`.

## Related Documentation

- [AGENTS.md](../AGENTS.md) — AI agent conventions and usage
- [README.md](../README.md) — human entry point
