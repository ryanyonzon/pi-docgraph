import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { initService } from "../src/init.ts";
import { loadConfig } from "../src/config.ts";
import { loadManifest } from "../src/documents.ts";
import { validateLinks } from "../src/markdown.ts";
import { readRepoFile, makeTempRepo, cleanupTemp, writeFiles, writeAuthFixture } from "./helpers.ts";

test("init creates minimal structure, no tickets/roadmap/backlog/SPEC templates", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "src/index.ts": "export function main() { return 1; }\n",
      "package.json": JSON.stringify({ name: "fresh-project", scripts: { test: "vitest" } }),
    });
    const result = initService(cwd);
    assert.deepEqual(result.created.sort(), ["AGENTS.md", "README.md", "docs/OVERVIEW.md"]);
    for (const forbidden of [
      "docs/tickets",
      "docs/BACKLOG.md",
      "docs/ROADMAP.md",
      "docs/SPEC.md",
      "docs/API.md",
      "docs/DESIGN.md",
      "docs/ARCHITECTURE.md",
    ]) {
      assert.equal(existsSync(join(cwd, forbidden)), false, `${forbidden} must not exist`);
    }
    assert.ok(existsSync(join(cwd, ".docgraph/index.json")));
    assert.ok(existsSync(join(cwd, ".docgraph/manifest.json")));
    assert.ok(existsSync(join(cwd, ".docgraph/config.json")));

    const readme = readRepoFile(cwd, "README.md")!;
    assert.match(readme, /^# fresh-project/);
    assert.match(readme, /docs\/OVERVIEW\.md/);
    assert.doesNotMatch(readme, /TODO/);
    const overview = readRepoFile(cwd, "docs/OVERVIEW.md")!;
    assert.match(overview, /Main|index\.ts/);
    assert.match(overview, /> \*\*Sources:\*\*/);
    assert.doesNotMatch(overview, /TODO/);
    for (const path of ["README.md", "AGENTS.md", "docs/OVERVIEW.md"]) {
      const raw = readRepoFile(cwd, path)!;
      assert.deepEqual(validateLinks(raw, path, cwd).broken, [], `${path} links must resolve`);
    }
    const config = loadConfig(cwd);
    assert.equal(config.context.defaultBudget, 1200);
    assert.equal(config.context.maximumBudget, 4000);
  } finally {
    cleanupTemp(cwd);
  }
});

test("init never overwrites existing user-authored docs and preserves config", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    mkdirSync(join(cwd, ".docgraph"), { recursive: true });
    writeFileSync(
      join(cwd, ".docgraph/config.json"),
      JSON.stringify({ version: 1, context: { defaultBudget: 700, maximumBudget: 2000 }, exclude: ["custom/"] }),
    );
    initService(cwd);
    assert.match(readRepoFile(cwd, "README.md")!, /Human onboarding for auth fixture/);
    assert.match(readRepoFile(cwd, "docs/OVERVIEW.md")!, /Authentication routes live/);
    const config = loadConfig(cwd);
    assert.equal(config.context.defaultBudget, 700);
    assert.equal(config.context.maximumBudget, 2000);
    assert.deepEqual(config.exclude, ["custom/"]);
  } finally {
    cleanupTemp(cwd);
  }
});

test("init is idempotent and returns empty created list on re-run", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    const first = initService(cwd);
    const second = initService(cwd);
    assert.equal(first.created.length, 0);
    assert.equal(second.created.length, 0);
    assert.equal(readRepoFile(cwd, "README.md")!.split("# Auth Fixture").length, 2);
    assert.equal(Object.keys(loadManifest(cwd)!.documents).length, first.docsCount);
  } finally {
    cleanupTemp(cwd);
  }
});

test("init refuses to write docs through a symlinked docs directory", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, { "src/a.ts": "export const a = 1;\n" });
    symlinkSync("src", join(cwd, "docs"));
    const result = initService(cwd);
    assert.equal(result.created.includes("docs/OVERVIEW.md"), false);
    assert.equal(existsSync(join(cwd, "src", "OVERVIEW.md")), false);
    assert.equal(result.created.includes("README.md"), true);
    assert.equal(result.created.includes("AGENTS.md"), true);
  } finally {
    cleanupTemp(cwd);
  }
});

test("init on blank repo creates README and AGENTS but no speculative OVERVIEW", () => {
  const cwd = makeTempRepo();
  try {
    const result = initService(cwd, { projectName: "Blank Project" });
    assert.deepEqual(result.created.sort(), ["AGENTS.md", "README.md"]);
    assert.equal(existsSync(join(cwd, "docs/OVERVIEW.md")), false);
    assert.match(readRepoFile(cwd, "README.md")!, /# Blank Project/);
  } finally {
    cleanupTemp(cwd);
  }
});
