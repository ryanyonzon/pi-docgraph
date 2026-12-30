import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { fingerprintSourceFile } from "../src/documents.ts";
import {
  getGitChangeSet,
  getGitDiffSince,
  getGitObjectFormat,
  resolveGitRevision,
} from "../src/git.ts";
import { buildIndex, readIndex, writeIndex } from "../src/indexer.ts";
import { makeTempRepo, cleanupTemp, writeAuthFixture, writeFiles } from "./helpers.ts";

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function initGit(cwd: string): void {
  git(cwd, ["init"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Test"]);
}

test("unchanged repository reuses validated metadata cache without reads or hashing", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    const first = buildIndex(cwd, { write: true });
    const files = first.stats.files;
    assert.ok(files > 0);
    assert.equal(first.stats.parsedFiles, files);
    assert.equal(first.stats.reusedFiles, 0);
    assert.equal(first.stats.filesRead, files);
    assert.equal(first.stats.filesHashed, files);
    assert.equal(first.stats.metadataCacheHits, 0);
    assert.equal(first.stats.metadataCacheMisses, files);

    const second = buildIndex(cwd, { write: true });
    assert.equal(second.stats.parsedFiles, 0);
    assert.equal(second.stats.reusedFiles, files);
    assert.equal(second.stats.filesRead, 0);
    assert.equal(second.stats.filesHashed, 0);
    assert.equal(second.stats.metadataCacheHits, files);
    assert.equal(second.stats.metadataCacheMisses, 0);
    assert.deepEqual(Object.keys(second.files).sort(), Object.keys(first.files).sort());

    // Touching a file invalidates metadata, but identical content reuses AST analysis.
    const indexPath = join(cwd, "src/index.ts");
    writeFileSync(indexPath, readFileSync(indexPath, "utf-8"));
    const future = new Date(Date.now() + 10_000);
    utimesSync(indexPath, future, future);
    const afterTouch = buildIndex(cwd, { write: true });
    assert.equal(afterTouch.stats.filesRead, 1);
    assert.equal(afterTouch.stats.filesHashed, 1);
    assert.equal(afterTouch.stats.parsedFiles, 0);
    assert.equal(afterTouch.stats.reusedFiles, files);
    assert.equal(afterTouch.stats.metadataCacheHits, files - 1);
    assert.equal(afterTouch.stats.metadataCacheMisses, 1);
    assert.equal(
      afterTouch.files["src/index.ts"]!.hash,
      first.files["src/index.ts"]!.hash,
    );

    // A content change is verified, re-parsed, and updates the index.
    writeFileSync(
      join(cwd, "src/auth/auth.service.ts"),
      "export class AuthService { changed = true; }\n",
    );
    const afterEdit = buildIndex(cwd, { write: true });
    assert.equal(afterEdit.stats.filesRead, 1);
    assert.equal(afterEdit.stats.filesHashed, 1);
    assert.equal(afterEdit.stats.parsedFiles, 1);
    assert.equal(afterEdit.stats.reusedFiles, files - 1);
    assert.notEqual(
      afterEdit.files["src/auth/auth.service.ts"]!.hash,
      first.files["src/auth/auth.service.ts"]!.hash,
    );
    assert.equal(afterEdit.stats.metadataCacheHits, files - 1);

    const forced = buildIndex(cwd, { force: true, write: false });
    assert.equal(forced.stats.filesRead, files);
    assert.equal(forced.stats.filesHashed, files);
    assert.equal(forced.stats.parsedFiles, files);
    assert.equal(forced.stats.metadataCacheHits, 0);
  } finally {
    cleanupTemp(cwd);
  }
});

test("git-aware indexing handles clean, committed, unstaged, untracked, deleted and renamed files", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "git-fixture" }),
      "src/app.ts": "export function app() { return 1; }\n",
      "src/other.ts": "export const other = 2;\n",
    });
    initGit(cwd);
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-m", "initial"]);

    const first = buildIndex(cwd, { write: true });
    const files = first.stats.files;
    assert.ok(first.gitRevision && first.gitRevision.length > 0);
    assert.equal(first.stats.filesRead, files);

    const clean = buildIndex(cwd, { write: true });
    assert.equal(clean.stats.filesRead, 0);
    assert.equal(clean.stats.filesHashed, 0);
    assert.equal(clean.stats.parsedFiles, 0);
    assert.equal(clean.stats.metadataCacheHits, files);

    // Committed change with a clean working tree is still detected via revision diff.
    writeFileSync(join(cwd, "src/app.ts"), "export function app() { return 42; }\n");
    git(cwd, ["add", "src/app.ts"]);
    git(cwd, ["commit", "-m", "update app"]);
    const afterCommit = buildIndex(cwd, { write: true });
    assert.equal(afterCommit.stats.filesRead, 1);
    assert.equal(afterCommit.stats.filesHashed, 1);
    assert.equal(afterCommit.stats.parsedFiles, 1);
    assert.equal(afterCommit.stats.metadataCacheHits, files - 1);
    assert.notEqual(
      afterCommit.files["src/app.ts"]!.hash,
      first.files["src/app.ts"]!.hash,
    );

    // Unstaged tracked modification.
    writeFileSync(join(cwd, "src/other.ts"), "export const other = 200;\n");
    const afterUnstaged = buildIndex(cwd, { write: true });
    assert.equal(afterUnstaged.stats.filesRead, 1);
    assert.equal(afterUnstaged.stats.filesHashed, 1);
    assert.equal(afterUnstaged.stats.parsedFiles, 1);
    assert.equal(afterUnstaged.stats.metadataCacheHits, files - 1);

    // Repeated indexing with no changes skips even files that remain dirty vs HEAD.
    const repeatedDirty = buildIndex(cwd, { write: true });
    assert.equal(repeatedDirty.stats.filesRead, 0);
    assert.equal(repeatedDirty.stats.filesHashed, 0);
    assert.equal(repeatedDirty.stats.metadataCacheHits, files);

    // Committing already-indexed content still records the new revision baseline.
    git(cwd, ["add", "src/other.ts"]);
    git(cwd, ["commit", "-m", "update other"]);
    const afterSecondCommit = buildIndex(cwd, { write: true });
    assert.equal(afterSecondCommit.stats.filesRead, 1);
    assert.equal(afterSecondCommit.stats.filesHashed, 1);
    assert.equal(afterSecondCommit.stats.parsedFiles, 0);

    // New untracked file is indexed; unchanged untracked files use metadata cache.
    writeFiles(cwd, { "src/extra.ts": "export const extra = 3;\n" });
    const afterUntracked = buildIndex(cwd, { write: true });
    assert.ok(afterUntracked.files["src/extra.ts"]);
    assert.equal(afterUntracked.stats.filesRead, 1);
    assert.equal(afterUntracked.stats.filesHashed, 1);
    assert.equal(afterUntracked.stats.parsedFiles, 1);

    const unchangedUntracked = buildIndex(cwd, { write: true });
    assert.equal(unchangedUntracked.stats.filesRead, 0);
    assert.equal(unchangedUntracked.stats.filesHashed, 0);
    assert.equal(unchangedUntracked.stats.metadataCacheHits, files + 1);

    // Deletion removes stale entries and relationships without reading files.
    rmSync(join(cwd, "src/other.ts"));
    const afterDelete = buildIndex(cwd, { write: true });
    assert.equal(afterDelete.files["src/other.ts"], undefined);
    assert.equal(afterDelete.stats.filesRead, 0);
    assert.equal(afterDelete.stats.filesHashed, 0);
    assert.equal(
      afterDelete.dependencies.internal.some(
        (d) => d.from === "src/other.ts" || d.to === "src/other.ts",
      ),
      false,
    );

    // Rename re-analyzes the destination path while other files stay cached.
    const appHash = afterDelete.files["src/app.ts"]!.hash;
    renameSync(join(cwd, "src/app.ts"), join(cwd, "src/app-renamed.ts"));
    const afterRename = buildIndex(cwd, { write: true });
    assert.equal(afterRename.files["src/app.ts"], undefined);
    assert.equal(afterRename.files["src/app-renamed.ts"]!.hash, appHash);
    assert.equal(afterRename.stats.parsedFiles, 1);
    assert.equal(afterRename.stats.filesRead, 1);
    assert.equal(afterRename.stats.filesHashed, 1);
    assert.equal(afterRename.stats.reusedFiles, afterRename.stats.files - 1);
  } finally {
    cleanupTemp(cwd);
  }
});

