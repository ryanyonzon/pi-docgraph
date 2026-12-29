import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

import { initService } from "../src/init.ts";
import { readDocument } from "../src/read.ts";
import { reviewService, syncService } from "../src/sync.ts";
import { makeTempRepo, cleanupTemp, writeAuthFixture, writeFiles } from "./helpers.ts";

function setup() {
  const cwd = makeTempRepo();
  writeAuthFixture(cwd);
  initService(cwd);
  return cwd;
}

test("read summary returns metadata, state and headings without full body", () => {
  const cwd = setup();
  try {
    const res = readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "summary" });
    assert.equal(res.error, undefined);
    assert.match(res.text, /docs\/OVERVIEW\.md — summary \[unverified\]/);
    assert.match(res.text, /Purpose: Explain authentication implementation/);
    assert.match(res.text, /Authentication/);
    assert.doesNotMatch(res.text, /delegate to the AuthService/);
    assert.ok(res.estimatedTokens < 200);
  } finally {
    cleanupTemp(cwd);
  }
});

test("read headings returns document structure and slugs", () => {
  const cwd = setup();
  try {
    const res = readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "headings" });
    assert.match(res.text, /Auth Overview/);
    assert.match(res.text, /slug: authentication/);
    assert.match(res.text, /slug: data-models/);
    assert.match(res.text, /mode="section"/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("read section returns exact requested section only", () => {
  const cwd = setup();
  try {
    const res = readDocument(cwd, {
      path: "docs/OVERVIEW.md",
      mode: "section",
      section: "Authentication",
    });
    assert.match(res.text, /## Authentication/);
    assert.match(res.text, /POST \/auth\/login/);
    assert.match(res.text, /delegate to the AuthService/);
    assert.doesNotMatch(res.text, /User records are defined/);
    assert.match(res.text, /mode="full"/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("read relevant ranks sections by query and reports omissions within budget", () => {
  const cwd = setup();
  try {
    const res = readDocument(cwd, {
      path: "docs/OVERVIEW.md",
      mode: "relevant",
      query: "authentication login",
      budget: 500,
    });
    assert.match(res.text, /## Authentication/);
    assert.ok(res.text.indexOf("## Authentication") < (res.text.indexOf("## Data Models") === -1 ? Infinity : res.text.indexOf("## Data Models")));

    const tight = readDocument(cwd, {
      path: "docs/OVERVIEW.md",
      mode: "relevant",
      query: "authentication",
      budget: 80,
    });
    assert.equal(tight.truncated, true);
    assert.match(tight.text, /mode="section"/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("read full returns exact complete original content", () => {
  const cwd = setup();
  try {
    const res = readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "full" });
    const original = readFileSync(`${cwd}/docs/OVERVIEW.md`, "utf-8");
    assert.equal(res.text, original);
    assert.equal(res.truncated, false);
  } finally {
    cleanupTemp(cwd);
  }
});

test("read errors are concise and safe", () => {
  const cwd = setup();
  try {
    const missing = readDocument(cwd, { path: "docs/NOPE.md", mode: "summary" });
    assert.equal(missing.error, "not_found");
    assert.match(missing.text, /not found/i);

    const traversal = readDocument(cwd, { path: "../outside.md", mode: "summary" });
    assert.equal(traversal.error, "invalid_path");

    const source = readDocument(cwd, { path: "src/auth/auth.service.ts", mode: "full" });
    assert.equal(source.error, "invalid_path");
    assert.match(source.text, /documentation files only/);

    const secret = readDocument(cwd, { path: ".env", mode: "full" });
    assert.equal(secret.error, "invalid_path");

    const badMode = readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "nope" });
    assert.equal(badMode.error, "invalid_mode");

    const noSection = readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "section" });
    assert.equal(noSection.error, "section_required");

    const missingSection = readDocument(cwd, {
      path: "docs/OVERVIEW.md",
      mode: "section",
      section: "Nope",
    });
    assert.equal(missingSection.error, "section_not_found");
    assert.match(missingSection.text, /Available:/);

    const noQuery = readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "relevant" });
    assert.equal(noQuery.error, "query_required");
  } finally {
    cleanupTemp(cwd);
  }
});

test("read reports live verification state and keeps sections over budget intact", () => {
  const cwd = setup();
  try {
    reviewService(cwd, ["docs/OVERVIEW.md"]);
    const verified = readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "summary" });
    assert.match(verified.text, /\[verified\]/);

    writeFiles(cwd, {
      "src/auth/auth.service.ts": "export class AuthService { other = true; }\n",
    });
    syncService(cwd);
    const stale = readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "summary" });
    assert.match(stale.text, /\[needs-review\]/);

    const longDoc = `# Long\n\n## Section\n\n${"line of exact detail\n".repeat(200)}`;
    writeFiles(cwd, { "docs/LONG.md": longDoc });
    initService(cwd);
    const section = readDocument(cwd, {
      path: "docs/LONG.md",
      mode: "section",
      section: "Section",
      budget: 50,
    });
    assert.match(section.text, /line of exact detail/);
    assert.match(section.text, /returned in full to preserve accuracy/);
    assert.equal(section.truncated, false);
  } finally {
    cleanupTemp(cwd);
  }
});
