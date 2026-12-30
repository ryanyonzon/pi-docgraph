import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

import {
  getGitChangeSet,
  getGitDiffSince,
  getGitObjectFormat,
  getGitRevision,
  isCanonicalGitBaseline,
  isValidGitRevision,
  resolveGitRevision,
  type GitObjectFormat,
} from "../src/git.ts";
import { buildIndex, readIndex, writeIndex } from "../src/indexer.ts";
import { cleanupTemp, makeTempRepo, writeFiles } from "./helpers.ts";

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", args, {
    cwd,
    input,
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "ignore"],
    maxBuffer: 32 * 1024 * 1024,
  });
}

function initGit(cwd: string, format?: GitObjectFormat): boolean {
  try {
    git(cwd, ["init", ...(format ? [`--object-format=${format}`] : [])]);
  } catch {
    return false;
  }
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Test"]);
  return true;
}

function commitAll(cwd: string, message: string): string {
  git(cwd, ["add", "."]);
  git(cwd, ["commit", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]).trim();
}

function findUnusedPrefix(cwd: string, length = 7): string {
  const objects = git(cwd, [
    "cat-file",
    "--batch-all-objects",
    "--batch-check=%(objectname)",
  ]);
  const prefixes = new Set(
    objects
      .split("\n")
      .filter(Boolean)
      .map((id) => id.slice(0, length)),
  );
  for (let i = 0; ; i++) {
    const candidate = i.toString(16).padStart(length, "0");
    if (!prefixes.has(candidate)) return candidate;
  }
}

function createAmbiguousBlobPrefix(
  cwd: string,
  algorithm: GitObjectFormat = "sha1",
): string {
  const seen = new Map<string, string>();
  for (let i = 0; i < 500_000; i++) {
    const data = `ambiguous-${i}\n`;
    const objectId = createHash(algorithm)
      .update(`blob ${Buffer.byteLength(data)}\0${data}`)
      .digest("hex");
    const prefix = objectId.slice(0, 7);
    const previous = seen.get(prefix);
    if (previous !== undefined) {
      git(cwd, ["hash-object", "-w", "--stdin"], previous);
      git(cwd, ["hash-object", "-w", "--stdin"], data);
      return prefix;
    }
    seen.set(prefix, data);
  }
  throw new Error("failed to create ambiguous short object ID");
}

test("SHA-1 revision validation and resolution support abbreviations", () => {
  const sha1 = makeTempRepo();
  try {
    assert.equal(initGit(sha1), true);
    writeFiles(sha1, { "file.txt": "sha1\n" });
    const fullSha1 = commitAll(sha1, "sha1 initial");
    assert.equal(fullSha1.length, 40);
    assert.equal(getGitObjectFormat(sha1), "sha1");
    assert.equal(getGitRevision(sha1), fullSha1);
    assert.equal(resolveGitRevision(sha1, fullSha1), fullSha1);
    assert.equal(resolveGitRevision(sha1, fullSha1.slice(0, 7)), fullSha1);
    assert.equal(resolveGitRevision(sha1, fullSha1.toUpperCase()), fullSha1);
    assert.equal(isCanonicalGitBaseline(sha1, fullSha1), true);
    assert.equal(isCanonicalGitBaseline(sha1, fullSha1.toUpperCase()), true);
    assert.equal(isCanonicalGitBaseline(sha1, fullSha1.slice(0, 7)), false);
    assert.equal(isCanonicalGitBaseline(sha1, fullSha1.slice(0, 39)), false);
    assert.equal(resolveGitRevision(sha1, fullSha1.slice(0, 6)), null);
    assert.equal(resolveGitRevision(sha1, "a".repeat(41)), null);
    assert.equal(isValidGitRevision(fullSha1, "sha1"), true);
    assert.equal(isValidGitRevision(fullSha1.slice(0, 6), "sha1"), false);
    const ambiguous = createAmbiguousBlobPrefix(sha1, "sha1");
    assert.notEqual(ambiguous, fullSha1.slice(0, 7));
    assert.equal(resolveGitRevision(sha1, ambiguous), null);
    assert.equal(resolveGitRevision(sha1, fullSha1), fullSha1);
  } finally {
    cleanupTemp(sha1);
  }
});