test("unreliable git baseline falls back to content verification instead of stale cache", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "src/app.ts": "export const app = 1;\n",
      "src/other.ts": "export const other = 2;\n",
    });
    initGit(cwd);
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-m", "initial"]);
    const first = buildIndex(cwd, { write: true });
    const index = readIndex(cwd)!;
    index.gitRevision = "0000000000000000000000000000000000000000";
    assert.equal(writeIndex(cwd, index), true);

    const next = buildIndex(cwd, { write: true });
    assert.equal(next.stats.filesRead, first.stats.files);
    assert.equal(next.stats.filesHashed, first.stats.files);
    assert.equal(next.stats.metadataCacheHits, 0);
    assert.equal(next.stats.parsedFiles, 0);
    assert.equal(next.stats.reusedFiles, first.stats.files);
    assert.deepEqual(next.files, first.files);
  } finally {
    cleanupTemp(cwd);
  }
});

test("path-dependent analysis: Next.js route rename recalculates route metadata", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "route-fixture" }),
      "src/app/users/route.ts": `export function GET() {\n  return new Response("ok");\n}\n`,
    });
    const first = buildIndex(cwd, { write: true });
    assert.ok(
      first.files["src/app/users/route.ts"]!.routes.some(
        (r) => r.method === "GET" && r.path === "/users",
      ),
    );
    assert.ok(first.routes.some((r) => r.path === "/users" && r.file === "src/app/users/route.ts"));

    mkdirSync(join(cwd, "src", "app", "accounts"), { recursive: true });
    renameSync(
      join(cwd, "src", "app", "users", "route.ts"),
      join(cwd, "src", "app", "accounts", "route.ts"),
    );
    const second = buildIndex(cwd, { write: true });
    assert.equal(second.files["src/app/users/route.ts"], undefined);
    assert.ok(
      second.files["src/app/accounts/route.ts"]!.routes.some(
        (r) => r.method === "GET" && r.path === "/accounts",
      ),
    );
    assert.equal(second.routes.some((r) => r.path === "/users"), false);
    assert.ok(
      second.routes.some((r) => r.path === "/accounts" && r.file === "src/app/accounts/route.ts"),
    );
    assert.equal(second.stats.parsedFiles, 1);
    assert.equal(second.stats.reusedFiles, 1);
  } finally {
    cleanupTemp(cwd);
  }
});

test("path-dependent analysis: directory-based model classification is recalculated", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "model-fixture" }),
      "src/models/user.ts": "export interface User { id: string; }\n",
    });
    const first = buildIndex(cwd, { write: true });
    assert.deepEqual(first.files["src/models/user.ts"]!.models, ["User"]);
    assert.ok(first.models.some((m) => m.name === "User" && m.file === "src/models/user.ts"));

    mkdirSync(join(cwd, "src", "services"), { recursive: true });
    renameSync(join(cwd, "src", "models", "user.ts"), join(cwd, "src", "services", "user.ts"));
    const second = buildIndex(cwd, { write: true });
    assert.equal(second.files["src/models/user.ts"], undefined);
    assert.deepEqual(second.files["src/services/user.ts"]!.models, []);
    assert.equal(second.models.some((m) => m.file === "src/models/user.ts"), false);
    assert.equal(second.stats.parsedFiles, 1);
  } finally {
    cleanupTemp(cwd);
  }
});

test("path-dependent analysis: extension changes trigger reanalysis", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "extension-fixture" }),
      "src/components/example.tsx": "export const Card = () => 1;\n",
    });
    const first = buildIndex(cwd, { write: true });
    assert.equal(first.files["src/components/example.tsx"]!.symbols[0]!.kind, "component");

    renameSync(
      join(cwd, "src", "components", "example.tsx"),
      join(cwd, "src", "components", "example.ts"),
    );
    const second = buildIndex(cwd, { write: true });
    assert.equal(second.files["src/components/example.tsx"], undefined);
    const entry = second.files["src/components/example.ts"]!;
    assert.equal(entry.language, "TypeScript");
    assert.equal(entry.symbols[0]!.kind, "function");
    assert.equal(second.stats.parsedFiles, 1);
  } finally {
    cleanupTemp(cwd);
  }
});

test("path-dependent analysis: identical content at a new path gets its own metadata", () => {
  const cwd = makeTempRepo();
  try {
    const content = "export interface User { id: string; }\n";
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "identical-fixture" }),
      "src/services/user.ts": content,
    });
    const first = buildIndex(cwd, { write: true });
    assert.deepEqual(first.files["src/services/user.ts"]!.models, []);

    writeFiles(cwd, { "src/models/user.ts": content });
    const second = buildIndex(cwd, { write: true });
    assert.deepEqual(second.files["src/models/user.ts"]!.models, ["User"]);
    assert.deepEqual(second.files["src/services/user.ts"]!.models, []);
    assert.ok(second.models.some((m) => m.name === "User" && m.file === "src/models/user.ts"));
    assert.equal(second.models.some((m) => m.file === "src/services/user.ts"), false);
    assert.equal(second.stats.parsedFiles, 1);
  } finally {
    cleanupTemp(cwd);
  }
});

