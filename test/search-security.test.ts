import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

import { buildContext } from "../src/context.ts";
import { loadConfig } from "../src/config.ts";
import { buildIndex, readIndex } from "../src/indexer.ts";
import { initService } from "../src/init.ts";
import { sanitizeSearchContent } from "../src/secret-sanitizer.ts";
import { SEARCH_ANALYZER_VERSION, readSearchIndex } from "../src/search-index.ts";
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

function writeSecretFixture(cwd: string): void {
  writeFiles(cwd, {
    "package.json": JSON.stringify({ name: "secret-fixture", version: "1.0.0" }, null, 2),
    "src/auth-client.ts": [
      `export const paymentGateway = "retry handler";`,
      `const githubToken = "ghp_uniquegithubsecret9876543210";`,
      `const apiSecret = "sk_live_uniquestripesecret98765";`,
      `const password = "uniquedbpasswordvalue";`,
      `// Authorization: Bearer bearertokenvalue1234567890`,
      `// Authorization: Basic dXNlcjpwYXNzd29yZA==`,
      `const url = "https://urluser:urlpasswordvalue@example.com/database?token=urlquerysecretvalue&api_key=urlkeysecretvalue";`,
      `export function authenticate(client) { return client(githubToken); }`,
      "",
    ].join("\n"),
    "config/app.json": JSON.stringify(
      {
        api_key: "jsonsecretvalue",
        serviceName: "billing-service",
        endpoint: "https://example.com/health",
      },
      null,
      2,
    ),
    "config/deploy.yaml": [
      "client_secret: yamlsecretvalue",
      "build_id: 550e8400-e29b-41d4-a716-446655440000",
      "rate_limiting:",
      "  max_requests: 5",
      "",
    ].join("\n"),
    "config/env.toml": [
      "DATABASE_PASSWORD=envsecretvalue",
      "commit_hash = \"0123456789abcdef0123456789abcdef01234567\"",
      "",
    ].join("\n"),
    "src/signing.ts": [
      `export const beforeKeyMarker = "before-private-key";`,
      "export const privateKey = `-----BEGIN RSA PRIVATE KEY-----",
      "privatekeypayloadvalueone",
      "privatekeypayloadvaluetwo",
      "-----END RSA PRIVATE KEY-----`;",
      "export const otherKey = `-----BEGIN OPENSSH PRIVATE KEY-----",
      "opensshpayloadvalue",
      "-----END OPENSSH PRIVATE KEY-----`;",
      `export const afterKeyMarker = "after-private-key";`,
      "",
    ].join("\n"),
    "src/public-config.ts": [
      `export const buildId = "550e8400-e29b-41d4-a716-446655440000";`,
      `export const commitHash = "0123456789abcdef0123456789abcdef01234567";`,
      `export const checksum = "sha256:abcdef0123456789";`,
      `export const secretName = "publicdisplaylabel";`,
      `export const tokenizerName = "simplelexer";`,
      `export const apiKeyHeader = "x-api-key";`,
      `export const ordinarySetting = "ordinaryconfigtoken";`,
      `export function identifierHelper() { return "identifierhelpertoken"; }`,
      "",
    ].join("\n"),
  });
}

test("secret sanitizer preserves line structure and removes recognized credentials", () => {
  const source = [
    'const apiKey = "sensitive-value";',
    'const authorization = "Authorization: Bearer abcdef0123456789";',
    "https://user:passwordvalue@example.com/path?token=querysecret",
    "-----BEGIN EC PRIVATE KEY-----",
    "ec-private-payload",
    "-----END EC PRIVATE KEY-----",
    'const keep = "ordinary-value";',
  ].join("\n");
  const sanitized = sanitizeSearchContent(source);
  assert.equal(sanitized.split("\n").length, source.split("\n").length);
  for (const secret of [
    "sensitive-value",
    "abcdef0123456789",
    "user",
    "passwordvalue",
    "querysecret",
    "ec-private-payload",
    "BEGIN EC PRIVATE KEY",
  ]) {
    assert.equal(sanitized.includes(secret), false, secret);
  }
  assert.match(sanitized, /const apiKey =/);
  assert.match(sanitized, /const keep = "ordinary-value";/);
});

