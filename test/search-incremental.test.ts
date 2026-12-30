import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { buildContext } from "../src/context.ts";
import { loadConfig } from "../src/config.ts";
import { benchmarkSyntheticIndexing } from "../src/index-benchmark.ts";
import { buildIndex, readIndex, readSearchIndex } from "../src/indexer.ts";
import { initService } from "../src/init.ts";
import { SEARCH_ANALYZER_VERSION } from "../src/search-index.ts";
import { searchSourceIndex } from "../src/search-query.ts";
import { syncService } from "../src/sync.ts";
import {
  cleanupTemp,
  makeTempRepo,
  readRepoFile,
  writeFiles,
  writeSearchFixture,
} from "./helpers.ts";

const SEARCH_PATH = ".docgraph/search-index.json";

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function initGit(cwd: string): void {
  git(cwd, ["init"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Test"]);
}

function readSearch(cwd: string) {
  return readSearchIndex(cwd, { config: loadConfig(cwd) });
}

test("search index incrementally reuses, modifies, deletes and renames postings", () => {
  const cwd = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    const first = initService(cwd);
    const firstSearch = first.index.stats.search;
    assert.ok(firstSearch.filesIndexed > 0);
    assert.equal(firstSearch.filesReused, 0);
    assert.ok(firstSearch.totalFiles >= 9);
    assert.ok(firstSearch.totalTerms > 0);
    assert.equal(firstSearch.indexReads, 0);

    let searchIndex = readSearch(cwd)!;
    assert.ok(searchIndex.files["src/ledger/engine.ts"]);
    assert.ok(searchIndex.files["db/migrations/001_sessions.sql"]);
    assert.ok(searchIndex.files["config/limits.yaml"]);

    const unchanged = buildIndex(cwd, { write: true });
    assert.equal(unchanged.stats.filesRead, 0);
    assert.equal(unchanged.stats.search.filesIndexed, 0);
    assert.equal(unchanged.stats.search.filesReused, unchanged.stats.search.searchableFiles);
    assert.equal(unchanged.stats.search.bytesProcessed, 0);
    assert.equal(unchanged.stats.search.indexReads, 1);
    assert.equal(unchanged.stats.search.cacheHits, unchanged.stats.search.filesReused);
    assert.ok(unchanged.stats.search.totalTerms > 0);

    // Modify a search-only SQL file: only its postings change.
    writeFiles(cwd, {
      "db/migrations/001_sessions.sql": `-- session revocation token sweep\nDELETE FROM sessions WHERE revoked = true;\n`,
    });
    const afterSql = buildIndex(cwd, { write: true });
    assert.equal(afterSql.stats.filesRead, 0);
    assert.equal(afterSql.stats.search.filesIndexed, 1);
    assert.ok(afterSql.stats.search.bytesProcessed > 0);
    searchIndex = readSearch(cwd)!;
    assert.equal(searchIndex.terms.expiration, undefined);
    assert.equal(searchIndex.terms.cleanup, undefined);
    assert.ok(searchIndex.terms.revocation?.["db/migrations/001_sessions.sql"]);
    assert.equal(searchIndex.terms.revocation?.["db/migrations/001_sessions.sql"]?.[0]?.[0], 1);

    // Modify an indexed source file: old unique term is replaced.
    writeFiles(cwd, {
      "src/ledger/engine.ts": `export class LedgerEngine {\n  run(amount: number) {\n    // Refund reversed transaction.\n    return amount;\n  }\n}\n`,
    });
    const afterSource = buildIndex(cwd, { write: true });
    assert.equal(afterSource.stats.filesRead, 1);
    assert.equal(afterSource.stats.search.filesIndexed, 1);
    searchIndex = readSearch(cwd)!;
    assert.equal(searchIndex.terms.gateway, undefined);
    assert.ok(searchIndex.terms.refund?.["src/ledger/engine.ts"]);

    // Delete a file: stale path and postings are removed.
    rmSync(join(cwd, "src/lexical/phrase.ts"));
    const afterDelete = buildIndex(cwd, { write: true });
    assert.ok(afterDelete.stats.search.filesRemoved >= 1);
    searchIndex = readSearch(cwd)!;
    assert.equal(searchIndex.files["src/lexical/phrase.ts"], undefined);
    assert.equal(searchIndex.terms.alpha?.["src/lexical/phrase.ts"], undefined);

    // Rename a file: old path removed, destination indexed.
    renameSync(
      join(cwd, "src/reports/summary.ts"),
      join(cwd, "src/reports/overview.ts"),
    );
    const afterRename = buildIndex(cwd, { write: true });
    assert.ok(afterRename.stats.search.filesIndexed >= 1);
    assert.ok(afterRename.stats.search.filesRemoved >= 1);
    searchIndex = readSearch(cwd)!;
    assert.equal(searchIndex.files["src/reports/summary.ts"], undefined);
    assert.ok(searchIndex.files["src/reports/overview.ts"]);
    assert.equal(searchIndex.terms.payment?.["src/reports/summary.ts"], undefined);
    assert.ok(searchIndex.terms.payment?.["src/reports/overview.ts"]);
  } finally {
    cleanupTemp(cwd);
  }
});

test("search index recovers from corruption and version mismatches; context recovers safely", () => {
  const cwd = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    initService(cwd);

    writeFileSync(join(cwd, SEARCH_PATH), "{not valid json");
    assert.equal(readSearch(cwd), null);
    const recoveredBuild = buildIndex(cwd, { write: true });
    assert.ok(recoveredBuild.stats.search.filesIndexed > 0);
    assert.ok(readSearch(cwd));

    const parsed = JSON.parse(readFileSync(join(cwd, SEARCH_PATH), "utf-8"));
    parsed.analyzerVersion = "stale-analyzer";
    writeFileSync(join(cwd, SEARCH_PATH), JSON.stringify(parsed));
    assert.equal(readSearch(cwd), null);
    const afterAnalyzer = buildIndex(cwd, { write: true });
    assert.ok(afterAnalyzer.stats.search.filesIndexed > 0);
    const fixed = readSearch(cwd)!;
    assert.equal(fixed.analyzerVersion, SEARCH_ANALYZER_VERSION);

    parsed.analyzerVersion = fixed.analyzerVersion;
    parsed.version = 999;
    writeFileSync(join(cwd, SEARCH_PATH), JSON.stringify(parsed));
    assert.equal(readSearch(cwd), null);
    const afterSchema = buildIndex(cwd, { write: true });
    assert.ok(afterSchema.stats.search.filesIndexed > 0);
    assert.ok(readSearch(cwd));

    // Context rejects a corrupt search index without scanning source content;
    // sync repairs the persisted file for subsequent retrieval.
    writeFileSync(join(cwd, SEARCH_PATH), "corrupt");
    const contextResult = buildContext(cwd, {
      query: "How does the application retry a failed payment?",
      budget: 1200,
    });
    assert.equal(contextResult.search.executed, true);
    assert.equal(contextResult.search.recovered, false);
    assert.equal(contextResult.search.sourceReads, 0);
    assert.equal(contextResult.search.empty, true);
    assert.match(contextResult.text, /docgraph_sync/);
    syncService(cwd);
    assert.ok(readSearch(cwd));
  } finally {
    cleanupTemp(cwd);
  }
});