test("path-dependent analysis: Git-tracked rename recalculates metadata and removes stale paths", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "git-route-fixture" }),
      "src/app/users/route.ts": `export function GET() {\n  return new Response("ok");\n}\n`,
    });
    initGit(cwd);
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-m", "initial"]);
    const first = buildIndex(cwd, { write: true });
    assert.ok(first.routes.some((r) => r.path === "/users"));

    mkdirSync(join(cwd, "src", "app", "accounts"), { recursive: true });
    git(cwd, ["mv", "src/app/users/route.ts", "src/app/accounts/route.ts"]);
    const afterRename = buildIndex(cwd, { write: true });
    assert.equal(afterRename.files["src/app/users/route.ts"], undefined);
    assert.ok(
      afterRename.files["src/app/accounts/route.ts"]!.routes.some(
        (r) => r.method === "GET" && r.path === "/accounts",
      ),
    );
    assert.equal(afterRename.routes.some((r) => r.path === "/users"), false);
    assert.ok(afterRename.routes.some((r) => r.path === "/accounts"));
    assert.equal(afterRename.stats.filesRead, 1);
    assert.equal(afterRename.stats.filesHashed, 1);
    assert.equal(afterRename.stats.parsedFiles, 1);

    const unchanged = buildIndex(cwd, { write: true });
    assert.equal(unchanged.stats.filesRead, 0);
    assert.equal(unchanged.stats.filesHashed, 0);
    assert.equal(unchanged.stats.metadataCacheHits, unchanged.stats.files);
    assert.ok(unchanged.routes.some((r) => r.path === "/accounts"));
    assert.equal(unchanged.routes.some((r) => r.path === "/users"), false);
  } finally {
    cleanupTemp(cwd);
  }
});

function writeMetadataFixture(cwd: string): void {
  writeFiles(cwd, {
    ".gitignore": "dist/\n",
    ".docgraph/config.json": JSON.stringify({
      version: 1,
      context: { defaultBudget: 1200, maximumBudget: 4000 },
      exclude: [],
      indexing: { maxAnalysisBytes: 512_000 },
    }),
    "package.json": JSON.stringify(
      {
        name: "meta-fixture",
        scripts: { test: "vitest" },
        dependencies: { express: "^4.0.0" },
      },
      null,
      2,
    ),
    "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
    "packages/web/package.json": JSON.stringify({
      name: "@fixture/web",
      dependencies: { next: "14.0.0" },
    }),
    "src/index.ts": "export const app = 1;\n",
  });
}

test("indexing statistics count source, package, workspace and config operations accurately", () => {
  const cwd = makeTempRepo();
  try {
    writeMetadataFixture(cwd);
    const first = buildIndex(cwd, { write: true });
    assert.equal(first.stats.files, 3);
    assert.equal(first.stats.filesRead, 3);
    assert.equal(first.stats.filesHashed, 3);
    assert.equal(first.stats.parsedFiles, 3);
    assert.equal(first.stats.astParses, 1);
    assert.ok(first.stats.bytesRead > 0);
    assert.equal(first.stats.packageMetadataReads, 0);
    assert.equal(first.stats.packageMetadataCacheMisses, 2);
    assert.equal(first.stats.packageMetadataCacheHits, 0);
    assert.equal(first.stats.workspaceConfigReads, 1);
    assert.equal(first.stats.workspaceConfigCacheMisses, 1);
    assert.equal(first.stats.workspaceConfigCacheHits, 0);
    assert.equal(first.stats.configReads, 2);
    assert.equal(first.stats.configCacheMisses, 2);
    assert.equal(first.stats.configCacheHits, 0);
    assert.equal(first.stats.indexCacheReads, 0);
    assert.equal(first.stats.ancillaryContentReads, 3);
    assert.ok(first.stats.ancillaryBytesRead > 0);
    assert.ok(first.stats.filesystemStatOperations > 0);
    assert.ok(first.stats.directoryEntriesRead > 0);
    assert.deepEqual(first.project.workspaces, ["packages/*"]);
    assert.deepEqual(first.project.packages.map((p) => p.path), ["packages/web"]);

    const unchanged = buildIndex(cwd, { write: true });
    assert.equal(unchanged.stats.filesRead, 0);
    assert.equal(unchanged.stats.filesHashed, 0);
    assert.equal(unchanged.stats.parsedFiles, 0);
    assert.equal(unchanged.stats.astParses, 0);
    assert.equal(unchanged.stats.fingerprintReads, 0);
    assert.equal(unchanged.stats.bytesRead, 0);
    assert.equal(unchanged.stats.metadataCacheHits, 3);
    assert.equal(unchanged.stats.metadataCacheMisses, 0);
    assert.equal(unchanged.stats.packageMetadataReads, 0);
    assert.equal(unchanged.stats.packageMetadataCacheHits, 2);
    assert.equal(unchanged.stats.packageMetadataCacheMisses, 0);
    assert.equal(unchanged.stats.workspaceConfigReads, 0);
    assert.equal(unchanged.stats.workspaceConfigCacheHits, 1);
    assert.equal(unchanged.stats.workspaceConfigCacheMisses, 0);
    assert.equal(unchanged.stats.configReads, 0);
    assert.equal(unchanged.stats.configCacheHits, 2);
    assert.equal(unchanged.stats.configCacheMisses, 0);
    assert.equal(unchanged.stats.indexCacheReads, 1);
    assert.ok(unchanged.stats.indexCacheBytesRead > 0);
    assert.equal(unchanged.stats.ancillaryContentReads, 0);
    assert.equal(unchanged.stats.ancillaryBytesRead, 0);
    assert.ok(unchanged.stats.filesystemStatOperations > 0);
    assert.ok(unchanged.stats.directoryEntriesRead > 0);
    assert.deepEqual(unchanged.project.workspaces, ["packages/*"]);
    assert.deepEqual(unchanged.project.packages.map((p) => p.path), ["packages/web"]);
  } finally {
    cleanupTemp(cwd);
  }
});

