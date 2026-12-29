import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import {
  isSecretPath,
  resolveRepoPath,
  safeReadFile,
  safeWriteFile,
  writeGenerated,
  writeNewDoc,
} from "../src/security.ts";
import { buildIndex } from "../src/indexer.ts";
import {
  makeTempRepo,
  cleanupTemp,
  writeFiles,
  readRepoFile,
} from "./helpers.ts";

test("resolveRepoPath rejects traversal and absolute paths", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, { "src/a.ts": "export const a = 1;\n" });
    assert.throws(() => resolveRepoPath(cwd, "../outside.txt"));
    assert.throws(() => resolveRepoPath(cwd, "src/../../outside.txt"));
    assert.throws(() => resolveRepoPath(cwd, "/etc/passwd"));
    assert.throws(() => resolveRepoPath(cwd, "a\0b"));
    assert.equal(resolveRepoPath(cwd, "src/a.ts"), join(cwd, "src/a.ts"));
  } finally {
    cleanupTemp(cwd);
  }
});

test("resolveRepoPath rejects symlinks escaping the repository", () => {
  const cwd = makeTempRepo();
  const outside = makeTempRepo();
  try {
    writeFileSync(join(outside, "secret.txt"), "outside\n");
    mkdirSync(join(cwd, "src"), { recursive: true });
    symlinkSync(join(outside, "secret.txt"), join(cwd, "src", "link.txt"));
    mkdirSync(join(cwd, "docs"), { recursive: true });
    symlinkSync(outside, join(cwd, "linked-dir"));
    symlinkSync(outside, join(cwd, "docs", "escaped"));

    assert.throws(() => resolveRepoPath(cwd, "src/link.txt"));
    assert.throws(() => resolveRepoPath(cwd, "linked-dir/secret.txt"));
    assert.throws(() => resolveRepoPath(cwd, "docs/escaped/secret.txt"));
    assert.equal(safeReadFile(cwd, "src/link.txt"), null);
    assert.equal(safeWriteFile(cwd, "docs/escaped/x.md", "x"), false);
    assert.equal(existsSync(join(outside, "x.md")), false);

    // Dangling symlinks must be rejected too (never create the outside target).
    symlinkSync(join(outside, "new-file.md"), join(cwd, "docs", "dangling.md"));
    assert.throws(() => resolveRepoPath(cwd, "docs/dangling.md"));
    assert.equal(safeWriteFile(cwd, "docs/dangling.md", "x"), false);
    assert.equal(existsSync(join(outside, "new-file.md")), false);
  } finally {
    cleanupTemp(cwd);
    cleanupTemp(outside);
  }
});

test("writes are restricted to generated metadata and documentation locations", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, { "src/app.ts": "export const app = 1;\n" });
    assert.equal(safeWriteFile(cwd, "src/app.ts", "hacked"), false);
    assert.equal(readRepoFile(cwd, "src/app.ts"), "export const app = 1;\n");

    assert.equal(writeGenerated(cwd, ".docgraph/index.json", "{}"), true);
    assert.equal(writeGenerated(cwd, "src/other.ts", "x"), false);
    assert.equal(existsSync(join(cwd, "src/other.ts")), false);

    assert.equal(writeNewDoc(cwd, "docs/NEW.md", "# New\n"), true);
    assert.equal(writeNewDoc(cwd, "docs/NEW.md", "# Overwrite\n"), false);
    assert.equal(readRepoFile(cwd, "docs/NEW.md"), "# New\n");
    assert.equal(writeNewDoc(cwd, "src/NEW.md", "# No\n"), false);
  } finally {
    cleanupTemp(cwd);
  }
});

test("secret paths are detected and excluded from indexing", () => {
  assert.equal(isSecretPath(".env"), true);
  assert.equal(isSecretPath(".env.local"), true);
  assert.equal(isSecretPath(".env.example"), false);
  assert.equal(isSecretPath("keys/server.key"), true);
  assert.equal(isSecretPath("config/credentials.json"), true);
  assert.equal(isSecretPath(".aws/credentials"), true);
  assert.equal(isSecretPath("src/auth/auth.service.ts"), false);

  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      ".env": "SECRET_VALUE=should-never-appear\n",
      ".env.example": "SECRET_VALUE=\n",
      "src/index.ts": "export const x = process.env.SECRET_VALUE;\n",
      "keys/private.pem": "-----BEGIN PRIVATE KEY-----\n",
    });
    const index = buildIndex(cwd, { write: false });
    const serialized = JSON.stringify(index);
    assert.doesNotMatch(serialized, /should-never-appear/);
    assert.doesNotMatch(serialized, /BEGIN PRIVATE KEY/);
    assert.ok(index.files["src/index.ts"]);
    assert.ok(index.envVars["SECRET_VALUE"]);
  } finally {
    cleanupTemp(cwd);
  }
});