test("search index persistence failures are reported and do not mark the project index current", () => {
  const initFailure = makeTempRepo();
  try {
    writeSearchFixture(initFailure);
    mkdirSync(join(initFailure, ".docgraph", "search-index.json"), { recursive: true });
    assert.throws(() => initService(initFailure), /search-i?ndex/i);
    assert.equal(existsSync(join(initFailure, ".docgraph", "index.json")), false);
  } finally {
    cleanupTemp(initFailure);
  }

  const syncFailure = makeTempRepo();
  try {
    writeSearchFixture(syncFailure);
    initService(syncFailure);
    const beforeIndex = readRepoFile(syncFailure, ".docgraph/index.json")!;
    rmSync(join(syncFailure, SEARCH_PATH));
    mkdirSync(join(syncFailure, SEARCH_PATH), { recursive: true });
    writeFiles(syncFailure, {
      "src/ledger/engine.ts": `export class LedgerEngine {\n  run() {\n    return "changed implementation";\n  }\n}\n`,
    });
    assert.throws(() => syncService(syncFailure), /search-index/i);
    assert.equal(readRepoFile(syncFailure, ".docgraph/index.json"), beforeIndex);
  } finally {
    cleanupTemp(syncFailure);
  }
});

test("search config exclusions and analysis limits invalidate or skip search entries", () => {
  const cwd = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    initService(cwd);
    assert.ok(readSearch(cwd)!.files["src/ledger/engine.ts"]);

    writeFiles(cwd, {
      ".docgraph/config.json": JSON.stringify({
        version: 1,
        context: { defaultBudget: 1200, maximumBudget: 4000 },
        exclude: ["src/ledger/"],
        indexing: { maxAnalysisBytes: 512_000 },
      }),
    });
    const afterExclude = buildIndex(cwd, { write: true });
    assert.ok(afterExclude.stats.search.filesIndexed > 0);
    const excluded = readSearch(cwd)!;
    assert.equal(excluded.files["src/ledger/engine.ts"], undefined);
    assert.equal(excluded.terms.gateway, undefined);
    assert.equal(searchSourceIndex(excluded, "retry failed payment").empty, true);
  } finally {
    cleanupTemp(cwd);
  }

  const limits = makeTempRepo();
  try {
    writeFiles(limits, {
      ".docgraph/config.json": JSON.stringify({
        version: 1,
        context: { defaultBudget: 1200, maximumBudget: 4000 },
        exclude: [],
        indexing: { maxAnalysisBytes: 180 },
      }),
      "package.json": JSON.stringify({ name: "limits-fixture" }),
      "src/small.ts": "export const small = 'smalltoken';\n",
      "src/large.ts": "export const large = 'largetoken';\n" + "// filler\n".repeat(80),
      "db/big.sql": "-- bigsearchtoken\n" + "SELECT 1;\n".repeat(80),
    });
    const built = initService(limits);
    assert.ok(built.index.stats.search.filesSkipped >= 1);
    const searchIndex = readSearch(limits)!;
    assert.equal(searchIndex.files["src/large.ts"], undefined);
    assert.equal(searchIndex.files["db/big.sql"], undefined);
    assert.equal(searchIndex.skipped["src/large.ts"]?.reason, "size");
    assert.equal(searchIndex.skipped["db/big.sql"]?.reason, "size");
    assert.equal(searchIndex.terms.largetoken, undefined);
    assert.equal(searchIndex.terms.bigsearchtoken, undefined);
    assert.ok(searchIndex.files["src/small.ts"]);
    // Structural fingerprinting still tracks large indexed files.
    const index = readIndex(limits)!;
    assert.ok(index.files["src/large.ts"]?.hash);
    assert.equal(index.files["src/large.ts"]!.symbols.length, 0);
  } finally {
    cleanupTemp(limits);
  }
});