test("package and workspace metadata caches invalidate on content changes", () => {
  const cwd = makeTempRepo();
  try {
    writeMetadataFixture(cwd);
    buildIndex(cwd, { write: true });

    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify(
        {
          name: "meta-fixture-updated",
          scripts: { test: "vitest" },
          dependencies: { express: "^4.0.0", zod: "^3.0.0" },
        },
        null,
        2,
      ),
    );
    const afterPackage = buildIndex(cwd, { write: true });
    assert.equal(afterPackage.project.name, "meta-fixture-updated");
    assert.equal(afterPackage.stats.filesRead, 1);
    assert.equal(afterPackage.stats.filesHashed, 1);
    assert.equal(afterPackage.stats.packageMetadataReads, 0);
    assert.equal(afterPackage.stats.packageMetadataCacheMisses, 1);
    assert.equal(afterPackage.stats.packageMetadataCacheHits, 1);
    assert.ok(afterPackage.stack.frameworks.includes("Zod"));
    assert.equal(afterPackage.stats.workspaceConfigReads, 0);
    assert.equal(afterPackage.stats.configReads, 0);

    writeFileSync(
      join(cwd, "pnpm-workspace.yaml"),
      "packages:\n  - 'packages/*'\n  - 'apps/*'\n",
    );
    const afterWorkspace = buildIndex(cwd, { write: true });
    assert.deepEqual(afterWorkspace.project.workspaces, ["packages/*", "apps/*"]);
    assert.equal(afterWorkspace.stats.filesRead, 0);
    assert.equal(afterWorkspace.stats.workspaceConfigReads, 1);
    assert.equal(afterWorkspace.stats.workspaceConfigCacheMisses, 1);
    assert.equal(afterWorkspace.stats.workspaceConfigCacheHits, 0);
    assert.equal(afterWorkspace.stats.packageMetadataCacheHits, 2);
    assert.equal(afterWorkspace.stats.packageMetadataCacheMisses, 0);
  } finally {
    cleanupTemp(cwd);
  }
});

test("adding and deleting metadata files updates caches and statistics", () => {
  const cwd = makeTempRepo();
  try {
    writeMetadataFixture(cwd);
    buildIndex(cwd, { write: true });

    writeFiles(cwd, {
      "packages/api/package.json": JSON.stringify({
        name: "@fixture/api",
        dependencies: { fastify: "^4.0.0" },
      }),
    });
    const afterAdd = buildIndex(cwd, { write: true });
    assert.deepEqual(
      afterAdd.project.packages.map((p) => p.path),
      ["packages/api", "packages/web"],
    );
    assert.equal(afterAdd.stats.filesRead, 1);
    assert.equal(afterAdd.stats.filesHashed, 1);
    assert.equal(afterAdd.stats.packageMetadataReads, 0);
    assert.equal(afterAdd.stats.packageMetadataCacheMisses, 1);
    assert.equal(afterAdd.stats.packageMetadataCacheHits, 2);
    assert.ok(afterAdd.stack.frameworks.includes("Fastify"));

    rmSync(join(cwd, "packages", "web", "package.json"));
    const afterDeletePackage = buildIndex(cwd, { write: true });
    assert.deepEqual(
      afterDeletePackage.project.packages.map((p) => p.path),
      ["packages/api"],
    );
    assert.equal(afterDeletePackage.stats.filesRead, 0);
    assert.equal(afterDeletePackage.stats.packageMetadataReads, 0);
    assert.equal(afterDeletePackage.stats.packageMetadataCacheMisses, 0);
    assert.equal(afterDeletePackage.stats.packageMetadataCacheHits, 2);

    rmSync(join(cwd, "pnpm-workspace.yaml"));
    const afterDeleteWorkspace = buildIndex(cwd, { write: true });
    assert.deepEqual(afterDeleteWorkspace.project.workspaces, []);
    assert.equal(afterDeleteWorkspace.stats.workspaceConfigReads, 0);
    assert.equal(afterDeleteWorkspace.stats.workspaceConfigCacheMisses, 1);
    assert.equal(afterDeleteWorkspace.stats.workspaceConfigCacheHits, 0);
  } finally {
    cleanupTemp(cwd);
  }
});

test("force rebuild performs full content verification and analysis", () => {
  const cwd = makeTempRepo();
  try {
    writeMetadataFixture(cwd);
    const first = buildIndex(cwd, { write: true });
    const forced = buildIndex(cwd, { force: true, write: false });
    assert.equal(forced.stats.filesRead, first.stats.files);
    assert.equal(forced.stats.filesHashed, first.stats.files);
    assert.equal(forced.stats.parsedFiles, first.stats.files);
    assert.equal(forced.stats.astParses, first.stats.astParses);
    assert.equal(forced.stats.metadataCacheHits, 0);
    assert.equal(forced.stats.metadataCacheMisses, first.stats.files);
    assert.equal(forced.stats.reusedFiles, 0);
    assert.equal(forced.stats.packageMetadataCacheHits, 0);
    assert.equal(forced.stats.packageMetadataCacheMisses, first.stats.packageMetadataCacheMisses);
    assert.equal(forced.stats.workspaceConfigCacheHits, 0);
    assert.equal(forced.stats.workspaceConfigCacheMisses, 1);
    assert.equal(forced.stats.workspaceConfigReads, 1);
    assert.equal(forced.stats.configCacheHits, 0);
    assert.equal(forced.stats.configReads, first.stats.configReads);
    assert.equal(forced.stats.indexCacheReads, 0);
  } finally {
    cleanupTemp(cwd);
  }
});