test("SHA-256 revision validation and resolution support abbreviations", (t) => {
  const sha256 = makeTempRepo();
  try {
    if (!initGit(sha256, "sha256")) {
      t.skip(
        "installed Git does not support SHA-256 repositories (git init --object-format=sha256 failed)",
      );
      return;
    }
    writeFiles(sha256, { "file.txt": "sha256\n" });
    const fullSha256 = commitAll(sha256, "sha256 initial");
    assert.equal(fullSha256.length, 64);
    assert.equal(getGitObjectFormat(sha256), "sha256");
    assert.equal(getGitRevision(sha256), fullSha256);
    assert.equal(resolveGitRevision(sha256, fullSha256), fullSha256);
    assert.equal(resolveGitRevision(sha256, fullSha256.slice(0, 7)), fullSha256);
    assert.equal(resolveGitRevision(sha256, fullSha256.slice(0, 40)), fullSha256);
    assert.equal(isCanonicalGitBaseline(sha256, fullSha256), true);
    assert.equal(isCanonicalGitBaseline(sha256, fullSha256.toUpperCase()), true);
    assert.equal(isCanonicalGitBaseline(sha256, fullSha256.slice(0, 7)), false);
    assert.equal(isCanonicalGitBaseline(sha256, fullSha256.slice(0, 40)), false);
    assert.equal(isCanonicalGitBaseline(sha256, "a".repeat(40)), false);
    assert.equal(resolveGitRevision(sha256, fullSha256.slice(0, 6)), null);
    assert.equal(resolveGitRevision(sha256, "a".repeat(65)), null);
    assert.equal(isValidGitRevision(fullSha256, "sha256"), true);
    assert.equal(isValidGitRevision(fullSha256, "sha1"), false);
    assert.equal(isValidGitRevision(fullSha256.slice(0, 6), "sha256"), false);
    const ambiguousSha256 = createAmbiguousBlobPrefix(sha256, "sha256");
    assert.notEqual(ambiguousSha256, fullSha256.slice(0, 7));
    assert.equal(resolveGitRevision(sha256, ambiguousSha256), null);
    assert.equal(resolveGitRevision(sha256, fullSha256), fullSha256);
  } finally {
    cleanupTemp(sha256);
  }
});

test("invalid, missing, unresolvable, and non-commit revisions are rejected", () => {
  const cwd = makeTempRepo();
  try {
    assert.equal(initGit(cwd), true);
    writeFiles(cwd, { "file.txt": "initial\n" });
    const full = commitAll(cwd, "initial");
    const blob = git(cwd, ["rev-parse", "HEAD:file.txt"]).trim();
    const unused = findUnusedPrefix(cwd, 7);

    const invalid = [
      "",
      "not-hex",
      "123456g",
      full.slice(0, 6),
      "a".repeat(41),
      "f".repeat(40),
      unused,
      blob,
      "HEAD",
    ];
    for (const revision of invalid) {
      assert.equal(resolveGitRevision(cwd, revision), null, revision);
      const changeSet = getGitChangeSet(cwd, revision);
      assert.equal(changeSet.available, true, revision);
      assert.equal(changeSet.reliable, false, revision);
      assert.deepEqual(changeSet.revisionPaths, [], revision);
      assert.deepEqual(getGitDiffSince(cwd, revision), [], revision);
    }
    assert.equal(getGitChangeSet(cwd, 1234567 as unknown as string).reliable, false);
    assert.equal(getGitChangeSet(cwd, null).reliable, false);
    assert.equal(getGitChangeSet(cwd, full).reliable, true);
  } finally {
    cleanupTemp(cwd);
  }
});