test("search index uses Git revision changes and detects changes to tracked files", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "search-git-fixture" }),
      "src/app.ts": `export const marker = "oldsearchtoken";\n`,
      "src/other.ts": `export const other = "stablesearchtoken";\n`,
    });
    initGit(cwd);
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-m", "initial"]);
    const first = buildIndex(cwd, { write: true });
    assert.ok(readSearch(cwd)!.terms.oldsearchtoken?.["src/app.ts"]);
    const searchable = first.stats.search.searchableFiles;

    writeFileSync(join(cwd, "src/app.ts"), `export const marker = "newsearchtoken";\n`);
    git(cwd, ["add", "src/app.ts"]);
    git(cwd, ["commit", "-m", "update app"]);
    const second = buildIndex(cwd, { write: true });
    assert.equal(second.stats.search.filesIndexed, 1);
    assert.equal(second.stats.search.filesReused, searchable - 1);
    const searchIndex = readSearch(cwd)!;
    assert.equal(searchIndex.terms.oldsearchtoken, undefined);
    assert.ok(searchIndex.terms.newsearchtoken?.["src/app.ts"]);
    assert.ok(searchIndex.terms.stablesearchtoken?.["src/other.ts"]);

    const unchanged = buildIndex(cwd, { write: true });
    assert.equal(unchanged.stats.search.filesIndexed, 0);
    assert.equal(unchanged.stats.search.bytesProcessed, 0);
  } finally {
    cleanupTemp(cwd);
  }
});

test("synthetic indexing benchmark reports incremental search operations", () => {
  const report = benchmarkSyntheticIndexing({ files: 24, iterations: 1, warmup: 0 });
  const byName = new Map(report.scenarios.map((s) => [s.name, s]));
  const initial = byName.get("initial")!;
  assert.ok(initial.operations.searchFilesIndexed > 0);
  assert.ok(initial.operations.searchBytesProcessed > 0);
  const unchanged = byName.get("unchanged")!;
  assert.equal(unchanged.operations.searchFilesIndexed, 0);
  assert.equal(unchanged.operations.searchBytesProcessed, 0);
  assert.ok(unchanged.operations.searchFilesReused > 0);
  assert.equal(unchanged.operations.searchIndexReads, 1);
  const deletion = byName.get("deletion")!;
  assert.ok(deletion.operations.searchFilesRemoved >= 1);
  const rename = byName.get("rename")!;
  assert.ok(rename.operations.searchFilesIndexed >= 1);
});