test("large files stream fingerprints, skip AST analysis, and invalidate on config changes", () => {
  const cwd = makeTempRepo();
  try {
    const large = "export const large = 1;\n" + "// filler line\n".repeat(40_000);
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "large-fixture" }),
      "src/small.ts": "export const small = 1;\n",
      "src/large.ts": large,
    });

    const first = buildIndex(cwd, { write: true });
    const largeEntry = first.files["src/large.ts"]!;
    assert.equal(largeEntry.symbols.length, 0);
    assert.equal(largeEntry.language, "TypeScript");
    assert.match(largeEntry.hash, /^[a-f0-9]{64}$/);
    assert.equal(largeEntry.size, Buffer.byteLength(large));
    assert.equal(first.stats.skippedAnalysisFiles, 1);
    assert.equal(first.stats.fingerprintReads, 1);
    assert.equal(first.stats.parsedFiles, first.stats.files - 1);

    const fp = fingerprintSourceFile(cwd, "src/large.ts");
    assert.equal(fp.ok, true);
    assert.equal(fp.ok && fp.hash, largeEntry.hash);

    const unchanged = buildIndex(cwd, { write: true });
    assert.equal(unchanged.stats.filesRead, 0);
    assert.equal(unchanged.stats.filesHashed, 0);
    assert.equal(unchanged.stats.fingerprintReads, 0);
    assert.equal(unchanged.stats.ancillaryContentReads, 0);
    assert.equal(unchanged.stats.skippedAnalysisFiles, 0);

    writeFileSync(join(cwd, "src/large.ts"), large + "// changed\n");
    const changed = buildIndex(cwd, { write: true });
    assert.notEqual(changed.files["src/large.ts"]!.hash, largeEntry.hash);
    assert.equal(changed.stats.filesRead, 1);
    assert.equal(changed.stats.filesHashed, 1);
    assert.equal(changed.stats.skippedAnalysisFiles, 1);
    assert.equal(changed.stats.parsedFiles, 0);

    // Configuration changes invalidate cached metadata/analysis.
    writeFileSync(
      join(cwd, ".docgraph/config.json"),
      JSON.stringify({
        version: 1,
        context: { defaultBudget: 1200, maximumBudget: 4000 },
        exclude: [],
        indexing: { maxAnalysisBytes: 10 },
      }),
    );
    const reconfigured = buildIndex(cwd, { write: true });
    assert.equal(reconfigured.stats.metadataCacheHits, 0);
    assert.equal(reconfigured.stats.filesRead, reconfigured.stats.files);
    assert.equal(reconfigured.stats.configReads, 1);
    assert.equal(reconfigured.stats.configCacheMisses, 1);
    assert.equal(reconfigured.stats.skippedAnalysisFiles, reconfigured.stats.files);
    assert.equal(reconfigured.files["src/small.ts"]!.symbols.length, 0);

    // Stale analyzer versions also trigger verification and reanalysis.
    const index = readIndex(cwd)!;
    index.files["src/small.ts"]!.analyzerVersion = "stale";
    assert.equal(writeIndex(cwd, index), true);
    const afterVersionChange = buildIndex(cwd, { write: true });
    assert.equal(afterVersionChange.stats.filesRead, 1);
    assert.equal(afterVersionChange.stats.metadataCacheHits, reconfigured.stats.files - 1);
  } finally {
    cleanupTemp(cwd);
  }
});

test("repeated unchanged dirty working tree reuses metadata cache without content operations", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "dirty-cache-fixture" }),
      "src/app.ts": "export function app() { return 1; }\n",
    });
    initGit(cwd);
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-m", "initial"]);

    const clean = buildIndex(cwd, { write: true });
    const files = clean.stats.files;

    writeFileSync(join(cwd, "src/app.ts"), "export function app() { return 2; }\n");
    const firstDirty = buildIndex(cwd, { write: true });
    assert.equal(firstDirty.stats.filesRead, 1);
    assert.equal(firstDirty.stats.filesHashed, 1);
    assert.equal(firstDirty.stats.parsedFiles, 1);
    assert.equal(firstDirty.stats.astParses, 1);
    assert.equal(firstDirty.stats.metadataCacheHits, files - 1);
    assert.equal(firstDirty.stats.metadataCacheMisses, 1);
    assert.equal(firstDirty.files["src/app.ts"]!.gitDirty, true);

    const repeatedDirty = buildIndex(cwd, { write: true });
    assert.equal(repeatedDirty.stats.filesRead, 0);
    assert.equal(repeatedDirty.stats.filesHashed, 0);
    assert.equal(repeatedDirty.stats.parsedFiles, 0);
    assert.equal(repeatedDirty.stats.astParses, 0);
    assert.equal(repeatedDirty.stats.metadataCacheHits, files);
    assert.equal(repeatedDirty.stats.metadataCacheMisses, 0);
    assert.equal(repeatedDirty.files["src/app.ts"]!.gitDirty, true);
    assert.equal(
      repeatedDirty.files["src/app.ts"]!.hash,
      firstDirty.files["src/app.ts"]!.hash,
    );
  } finally {
    cleanupTemp(cwd);
  }
});

test("uncommitted working-tree changes do not leak into committed revision diff", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "independent-git-state-fixture" }),
      "src/app.ts": "export const app = 1;\n",
      "src/other.ts": "export const other = 1;\n",
    });
    initGit(cwd);
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-m", "initial"]);
    buildIndex(cwd, { write: true });

    // Index app while it is dirty, then commit an unrelated file. App stays
    // dirty but must remain eligible for the metadata cache because no commit
    // changed its path.
    writeFileSync(join(cwd, "src/app.ts"), "export const app = 2;\n");
    const dirty = buildIndex(cwd, { write: true });
    assert.equal(dirty.files["src/app.ts"]!.gitDirty, true);
    const dirtyHash = dirty.files["src/app.ts"]!.hash;
    const files = dirty.stats.files;

    writeFileSync(join(cwd, "src/other.ts"), "export const other = 2;\n");
    git(cwd, ["add", "src/other.ts"]);
    git(cwd, ["commit", "-m", "update other"]);

    const afterCommit = buildIndex(cwd, { write: true });
    assert.equal(afterCommit.stats.filesRead, 1);
    assert.equal(afterCommit.stats.filesHashed, 1);
    assert.equal(afterCommit.stats.parsedFiles, 1);
    assert.equal(afterCommit.stats.astParses, 1);
    assert.equal(afterCommit.stats.metadataCacheHits, files - 1);
    assert.equal(afterCommit.stats.metadataCacheMisses, 1);
    assert.equal(afterCommit.files["src/app.ts"]!.gitDirty, true);
    assert.equal(afterCommit.files["src/app.ts"]!.hash, dirtyHash);
    assert.notEqual(afterCommit.files["src/other.ts"]!.hash, dirty.files["src/other.ts"]!.hash);
  } finally {
    cleanupTemp(cwd);
  }
});

test("further modification of an already dirty file is detected and reanalyzed", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "dirty-edit-fixture" }),
      "src/app.ts": "export function app() { return 1; }\n",
    });
    initGit(cwd);
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-m", "initial"]);
    buildIndex(cwd, { write: true });

    writeFileSync(join(cwd, "src/app.ts"), "export function app() { return 2; }\n");
    const firstDirty = buildIndex(cwd, { write: true });
    const firstHash = firstDirty.files["src/app.ts"]!.hash;

    writeFileSync(
      join(cwd, "src/app.ts"),
      "export function app() { return 333; }\nexport const extra = true;\n",
    );
    const secondDirty = buildIndex(cwd, { write: true });
    assert.equal(secondDirty.stats.filesRead, 1);
    assert.equal(secondDirty.stats.filesHashed, 1);
    assert.equal(secondDirty.stats.parsedFiles, 1);
    assert.equal(secondDirty.stats.astParses, 1);
    assert.notEqual(secondDirty.files["src/app.ts"]!.hash, firstHash);
    assert.ok(
      secondDirty.files["src/app.ts"]!.symbols.some((s) => s.name === "extra"),
    );
    assert.equal(secondDirty.files["src/app.ts"]!.gitDirty, true);
  } finally {
    cleanupTemp(cwd);
  }
});

