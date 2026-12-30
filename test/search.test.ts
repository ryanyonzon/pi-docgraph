import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { benchmarkRepository } from "../src/benchmark.ts";
import { buildContext } from "../src/context.ts";
import { loadConfig } from "../src/config.ts";
import { buildIndex, readIndex } from "../src/indexer.ts";
import { initService } from "../src/init.ts";
import { readSearchIndex } from "../src/search-index.ts";
import { searchSourceIndex } from "../src/search-query.ts";
import { tokenizeQuery, tokenizeSourceLine } from "../src/search-text.ts";
import {
  cleanupTemp,
  makeTempRepo,
  readRepoFile,
  writeFiles,
  writeSearchFixture,
} from "./helpers.ts";

test("lexical tokenization splits naming conventions, acronyms and preserves negation terms", () => {
  for (const form of [
    "paymentRetryHandler",
    "PaymentRetryHandler",
    "payment_retry_handler",
    "payment-retry-handler",
  ]) {
    assert.deepEqual(tokenizeQuery(form), ["payment", "retry", "handler"], form);
  }
  assert.deepEqual(tokenizeQuery("HTTPStatusHandler"), ["http", "status", "handler"]);
  assert.deepEqual(tokenizeQuery("How does the application retry a failed payment?"), [
    "application",
    "retry",
    "failed",
    "payment",
  ]);
  assert.deepEqual(tokenizeQuery("the of and"), []);
  const negation = tokenizeQuery("retry without fallback and never skip only except not no");
  for (const required of ["retry", "without", "fallback", "never", "only", "except", "not", "no"]) {
    assert.ok(negation.includes(required), required);
  }
  assert.deepEqual(tokenizeSourceLine("HTTPStatusHandler: payment_retry-handler"), [
    "http",
    "status",
    "handler",
    "payment",
    "retry",
    "handler",
  ]);
});

test("context discovers source-content implementation and exact line ranges without filename or symbol terms", () => {
  const cwd = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    initService(cwd);

    const result = buildContext(cwd, {
      query: "How does the application retry a failed payment?",
      budget: 1500,
    });
    assert.equal(result.search.executed, true);
    assert.equal(result.search.empty, false);
    assert.equal(result.search.sourceReads, 0);
    assert.match(result.text, /Relevant implementation:/);
    assert.match(result.text, /src\/ledger\/engine\.ts/);
    assert.match(result.text, /Lines: 2-9/);
    assert.match(result.text, /Match: source-content/);
    assert.match(result.text, /Symbol: LedgerEngine\.run\(\)/);
    assert.match(result.text, /Reason: .*matched .*retry.*payment/);
    // Structural-only unrelated file containing just "payment" is filtered.
    assert.doesNotMatch(result.text, /src\/reports\/summary\.ts/);

    const match = result.matches.find((m) => m.file === "src/ledger/engine.ts");
    assert.ok(match?.source?.length);
    assert.equal(match!.source![0]!.matchType, "source-content");
    assert.ok(match!.source![0]!.startLine <= 3);
    assert.ok(match!.source![0]!.endLine >= 8);

    const session = buildContext(cwd, { query: "session expiration cleanup", budget: 1000 });
    assert.match(session.text, /db\/migrations\/001_sessions\.sql/);

    const limits = buildContext(cwd, { query: "rate limiting", budget: 1000 });
    assert.match(limits.text, /config\/limits\.yaml/);

    const rollback = buildContext(cwd, { query: "database transaction rollback", budget: 1000 });
    assert.match(rollback.text, /src\/storage\/client\.ts/);

    const mail = buildContext(cwd, { query: "failed email notification handling", budget: 1000 });
    assert.match(mail.text, /src\/workers\/mailer\.ts/);

    // Extract-only text files remain out of the structural AST index.
    assert.equal(readIndex(cwd)!.files["db/migrations/001_sessions.sql"], undefined);
    assert.equal(readIndex(cwd)!.files["config/limits.yaml"], undefined);
  } finally {
    cleanupTemp(cwd);
  }
});