test("search index never persists inline secrets while retaining surrounding identifiers", () => {
  const cwd = makeTempRepo();
  try {
    writeSecretFixture(cwd);
    const originalAuth = readRepoFile(cwd, "src/auth-client.ts");
    const originalSigning = readRepoFile(cwd, "src/signing.ts");
    initService(cwd);

    const raw = readRepoFile(cwd, SEARCH_PATH)!;
    const secrets = [
      "ghp_uniquegithubsecret9876543210",
      "uniquegithubsecret9876543210",
      "sk_live_uniquestripesecret98765",
      "uniquestripesecret98765",
      "uniquedbpasswordvalue",
      "bearertokenvalue1234567890",
      "dXNlcjpwYXNzd29yZA==",
      "urluser",
      "urlpasswordvalue",
      "urlquerysecretvalue",
      "urlkeysecretvalue",
      "jsonsecretvalue",
      "yamlsecretvalue",
      "envsecretvalue",
      "privatekeypayloadvalueone",
      "privatekeypayloadvaluetwo",
      "opensshpayloadvalue",
      "BEGIN RSA PRIVATE KEY",
      "BEGIN OPENSSH PRIVATE KEY",
    ];
    for (const secret of secrets) {
      assert.equal(raw.includes(secret), false, secret);
    }

    const searchIndex = readSearchIndex(cwd, { config: loadConfig(cwd) })!;
    assert.ok(searchIndex);
    for (const fragment of [
      "uniquegithubsecret9876543210",
      "uniquestripesecret98765",
      "uniquedbpasswordvalue",
      "bearertokenvalue1234567890",
      "urlpasswordvalue",
      "jsonsecretvalue",
      "yamlsecretvalue",
      "envsecretvalue",
      "privatekeypayloadvalueone",
      "opensshpayloadvalue",
    ]) {
      assert.equal(searchIndex.terms[fragment], undefined, fragment);
      assert.equal(searchSourceIndex(searchIndex, fragment).empty, true, fragment);
    }

    // Non-sensitive identifiers and false-positive-prone values remain searchable.
    for (const term of [
      "authenticate",
      "payment",
      "gateway",
      "publicdisplaylabel",
      "ordinaryconfigtoken",
      "identifierhelpertoken",
      "simplelexer",
      "550e8400",
    ]) {
      assert.ok(searchIndex.terms[term], term);
    }
    const before = searchSourceIndex(searchIndex, "before private key");
    assert.equal(before.files[0]?.file, "src/signing.ts");
    const after = searchSourceIndex(searchIndex, "after private key");
    assert.equal(after.files[0]?.file, "src/signing.ts");
    const originalLines = originalSigning!.split("\n");
    const afterLine = originalLines.findIndex((l) => l.includes("afterKeyMarker")) + 1;
    assert.ok(
      after.files[0]!.snippets.some(
        (s) => afterLine >= s.startLine && afterLine <= s.endLine,
      ),
      `expected marker line ${afterLine} within snippet range`,
    );

    // Source files are untouched.
    assert.equal(readRepoFile(cwd, "src/auth-client.ts"), originalAuth);
    assert.equal(readRepoFile(cwd, "src/signing.ts"), originalSigning);
  } finally {
    cleanupTemp(cwd);
  }
});