test("committing previously indexed dirty content reconciles revision state and then caches", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "dirty-commit-fixture" }),
      "src/app.ts": "export function app() { return 1; }\n",
    });
    initGit(cwd);
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-m", "initial"]);
    const clean = buildIndex(cwd, { write: true });
    const files = clean.stats.files;

    writeFileSync(join(cwd, "src/app.ts"), "export function app() { return 42; }\n");
    const dirty = buildIndex(cwd, { write: true });
    assert.equal(dirty.files["src/app.ts"]!.gitDirty, true);
    const dirtyHash = dirty.files["src/app.ts"]!.hash;

    git(cwd, ["add", "src/app.ts"]);
    git(cwd, ["commit", "-m", "commit indexed dirty content"]);
    const afterCommit = buildIndex(cwd, { write: true });
    assert.notEqual(afterCommit.gitRevision, clean.gitRevision);
    assert.equal(afterCommit.stats.filesRead, 1);
    assert.equal(afterCommit.stats.filesHashed, 1);
    assert.equal(afterCommit.stats.parsedFiles, 0);
    assert.equal(afterCommit.stats.astParses, 0);
    assert.equal(afterCommit.stats.metadataCacheHits, files - 1);
    assert.equal(afterCommit.files["src/app.ts"]!.gitDirty, false);
    assert.equal(afterCommit.files["src/app.ts"]!.hash, dirtyHash);

    const afterCommitCached = buildIndex(cwd, { write: true });
    assert.equal(afterCommitCached.stats.filesRead, 0);
    assert.equal(afterCommitCached.stats.filesHashed, 0);
    assert.equal(afterCommitCached.stats.parsedFiles, 0);
    assert.equal(afterCommitCached.stats.astParses, 0);
    assert.equal(afterCommitCached.stats.metadataCacheHits, files);
    assert.equal(afterCommitCached.files["src/app.ts"]!.gitDirty, false);
  } finally {
    cleanupTemp(cwd);
  }
});

test("staged but uncommitted changes are detected and then cached", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "staged-fixture" }),
      "src/app.ts": "export function app() { return 1; }\n",
    });
    initGit(cwd);
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-m", "initial"]);
    const clean = buildIndex(cwd, { write: true });
    const files = clean.stats.files;

    writeFileSync(join(cwd, "src/app.ts"), "export function app() { return 2; }\n");
    git(cwd, ["add", "src/app.ts"]);
    const staged = buildIndex(cwd, { write: true });
    assert.equal(staged.stats.filesRead, 1);
    assert.equal(staged.stats.filesHashed, 1);
    assert.equal(staged.stats.parsedFiles, 1);
    assert.equal(staged.stats.astParses, 1);
    assert.equal(staged.files["src/app.ts"]!.gitDirty, true);
    assert.notEqual(staged.files["src/app.ts"]!.hash, clean.files["src/app.ts"]!.hash);

    const repeatedStaged = buildIndex(cwd, { write: true });
    assert.equal(repeatedStaged.stats.filesRead, 0);
    assert.equal(repeatedStaged.stats.filesHashed, 0);
    assert.equal(repeatedStaged.stats.parsedFiles, 0);
    assert.equal(repeatedStaged.stats.astParses, 0);
    assert.equal(repeatedStaged.stats.metadataCacheHits, files);
    assert.equal(repeatedStaged.files["src/app.ts"]!.gitDirty, true);
  } finally {
    cleanupTemp(cwd);
  }
});

test("staged and unstaged changes to the same file are detected and cached", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "mixed-status-fixture" }),
      "src/app.ts": "export function app() { return 1; }\n",
    });
    initGit(cwd);
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-m", "initial"]);
    const clean = buildIndex(cwd, { write: true });
    const files = clean.stats.files;

    writeFileSync(join(cwd, "src/app.ts"), "export function app() { return 2; }\n");
    git(cwd, ["add", "src/app.ts"]);
    const mixedContent =
      "export function app() { return 3; }\nexport const mixed = true;\n";
    writeFileSync(join(cwd, "src/app.ts"), mixedContent);
    const mixed = buildIndex(cwd, { write: true });
    assert.equal(mixed.stats.filesRead, 1);
    assert.equal(mixed.stats.filesHashed, 1);
    assert.equal(mixed.stats.parsedFiles, 1);
    assert.equal(mixed.stats.astParses, 1);
    assert.equal(mixed.files["src/app.ts"]!.gitDirty, true);
    assert.ok(mixed.files["src/app.ts"]!.symbols.some((s) => s.name === "mixed"));
    assert.notEqual(mixed.files["src/app.ts"]!.hash, clean.files["src/app.ts"]!.hash);

    const repeatedMixed = buildIndex(cwd, { write: true });
    assert.equal(repeatedMixed.stats.filesRead, 0);
    assert.equal(repeatedMixed.stats.filesHashed, 0);
    assert.equal(repeatedMixed.stats.parsedFiles, 0);
    assert.equal(repeatedMixed.stats.astParses, 0);
    assert.equal(repeatedMixed.stats.metadataCacheHits, files);
  } finally {
    cleanupTemp(cwd);
  }
});

test("committed Git rename and deletion update paths, metadata, and cache", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "rename-delete-fixture" }),
      "src/app/users/route.ts": `export function GET() {\n  return new Response("ok");\n}\n`,
      "src/removed.ts": "export const removed = 1;\n",
    });
    initGit(cwd);
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-m", "initial"]);
    const first = buildIndex(cwd, { write: true });
    assert.ok(first.routes.some((r) => r.path === "/users"));
    assert.ok(first.files["src/removed.ts"]);

    mkdirSync(join(cwd, "src", "app", "accounts"), { recursive: true });
    git(cwd, ["mv", "src/app/users/route.ts", "src/app/accounts/route.ts"]);
    git(cwd, ["rm", "src/removed.ts"]);
    git(cwd, ["commit", "-m", "rename route and delete file"]);

    const second = buildIndex(cwd, { write: true });
    assert.equal(second.files["src/app/users/route.ts"], undefined);
    assert.equal(second.files["src/removed.ts"], undefined);
    const renamed = second.files["src/app/accounts/route.ts"]!;
    assert.ok(renamed.routes.some((r) => r.method === "GET" && r.path === "/accounts"));
    assert.equal(second.routes.some((r) => r.path === "/users"), false);
    assert.ok(second.routes.some((r) => r.path === "/accounts"));
    assert.equal(second.stats.filesRead, 1);
    assert.equal(second.stats.filesHashed, 1);
    assert.equal(second.stats.parsedFiles, 1);
    assert.equal(second.stats.astParses, 1);
    assert.equal(second.stats.metadataCacheHits, second.stats.files - 1);

    const unchanged = buildIndex(cwd, { write: true });
    assert.equal(unchanged.stats.filesRead, 0);
    assert.equal(unchanged.stats.filesHashed, 0);
    assert.equal(unchanged.stats.parsedFiles, 0);
    assert.equal(unchanged.stats.astParses, 0);
    assert.equal(unchanged.stats.metadataCacheHits, unchanged.stats.files);
    assert.equal(unchanged.files["src/app/accounts/route.ts"]!.gitDirty, false);
    assert.ok(unchanged.routes.some((r) => r.path === "/accounts"));
  } finally {
    cleanupTemp(cwd);
  }
});