test("context skips source search for exact structural matches and handles empty results", () => {
  const cwd = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    initService(cwd);

    const exact = buildContext(cwd, { query: "LedgerEngine", budget: 1500 });
    assert.equal(exact.search.executed, false);
    assert.equal(exact.search.reason, "exact structural match");
    assert.match(exact.text, /src\/ledger\/engine\.ts/);

    const none = buildContext(cwd, { query: "zzzzunmatched", budget: 500 });
    assert.equal(none.search.executed, true);
    assert.equal(none.search.empty, true);
    assert.match(none.text, /No indexed matches/);
    assert.match(none.text, /Source-content search found no sufficiently relevant lexical matches/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("source-content ranking prioritizes exact phrase and identifier matches and is deterministic", () => {
  const cwd = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    const projectIndex = buildIndex(cwd, { write: true });
    const searchIndex = readSearchIndex(cwd, { config: loadConfig(cwd) });
    assert.ok(searchIndex);

    const identifier = searchSourceIndex(searchIndex!, "alphaBetaGamma", {
      projectIndex,
    });
    assert.equal(identifier.files[0]?.file, "src/lexical/phrase.ts");
    assert.equal(identifier.files[0]?.exactPhrase, true);
    assert.equal(identifier.files[0]?.exactIdentifier, true);

    const phrase = searchSourceIndex(searchIndex!, "alpha beta gamma", {
      projectIndex,
    });
    assert.equal(phrase.files[0]?.file, "src/lexical/phrase.ts");
    assert.ok(
      (phrase.files[0]?.score ?? 0) > (phrase.files[1]?.score ?? 0),
    );

    const behavior = searchSourceIndex(
      searchIndex!,
      "How does the application retry a failed payment?",
      { projectIndex },
    );
    assert.equal(behavior.files[0]?.file, "src/ledger/engine.ts");
    assert.equal(
      behavior.files.some((f) => f.file === "src/reports/summary.ts"),
      false,
    );
    for (const file of behavior.files) {
      for (let i = 1; i < file.snippets.length; i++) {
        assert.ok(
          file.snippets[i]!.startLine > file.snippets[i - 1]!.endLine,
          "snippets must not overlap",
        );
      }
    }

    const a = searchSourceIndex(searchIndex!, "retry failed payment", { projectIndex });
    const b = searchSourceIndex(searchIndex!, "retry failed payment", { projectIndex });
    assert.deepEqual(a.files, b.files);
    assert.ok(a.terms.length > 0);
  } finally {
    cleanupTemp(cwd);
  }
});

test("search index excludes secrets, binary content, symlink aliases, ignored files and generated metadata", () => {
  const cwd = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    symlinkSync("../.env", join(cwd, "src", "env-alias.ts"));
    mkdirSync(join(cwd, "assets"), { recursive: true });
    writeFiles(cwd, {
      "src/binary.ts": 'export const hidden = "payment retry";\0\n',
      "assets/logo.png": "payment retry binary-extension\n",
    });
    initService(cwd);

    const raw = readRepoFile(cwd, ".docgraph/search-index.json");
    assert.ok(raw);
    for (const secret of [
      "so-secret-never-index",
      "never-index-this",
      "ignored-never-index",
    ]) {
      assert.equal(raw!.includes(secret), false, secret);
    }
    for (const excluded of [
      ".env",
      "secrets/token.ts",
      "ignored/generated.ts",
      "src/env-alias.ts",
      "src/binary.ts",
      "assets/logo.png",
      ".docgraph/index.json",
    ]) {
      assert.equal(raw!.includes(excluded), false, excluded);
    }

    const searchIndex = readSearchIndex(cwd, { config: loadConfig(cwd) })!;
    assert.equal(searchIndex.files["src/ledger/engine.ts"] !== undefined, true);
    const secretQuery = searchSourceIndex(searchIndex, "so secret never index");
    assert.equal(secretQuery.empty, true);
  } finally {
    cleanupTemp(cwd);
  }
});

test("benchmark reports search indexing stats and lexical retrieval evidence", () => {
  const cwd = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    initService(cwd);
    const result = benchmarkRepository(cwd, {
      queries: ["How does the application retry a failed payment?"],
    });
    assert.ok(result.index.search.totalFiles > 0);
    assert.ok(result.index.search.totalTerms > 0);
    const query = result.retrieval.contextQueries[0]!;
    assert.equal(query.search.executed, true);
    assert.ok(query.search.returnedFiles > 0);
    assert.equal(query.search.sourceReads, 0);
    assert.ok(query.latencyMs >= 0);
  } finally {
    cleanupTemp(cwd);
  }
});
