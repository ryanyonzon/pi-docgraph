import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadConfig } from "../src/config.ts";
import { analyzeDocument } from "../src/documents.ts";
import { fingerprintSourceFile } from "../src/documents.ts";
import { buildIndex, readIndex } from "../src/indexer.ts";
import { initService } from "../src/init.ts";
import { readSearchIndex } from "../src/search-index.ts";
import {
  cleanupTemp,
  makeTempRepo,
  readRepoFile,
  writeFiles,
} from "./helpers.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function initGit(cwd: string): void {
  git(cwd, ["init"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Test"]);
}

function isGitIgnored(cwd: string, path: string): boolean {
  try {
    execFileSync("git", ["check-ignore", "--no-index", "-q", path], {
      cwd,
      stdio: "ignore",
    });
    return true;
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 1) return false;
    throw error;
  }
}

function writeIgnoreFixture(cwd: string): void {
  writeFiles(cwd, {
    "package.json": JSON.stringify({ name: "ignore-fixture" }),
    ".gitignore": [
      "*.skip.ts",
      "generated/*",
      "!generated/keep.ts",
      "blocked/",
      "!blocked/inside.ts",
      "",
    ].join("\n"),
    "src/app.ts": "export const app = 1;\n",
    "src/drop.skip.ts": "export const drop = 1;\n",
    "generated/drop.ts": "export const generatedDrop = 1;\n",
    "generated/keep.ts": "export const generatedKeep = 1;\n",
    "blocked/inside.ts": "export const blocked = 1;\n",
    "packages/app/.gitignore": [
      "*.generated.ts",
      "!keep.generated.ts",
      "private/",
      "precedence.ts",
      "!precedence.ts",
      "!override.ts",
      "override.ts",
      "",
    ].join("\n"),
    "packages/app/src/index.ts": "export const pkg = 1;\n",
    "packages/app/src/drop.generated.ts": "export const nestedDrop = 1;\n",
    "packages/app/src/keep.generated.ts": "export const nestedKeep = 1;\n",
    "packages/app/src/private/secret.ts": "export const privateFile = 1;\n",
    "packages/app/src/precedence.ts": "export const precedence = 1;\n",
    "packages/app/src/override.ts": "export const override = 1;\n",
  });
}

test("discovery supports root and nested .gitignore rules, negation, directory patterns, and precedence", () => {
  const cwd = makeTempRepo();
  try {
    writeIgnoreFixture(cwd);
    const index = buildIndex(cwd, { write: true });
    const paths = Object.keys(index.files);
    assert.ok(paths.includes("src/app.ts"));
    assert.ok(paths.includes("packages/app/src/index.ts"));
    assert.ok(paths.includes("generated/keep.ts"));
    assert.ok(paths.includes("packages/app/src/keep.generated.ts"));
    assert.ok(paths.includes("packages/app/src/precedence.ts"));
    assert.equal(paths.includes("packages/app/src/override.ts"), false);
    for (const excluded of [
      "src/drop.skip.ts",
      "generated/drop.ts",
      "blocked/inside.ts",
      "packages/app/src/drop.generated.ts",
      "packages/app/src/private/secret.ts",
      "packages/app/src/override.ts",
    ]) {
      assert.equal(paths.includes(excluded), false, excluded);
    }
  } finally {
    cleanupTemp(cwd);
  }
});