test("missing previous Git revision falls back to conservative content verification", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "missing-baseline-fixture" }),
      "src/app.ts": "export const app = 1;\n",
    });
    initGit(cwd);
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-m", "initial"]);
    const first = buildIndex(cwd, { write: true });

    const index = readIndex(cwd)!;
    index.gitRevision = null;
    assert.equal(writeIndex(cwd, index), true);

    const next = buildIndex(cwd, { write: true });
    assert.equal(next.stats.filesRead, first.stats.files);
    assert.equal(next.stats.filesHashed, first.stats.files);
    assert.equal(next.stats.metadataCacheHits, 0);
    assert.equal(next.stats.metadataCacheMisses, first.stats.files);
    assert.equal(next.stats.parsedFiles, 0);
    assert.equal(next.stats.reusedFiles, first.stats.files);
    assert.equal(next.gitRevision, first.gitRevision);
    assert.deepEqual(next.files, first.files);
  } finally {
    cleanupTemp(cwd);
  }
});

test("NUL-delimited Git diff parsing handles rename and deletion with special filenames", () => {
  const cwd = makeTempRepo();
  try {
    const spacePath = "src/space name.ts";
    const tabPath = "src/tab\tname.ts";
    const newlinePath = "src/line\nname.ts";
    const renamedPath = "src/renamed name.ts";
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "special-filename-fixture" }),
      [spacePath]: "export const space = 1;\n",
      [tabPath]: "export const tab = 1;\n",
      [newlinePath]: "export const line = 1;\n",
    });
    initGit(cwd);
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-m", "initial"]);
    const first = buildIndex(cwd, { write: true });
    assert.ok(first.files[spacePath]);
    assert.ok(first.files[tabPath]);
    assert.ok(first.files[newlinePath]);

    writeFileSync(join(cwd, spacePath), "export const space = 2;\n");
    git(cwd, ["mv", newlinePath, renamedPath]);
    git(cwd, ["rm", tabPath]);
    git(cwd, ["commit", "-m", "modify, rename and delete special paths"]);

    const second = buildIndex(cwd, { write: true });
    assert.deepEqual(
      Object.keys(second.files).sort(),
      ["package.json", renamedPath, spacePath].sort(),
    );
    assert.equal(second.files[tabPath], undefined);
    assert.equal(second.files[newlinePath], undefined);
    assert.ok(second.files[renamedPath]);
    assert.equal(second.stats.filesRead, 2);
    assert.equal(second.stats.filesHashed, 2);
    assert.equal(second.stats.parsedFiles, 2);
    assert.equal(second.stats.astParses, 2);
    assert.equal(second.stats.metadataCacheHits, second.stats.files - 2);

    const unchanged = buildIndex(cwd, { write: true });
    assert.equal(unchanged.stats.filesRead, 0);
    assert.equal(unchanged.stats.filesHashed, 0);
    assert.equal(unchanged.stats.parsedFiles, 0);
    assert.equal(unchanged.stats.astParses, 0);
    assert.equal(unchanged.stats.metadataCacheHits, unchanged.stats.files);
  } finally {
    cleanupTemp(cwd);
  }
});

test("SHA-1 Git compatibility stores and trusts canonical revision metadata", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "sha1-compat-fixture" }),
      "src/app.ts": "export function app() { return 1; }\n",
    });
    initGit(cwd);
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-m", "initial"]);
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf-8",
    }).trim();
    assert.equal(head.length, 40);

    const first = buildIndex(cwd, { write: true });
    assert.equal(first.gitRevision, head);
    assert.match(first.gitRevision!, /^[0-9a-f]{40}$/);
    const files = first.stats.files;

    const unchanged = buildIndex(cwd, { write: true });
    assert.equal(unchanged.stats.filesRead, 0);
    assert.equal(unchanged.stats.filesHashed, 0);
    assert.equal(unchanged.stats.metadataCacheHits, files);

    // General resolution still accepts abbreviations, but persisted baseline
    // metadata must contain the canonical full commit ID.
    assert.equal(resolveGitRevision(cwd, head.slice(0, 12)), head);
    assert.equal(getGitChangeSet(cwd, head.slice(0, 12)).reliable, false);
    const abbreviatedIndex = readIndex(cwd)!;
    abbreviatedIndex.gitRevision = head.slice(0, 12);
    assert.equal(writeIndex(cwd, abbreviatedIndex), true);
    const recovered = buildIndex(cwd, { write: true });
    assert.equal(recovered.stats.filesRead, files);
    assert.equal(recovered.stats.filesHashed, files);
    assert.equal(recovered.stats.metadataCacheHits, 0);
    assert.equal(recovered.stats.metadataCacheMisses, files);
    assert.equal(recovered.stats.parsedFiles, 0);
    assert.equal(recovered.gitRevision, head);

    const cachedAfterRecovery = buildIndex(cwd, { write: true });
    assert.equal(cachedAfterRecovery.stats.filesRead, 0);
    assert.equal(cachedAfterRecovery.stats.filesHashed, 0);
    assert.equal(cachedAfterRecovery.stats.metadataCacheHits, files);
    assert.equal(cachedAfterRecovery.gitRevision, head);

    writeFileSync(join(cwd, "src/app.ts"), "export function app() { return 2; }\n");
    git(cwd, ["add", "src/app.ts"]);
    git(cwd, ["commit", "-m", "update app"]);
    const committedIndex = readIndex(cwd)!;
    committedIndex.gitRevision = head.slice(0, 7);
    assert.equal(writeIndex(cwd, committedIndex), true);

    const afterCommit = buildIndex(cwd, { write: true });
    assert.equal(afterCommit.stats.filesRead, files);
    assert.equal(afterCommit.stats.filesHashed, files);
    assert.equal(afterCommit.stats.metadataCacheHits, 0);
    assert.equal(afterCommit.stats.metadataCacheMisses, files);
    assert.equal(afterCommit.stats.parsedFiles, 1);
    assert.notEqual(afterCommit.gitRevision, head);
    assert.equal(
      afterCommit.gitRevision,
      execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf-8" }).trim(),
    );
  } finally {
    cleanupTemp(cwd);
  }
});

