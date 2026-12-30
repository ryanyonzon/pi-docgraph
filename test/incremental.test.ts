import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { fingerprintSourceFile } from "../src/documents.ts";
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
