import { test } from "node:test";
import assert from "node:assert/strict";

import { buildContext, tokenizeQuery } from "../src/context.ts";
import { initService } from "../src/init.ts";
import { reviewService, syncService } from "../src/sync.ts";
import { estimateTokens } from "../src/tokens.ts";
import { makeTempRepo, cleanupTemp, writeAuthFixture, writeFiles } from "./helpers.ts";

function setup() {
  const cwd = makeTempRepo();
  writeAuthFixture(cwd);
  initService(cwd);
  return cwd;
}

test("tokenizeQuery extracts meaningful lowercase terms", () => {
  assert.deepEqual(tokenizeQuery("How does authentication work?"), ["authentication"]);
  assert.deepEqual(tokenizeQuery("AuthService JWT_SECRET"), ["auth", "service", "jwt", "secret"]);
  assert.deepEqual(tokenizeQuery("the of and"), []);
});

test("context retrieves exact indexed files, symbols, docs, tests and status", () => {
  const cwd = setup();
  try {
    const result = buildContext(cwd, { query: "How does authentication work?", budget: 1500 });
    assert.match(result.text, /AUTHENTICATION/);
    assert.match(result.text, /src\/auth\/auth\.service\.ts/);
    assert.match(result.text, /src\/auth\/auth\.controller\.ts/);
    assert.match(result.text, /AuthService/);
    assert.match(result.text, /AuthController/);
    assert.match(result.text, /docs\/OVERVIEW\.md#authentication/);
    assert.match(result.text, /\[unverified\]/);
    assert.match(result.text, /\(explicit\)/);
    assert.match(result.text, /src\/auth\/auth\.service\.test\.ts/);
    assert.match(result.text, /POST \/auth\/login/);
    assert.equal(result.estimatedTokens, estimateTokens(result.text));
    // Only existing paths are returned.
    assert.doesNotMatch(result.text, /src\/does-not-exist/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("context marks stale documentation and reports reasons", () => {
  const cwd = setup();
  try {
    reviewService(cwd, ["docs/OVERVIEW.md"]);
    writeFiles(cwd, {
      "src/auth/auth.service.ts": "export class AuthService { changed = true; }\n",
    });
    syncService(cwd);
    const result = buildContext(cwd, { query: "authentication", budget: 1500 });
    assert.match(result.text, /\[needs-review\]/);
    assert.match(result.text, /auth\.service\.ts changed/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("context ranks exact symbol/path matches above generic matches", () => {
  const cwd = setup();
  try {
    const symbolQuery = buildContext(cwd, { query: "AuthService", budget: 1500 });
    const firstFileLine = symbolQuery.matches[0]?.file;
    assert.equal(firstFileLine, "src/auth/auth.service.ts");

    const routeQuery = buildContext(cwd, { query: "POST /auth/login", budget: 1500 });
    assert.match(routeQuery.text, /POST \/auth\/login/);
    assert.match(routeQuery.text, /src\/auth\/routes\.ts/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("context respects token budget and reports omitted items with recovery", () => {
  const cwd = setup();
  try {
    const full = buildContext(cwd, { query: "authentication", budget: 4000 });
    const tight = buildContext(cwd, { query: "authentication", budget: 180 });
    assert.ok(tight.estimatedTokens <= full.estimatedTokens);
    assert.equal(tight.budget, 180);
    assert.equal(tight.truncated, true);
    assert.ok(tight.omitted > 0);
    assert.match(tight.text, /Omitted \d+ lower-ranked item/);
    assert.match(tight.text, /docgraph_read/);
    assert.match(tight.text, /estimate/i);
  } finally {
    cleanupTemp(cwd);
  }
});

test("context clamps budgets to configured maximum and handles missing matches", () => {
  const cwd = setup();
  try {
    const clamped = buildContext(cwd, { query: "authentication", budget: 999999 });
    assert.equal(clamped.budget, 4000);

    const none = buildContext(cwd, { query: "zzzznonexistent", budget: 500 });
    assert.match(none.text, /No indexed matches/);
    const empty = buildContext(cwd, { query: "   ", budget: 500 });
    assert.match(empty.text, /Provide a query/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("context works within budget on a larger generated repo and stays deterministic", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    const files: Record<string, string> = {};
    for (let i = 0; i < 30; i++) {
      files[`src/features/feature${i}.ts`] = `export function feature${i}Handler() { return process.env.FEATURE_${i}; }\n`;
    }
    writeFiles(cwd, files);
    initService(cwd);
    const a = buildContext(cwd, { query: "feature12 handler", budget: 300 });
    const b = buildContext(cwd, { query: "feature12 handler", budget: 300 });
    assert.equal(a.text, b.text);
    assert.ok(a.estimatedTokens <= 300 + 120); // small omission footer allowance
    assert.match(a.text, /feature12/);
  } finally {
    cleanupTemp(cwd);
  }
});