test("SHA-256 Git repositories support initialization, change detection, and metadata cache", (t) => {
  const cwd = makeTempRepo();
  try {
    try {
      git(cwd, ["init", "--object-format=sha256"]);
    } catch {
      t.skip(
        "installed Git does not support SHA-256 repositories (git init --object-format=sha256 failed)",
      );
      return;
    }
    git(cwd, ["config", "user.email", "test@example.com"]);
    git(cwd, ["config", "user.name", "Test"]);
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "sha256-fixture" }),
      "src/app/users/route.ts": `export function GET() {\n  return new Response("ok");\n}\n`,
      "src/keep.ts": "export const keep = 1;\n",
      "src/removed.ts": "export const removed = 1;\n",
    });
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-m", "initial"]);
    const initialHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf-8",
    }).trim();
    assert.equal(initialHead.length, 64);
    assert.equal(getGitObjectFormat(cwd), "sha256");

    const first = buildIndex(cwd, { write: true });
    assert.equal(first.gitRevision, initialHead);
    assert.match(first.gitRevision!, /^[0-9a-f]{64}$/);
    assert.ok(first.routes.some((r) => r.path === "/users"));
    const files = first.stats.files;

    const cached = buildIndex(cwd, { write: true });
    assert.equal(cached.stats.filesRead, 0);
    assert.equal(cached.stats.filesHashed, 0);
    assert.equal(cached.stats.metadataCacheHits, files);

    mkdirSync(join(cwd, "src", "app", "accounts"), { recursive: true });
    git(cwd, ["mv", "src/app/users/route.ts", "src/app/accounts/route.ts"]);
    git(cwd, ["rm", "src/removed.ts"]);
    writeFileSync(join(cwd, "src/keep.ts"), "export const keep = 2;\n");
    git(cwd, ["add", "src/keep.ts"]);
    git(cwd, ["commit", "-m", "rename route, delete file, update keep"]);
    const nextHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf-8",
    }).trim();
    assert.equal(nextHead.length, 64);

    const changeSet = getGitChangeSet(cwd, initialHead);
    assert.equal(changeSet.available, true);
    assert.equal(changeSet.revision, nextHead);
    assert.equal(changeSet.reliable, true);
    assert.deepEqual(changeSet.workingTreePaths, []);
    assert.deepEqual(changeSet.revisionPaths, [
      "src/app/accounts/route.ts",
      "src/app/users/route.ts",
      "src/keep.ts",
      "src/removed.ts",
    ]);

    const fullDiff = getGitDiffSince(cwd, initialHead);
    const abbreviatedDiff = getGitDiffSince(cwd, initialHead.slice(0, 12));
    assert.deepEqual(abbreviatedDiff, fullDiff);
    assert.ok(
      fullDiff.some(
        (c) =>
          c.status === "renamed" &&
          c.oldPath === "src/app/users/route.ts" &&
          c.path === "src/app/accounts/route.ts",
      ),
    );
    assert.ok(fullDiff.some((c) => c.status === "deleted" && c.path === "src/removed.ts"));

    const second = buildIndex(cwd, { write: true });
    assert.equal(second.gitRevision, nextHead);
    assert.equal(second.files["src/app/users/route.ts"], undefined);
    assert.equal(second.files["src/removed.ts"], undefined);
    const renamed = second.files["src/app/accounts/route.ts"]!;
    assert.ok(renamed.routes.some((r) => r.method === "GET" && r.path === "/accounts"));
    assert.equal(second.routes.some((r) => r.path === "/users"), false);
    assert.ok(second.routes.some((r) => r.path === "/accounts"));
    assert.equal(second.stats.filesRead, 2);
    assert.equal(second.stats.filesHashed, 2);
    assert.equal(second.stats.parsedFiles, 2);
    assert.equal(second.stats.metadataCacheHits, second.stats.files - 2);

    const unchanged = buildIndex(cwd, { write: true });
    assert.equal(unchanged.stats.filesRead, 0);
    assert.equal(unchanged.stats.filesHashed, 0);
    assert.equal(unchanged.stats.parsedFiles, 0);
    assert.equal(unchanged.stats.metadataCacheHits, unchanged.stats.files);
    assert.equal(unchanged.gitRevision, nextHead);
  } finally {
    cleanupTemp(cwd);
  }
});

test("abbreviated persisted SHA-256 revision triggers conservative fallback and canonical rewrite", (t) => {
  const cwd = makeTempRepo();
  try {
    try {
      git(cwd, ["init", "--object-format=sha256"]);
    } catch {
      t.skip(
        "installed Git does not support SHA-256 repositories (git init --object-format=sha256 failed)",
      );
      return;
    }
    git(cwd, ["config", "user.email", "test@example.com"]);
    git(cwd, ["config", "user.name", "Test"]);
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "sha256-abbrev-fixture" }),
      "src/app.ts": "export const app = 1;\n",
      "src/other.ts": "export const other = 2;\n",
    });
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-m", "initial"]);
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf-8",
    }).trim();
    assert.equal(head.length, 64);

    const first = buildIndex(cwd, { write: true });
    assert.equal(first.gitRevision, head);
    const files = first.stats.files;
    const abbreviated = head.slice(0, 40);
    assert.equal(resolveGitRevision(cwd, abbreviated), head);
    assert.equal(getGitChangeSet(cwd, abbreviated).reliable, false);

    const index = readIndex(cwd)!;
    index.gitRevision = abbreviated;
    assert.equal(writeIndex(cwd, index), true);

    const recovered = buildIndex(cwd, { write: true });
    assert.equal(recovered.stats.filesRead, files);
    assert.equal(recovered.stats.filesHashed, files);
    assert.equal(recovered.stats.metadataCacheHits, 0);
    assert.equal(recovered.stats.metadataCacheMisses, files);
    assert.equal(recovered.stats.parsedFiles, 0);
    assert.equal(recovered.gitRevision, head);
    assert.match(recovered.gitRevision!, /^[0-9a-f]{64}$/);

    const cached = buildIndex(cwd, { write: true });
    assert.equal(cached.stats.filesRead, 0);
    assert.equal(cached.stats.filesHashed, 0);
    assert.equal(cached.stats.metadataCacheHits, files);
    assert.equal(cached.gitRevision, head);
  } finally {
    cleanupTemp(cwd);
  }
});