test("malformed persisted Git revision metadata triggers conservative fallback", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "fallback-fixture" }),
      "src/app.ts": "export const app = 1;\n",
      "src/other.ts": "export const other = 2;\n",
    });
    assert.equal(initGit(cwd), true);
    commitAll(cwd, "initial");
    const first = buildIndex(cwd, { write: true });
    const head = first.gitRevision!;
    assert.equal(head.length, 40);
    const blob = git(cwd, ["rev-parse", "HEAD:src/app.ts"]).trim();
    const unused = findUnusedPrefix(cwd, 7);

    const malformed: unknown[] = [
      "",
      "not-hex",
      "abc",
      head.slice(0, 6),
      head.slice(0, 7),
      head.slice(0, 39),
      "a".repeat(41),
      "a".repeat(64),
      "0".repeat(40),
      unused,
      blob,
      1234567,
    ];
    for (const invalid of malformed) {
      assert.equal(getGitChangeSet(cwd, invalid as string).reliable, false);
      const index = readIndex(cwd)!;
      index.gitRevision = invalid as string;
      assert.equal(writeIndex(cwd, index), true);

      const next = buildIndex(cwd, { write: true });
      assert.equal(next.stats.filesRead, first.stats.files);
      assert.equal(next.stats.filesHashed, first.stats.files);
      assert.equal(next.stats.metadataCacheHits, 0);
      assert.equal(next.stats.metadataCacheMisses, first.stats.files);
      assert.equal(next.gitRevision, head);
      assert.deepEqual(next.files, first.files);

      const cached = buildIndex(cwd, { write: true });
      assert.equal(cached.stats.filesRead, 0);
      assert.equal(cached.stats.filesHashed, 0);
      assert.equal(cached.stats.metadataCacheHits, first.stats.files);
      assert.equal(cached.gitRevision, head);
    }
  } finally {
    cleanupTemp(cwd);
  }
});

test("mixed Git object-format revision metadata is never trusted across repositories", (t) => {
  const sha1 = makeTempRepo();
  const sha256 = makeTempRepo();
  try {
    if (!initGit(sha256, "sha256")) {
      t.skip(
        "installed Git does not support SHA-256 repositories (git init --object-format=sha256 failed)",
      );
      return;
    }
    writeFiles(sha1, {
      "package.json": JSON.stringify({ name: "sha1-fixture" }),
      "src/app.ts": "export const format = 'sha1';\n",
    });
    assert.equal(initGit(sha1), true);
    commitAll(sha1, "sha1 initial");
    const firstSha1 = buildIndex(sha1, { write: true });
    const sha1Revision = firstSha1.gitRevision!;
    assert.equal(sha1Revision.length, 40);
    writeFiles(sha256, {
      "package.json": JSON.stringify({ name: "sha256-fixture" }),
      "src/app.ts": "export const format = 'sha256';\n",
    });
    commitAll(sha256, "sha256 initial");
    const firstSha256 = buildIndex(sha256, { write: true });
    const sha256Revision = firstSha256.gitRevision!;
    assert.equal(sha256Revision.length, 64);

    assert.equal(resolveGitRevision(sha1, sha256Revision), null);
    assert.equal(resolveGitRevision(sha256, sha1Revision), null);
    assert.equal(getGitChangeSet(sha1, sha256Revision).reliable, false);
    assert.equal(getGitChangeSet(sha256, sha1Revision).reliable, false);

    const sha1Index = readIndex(sha1)!;
    sha1Index.gitRevision = sha256Revision;
    assert.equal(writeIndex(sha1, sha1Index), true);
    const sha1Fallback = buildIndex(sha1, { write: true });
    assert.equal(sha1Fallback.stats.filesRead, firstSha1.stats.files);
    assert.equal(sha1Fallback.stats.metadataCacheHits, 0);
    assert.equal(sha1Fallback.gitRevision, sha1Revision);

    const sha256Index = readIndex(sha256)!;
    sha256Index.gitRevision = sha1Revision;
    assert.equal(writeIndex(sha256, sha256Index), true);
    const sha256Fallback = buildIndex(sha256, { write: true });
    assert.equal(sha256Fallback.stats.filesRead, firstSha256.stats.files);
    assert.equal(sha256Fallback.stats.metadataCacheHits, 0);
    assert.equal(sha256Fallback.gitRevision, sha256Revision);
  } finally {
    cleanupTemp(sha1);
    cleanupTemp(sha256);
  }
});