test("Git-backed discovery matches git check-ignore for nested rules, negation, and info/exclude", () => {
  const cwd = makeTempRepo();
  try {
    initGit(cwd);
    writeIgnoreFixture(cwd);
    writeFiles(cwd, {
      "info-excluded.ts": "export const infoExcluded = 1;\n",
      "packages/app/src/nested-check.txt": "ignored by nested rule\n",
    });
    // Repository-specific exclusion.
    writeFileSync(join(cwd, ".git", "info", "exclude"), "info-excluded.ts\n");
    mkdirSync(join(cwd, "packages", "app", "src", ".cache"), { recursive: true });
    writeFiles(cwd, {
      "packages/app/.gitignore":
        "*.generated.ts\n!keep.generated.ts\nprivate/\nprecedence.ts\n!precedence.ts\n!override.ts\noverride.ts\nnested-check.txt\n",
    });

    const index = buildIndex(cwd, { write: true });
    const paths = Object.keys(index.files);
    const fixturePaths = [
      "src/app.ts",
      "src/drop.skip.ts",
      "generated/drop.ts",
      "generated/keep.ts",
      "blocked/inside.ts",
      "info-excluded.ts",
      "packages/app/src/index.ts",
      "packages/app/src/drop.generated.ts",
      "packages/app/src/keep.generated.ts",
      "packages/app/src/private/secret.ts",
      "packages/app/src/precedence.ts",
      "packages/app/src/override.ts",
    ];
    for (const path of fixturePaths) {
      const expected = !isGitIgnored(cwd, path);
      assert.equal(paths.includes(path), expected, path);
    }
    assert.equal(paths.includes("info-excluded.ts"), false);
    assert.equal(paths.includes("generated/keep.ts"), true);
    assert.equal(paths.includes("packages/app/src/keep.generated.ts"), true);
  } finally {
    cleanupTemp(cwd);
  }
});

test("deterministic fallback works without Git and reads repository-specific excludes", () => {
  const cwd = makeTempRepo();
  try {
    writeIgnoreFixture(cwd);
    writeFiles(cwd, {
      "info-excluded.ts": "export const infoExcluded = 1;\n",
      "packages/app/src/nested-check.txt": "ignored by nested rule\n",
      "packages/app/.gitignore":
        "*.generated.ts\n!keep.generated.ts\nprivate/\nprecedence.ts\n!precedence.ts\n!override.ts\noverride.ts\nnested-check.txt\n",
    });
    mkdirSync(join(cwd, ".git", "info"), { recursive: true });
    writeFileSync(join(cwd, ".git", "info", "exclude"), "info-excluded.ts\n");

    const index = buildIndex(cwd, { write: true });
    const paths = Object.keys(index.files);
    assert.ok(paths.includes("generated/keep.ts"));
    assert.ok(paths.includes("packages/app/src/keep.generated.ts"));
    assert.equal(paths.includes("info-excluded.ts"), false);
    assert.equal(paths.includes("blocked/inside.ts"), false);
    assert.equal(paths.includes("packages/app/src/private/secret.ts"), false);
  } finally {
    cleanupTemp(cwd);
  }
});

test("Git unavailability falls back to the deterministic matcher in an initialized repository", () => {
  const cwd = makeTempRepo();
  const previousPath = process.env.PATH;
  try {
    initGit(cwd);
    writeIgnoreFixture(cwd);
    process.env.PATH = "";
    const index = buildIndex(cwd, { write: true });
    const paths = Object.keys(index.files);
    assert.ok(paths.includes("src/app.ts"));
    assert.ok(paths.includes("generated/keep.ts"));
    assert.ok(paths.includes("packages/app/src/keep.generated.ts"));
    assert.equal(paths.includes("generated/drop.ts"), false);
    assert.equal(paths.includes("blocked/inside.ts"), false);
  } finally {
    process.env.PATH = previousPath;
    cleanupTemp(cwd);
  }
});

test("nested ignore files are cached and deleting one re-includes affected files", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "ignore-cache-fixture" }),
      ".gitignore": "root-drop.ts\n",
      "root-drop.ts": "export const rootDrop = 1;\n",
      "src/app.ts": "export const app = 1;\n",
      "src/.gitignore": "nested-drop.ts\n",
      "src/nested-drop.ts": "export const nestedDrop = 1;\n",
    });
    const first = buildIndex(cwd, { write: true });
    assert.equal(first.stats.configReads, 2);
    assert.equal(first.stats.configCacheMisses, 2);
    assert.equal(first.files["src/nested-drop.ts"], undefined);
    assert.ok(readIndex(cwd)!.metadataCache.ignoreFiles?.some((f) => f.path === "src/.gitignore"));

    const unchanged = buildIndex(cwd, { write: true });
    assert.equal(unchanged.stats.configReads, 0);
    assert.equal(unchanged.stats.configCacheHits, 2);
    assert.equal(unchanged.stats.configCacheMisses, 0);

    writeFileSync(join(cwd, "src", ".gitignore"), "\n");
    const updated = buildIndex(cwd, { write: true });
    assert.equal(updated.stats.configReads, 1);
    assert.equal(updated.stats.configCacheHits, 1);
    assert.equal(updated.stats.configCacheMisses, 1);
    assert.ok(updated.files["src/nested-drop.ts"]);

    writeFileSync(join(cwd, "src", ".gitignore"), "nested-drop.ts\n");
    const reexcluded = buildIndex(cwd, { write: true });
    assert.equal(reexcluded.files["src/nested-drop.ts"], undefined);

    execFileSync("rm", [join(cwd, "src", ".gitignore")]);
    const deleted = buildIndex(cwd, { write: true });
    assert.equal(deleted.stats.configReads, 0);
    assert.equal(deleted.stats.configCacheMisses, 1);
    assert.ok(deleted.files["src/nested-drop.ts"]);
    assert.equal(
      readIndex(cwd)!.metadataCache.ignoreFiles?.some((f) => f.path === "src/.gitignore"),
      false,
    );
  } finally {
    cleanupTemp(cwd);
  }
});