test("normal context retrieval keeps zero source reads even when the search index is rejected", () => {
  const cwd = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    initService(cwd);

    const originalReadFileSync = fs.readFileSync;
    const readPaths: string[] = [];
    fs.readFileSync = ((path: Parameters<typeof fs.readFileSync>[0], ...args: unknown[]) => {
      readPaths.push(String(path));
      return (originalReadFileSync as (...a: unknown[]) => unknown)(path, ...args);
    }) as typeof fs.readFileSync;
    syncBuiltinESMExports();
    try {
      const structural = buildContext(cwd, { query: "LedgerEngine", budget: 1200 });
      assert.equal(structural.search.executed, false);
      assert.equal(structural.search.sourceReads, 0);
      const lexical = buildContext(cwd, {
        query: "How does the application retry a failed payment?",
        budget: 1200,
      });
      assert.equal(lexical.search.executed, true);
      assert.equal(lexical.search.recovered, false);
      assert.equal(lexical.search.sourceReads, 0);
      const repeated = buildContext(cwd, {
        query: "How does the application retry a failed payment?",
        budget: 1200,
      });
      assert.equal(repeated.search.sourceReads, 0);
      const sourceReads = readPaths.filter(
        (p) => p.startsWith(cwd) && !p.startsWith(join(cwd, ".docgraph")),
      );
      assert.deepEqual(sourceReads, []);
    } finally {
      fs.readFileSync = originalReadFileSync;
      syncBuiltinESMExports();
    }

    writeFileSync(join(cwd, SEARCH_PATH), "corrupt");
    const rejected = buildContext(cwd, {
      query: "How does the application retry a failed payment?",
      budget: 1200,
    });
    assert.equal(rejected.search.recovered, false);
    assert.equal(rejected.search.sourceReads, 0);
    assert.equal(rejected.search.empty, true);
    assert.match(rejected.text, /docgraph_sync/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("old analyzer search indexes are rejected, rebuilt sanitized, and never considered valid on failed persistence", () => {
  const cwd = makeTempRepo();
  const originalRename = fs.renameSync;
  try {
    writeSecretFixture(cwd);
    initService(cwd);
    const raw = JSON.parse(readRepoFile(cwd, SEARCH_PATH)!) as {
      analyzerVersion: string;
      terms: Record<string, unknown>;
    };
    raw.analyzerVersion = "1";
    raw.terms["uniquegithubsecret9876543210"] = {
      "src/auth-client.ts": [[2, [1]]],
    };
    writeFileSync(join(cwd, SEARCH_PATH), JSON.stringify(raw));
    assert.equal(readSearchIndex(cwd, { config: loadConfig(cwd) }), null);

    const rebuilt = buildIndex(cwd, { write: true });
    assert.ok(rebuilt.stats.search.filesIndexed > 0);
    const fixedRaw = readRepoFile(cwd, SEARCH_PATH)!;
    assert.equal(fixedRaw.includes("uniquegithubsecret9876543210"), false);
    const fixed = readSearchIndex(cwd, { config: loadConfig(cwd) })!;
    assert.equal(fixed.analyzerVersion, SEARCH_ANALYZER_VERSION);

    // Simulate an unsanitized old index and a failed persistence attempt.
    const stale = JSON.parse(fixedRaw) as {
      analyzerVersion: string;
      terms: Record<string, unknown>;
    };
    stale.analyzerVersion = "1";
    stale.terms["uniquegithubsecret9876543210"] = {
      "src/auth-client.ts": [[2, [1]]],
    };
    writeFileSync(join(cwd, SEARCH_PATH), JSON.stringify(stale));

    const renameWithSearchFailure: typeof fs.renameSync = (src, dest) => {
      if (String(dest).endsWith(join(".docgraph", "search-index.json"))) {
        throw new Error("injected search persistence failure");
      }
      return originalRename(src, dest);
    };
    fs.renameSync = renameWithSearchFailure;
    syncBuiltinESMExports();
    try {
      assert.throws(() => syncService(cwd), /search-index/i);
    } finally {
      fs.renameSync = originalRename;
      syncBuiltinESMExports();
    }
    // The old index still exists on disk but is never trusted.
    assert.equal(readSearchIndex(cwd, { config: loadConfig(cwd) }), null);
    const result = buildContext(cwd, { query: "uniquegithubsecret9876543210", budget: 1000 });
    assert.equal(result.search.recovered, false);
    assert.equal(result.search.sourceReads, 0);
    assert.equal(result.search.empty, true);
    assert.doesNotMatch(result.text, /src\/auth-client\.ts/);
    const index = readIndex(cwd);
    assert.ok(index);
  } finally {
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
    cleanupTemp(cwd);
  }
});