test("explicit documentation source references still fingerprint ignored files", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "explicit-ignored-fixture" }),
      ".gitignore": "generated/*\n.env\n",
      "generated/tracked-by-doc.ts": "export const tracked = 1;\n",
      ".env": "SECRET=never-index\n",
      "README.md": [
        "# Fixture",
        "",
        "> **Purpose:** Test explicit references.",
        "> **Audience:** Both",
        "> **Source of Truth:** Codebase",
        "> **Last Updated:** 2026-01-01",
        "> **Depends On:** None",
        "> **Referenced By:** None",
        "> **Sources:** generated/tracked-by-doc.ts, .env",
        "",
        "Body with `generated/tracked-by-doc.ts`.",
        "",
      ].join("\n"),
    });
    const index = buildIndex(cwd, { write: true });
    assert.equal(index.files["generated/tracked-by-doc.ts"], undefined);
    const raw = readRepoFile(cwd, "README.md")!;
    const doc = analyzeDocument(cwd, "README.md", raw, index);
    assert.ok(doc.sources.includes("generated/tracked-by-doc.ts"));
    const fp = fingerprintSourceFile(cwd, "generated/tracked-by-doc.ts");
    assert.equal(fp.ok, true);
    assert.equal(doc.sourceFingerprints["generated/tracked-by-doc.ts"], fp.ok ? fp.hash : "");
    assert.ok(doc.structural.issues.some((i) => i.kind === "unfingerprintable-source" && i.target === ".env"));

    writeFileSync(join(cwd, "generated", "tracked-by-doc.ts"), "export const tracked = 2;\n");
    const next = analyzeDocument(cwd, "README.md", raw, index);
    assert.notEqual(
      next.sourceFingerprints["generated/tracked-by-doc.ts"],
      doc.sourceFingerprints["generated/tracked-by-doc.ts"],
    );
  } finally {
    cleanupTemp(cwd);
  }
});

test("search index validation rejects paths excluded by nested .gitignore rules", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "nested-search-fixture" }),
      ".gitignore": "ignored-root.ts\n",
      "src/.gitignore": "nested-ignored.ts\n",
      "src/app.ts": "export const app = 'payment retry';\n",
      "src/nested-ignored.ts": "export const hidden = 'payment retry';\n",
    });
    initService(cwd);
    const searchPath = ".docgraph/search-index.json";
    const raw = JSON.parse(readRepoFile(cwd, searchPath)!) as {
      files: Record<string, unknown>;
      terms: Record<string, Record<string, unknown>>;
    };
    assert.ok(readSearchIndex(cwd, { config: loadConfig(cwd) }));
    // Move an indexed entry to a path excluded only by nested .gitignore.
    const oldPath = "src/app.ts";
    const newPath = "src/nested-ignored.ts";
    raw.files[newPath] = raw.files[oldPath];
    delete raw.files[oldPath];
    for (const filesMap of Object.values(raw.terms)) {
      if (Object.prototype.hasOwnProperty.call(filesMap, oldPath)) {
        filesMap[newPath] = filesMap[oldPath];
        delete filesMap[oldPath];
      }
    }
    writeFileSync(join(cwd, searchPath), JSON.stringify(raw));
    assert.equal(readSearchIndex(cwd, { config: loadConfig(cwd) }), null);
  } finally {
    cleanupTemp(cwd);
  }
});
