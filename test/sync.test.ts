import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { initService } from "../src/init.ts";
import { loadManifest, analyzeDocument } from "../src/documents.ts";
import { readIndex } from "../src/indexer.ts";
import {
  isInitialized,
  reviewService,
  statusService,
  syncService,
} from "../src/sync.ts";
import {
  makeTempRepo,
  cleanupTemp,
  writeAuthFixture,
  writeFiles,
  readRepoFile,
} from "./helpers.ts";

function setup() {
  const cwd = makeTempRepo();
  writeAuthFixture(cwd);
  initService(cwd);
  return cwd;
}

test("init marks docs unverified; review records explicit semantic attestation", () => {
  const cwd = setup();
  try {
    assert.equal(isInitialized(cwd), true);
    const initial = loadManifest(cwd)!;
    assert.equal(initial.documents["docs/OVERVIEW.md"]!.verification.state, "unverified");

    const before = readRepoFile(cwd, "docs/OVERVIEW.md");
    const reviewed = reviewService(cwd, ["docs/OVERVIEW.md"]);
    assert.equal(reviewed.reviewed.length, 1);
    assert.equal(reviewed.reviewed[0]!.state, "verified");

    const manifest = loadManifest(cwd)!;
    const doc = manifest.documents["docs/OVERVIEW.md"]!;
    assert.equal(doc.verification.state, "verified");
    assert.equal(doc.verification.reviewedBy, "agent");
    assert.ok(doc.verification.reviewedAt);
    assert.ok(doc.verification.reviewedSources);
    assert.ok(Object.keys(doc.verification.reviewedSources!).length > 0);
    // Review never rewrites documentation or uses a timestamp as proof.
    assert.equal(readRepoFile(cwd, "docs/OVERVIEW.md"), before);
    assert.equal(doc.metadata.lastUpdated, "2026-01-01");
  } finally {
    cleanupTemp(cwd);
  }
});

test("sync flags affected docs when associated source changes, without clearing review", () => {
  const cwd = setup();
  try {
    reviewService(cwd, ["docs/OVERVIEW.md"]);
    writeFiles(cwd, {
      "src/auth/auth.service.ts": `export class AuthService { login() { return null; } }\n`,
    });

    const snapshot = syncService(cwd);
    const doc = snapshot.manifest.documents["docs/OVERVIEW.md"]!;
    assert.equal(doc.verification.state, "needs-review");
    // Attestation metadata is preserved, not silently cleared.
    assert.ok(doc.verification.reviewedAt);
    assert.equal(snapshot.report.documents.needsReview >= 1, true);
    const attention = snapshot.report.needsAttention.find((d) => d.path === "docs/OVERVIEW.md");
    assert.ok(attention);
    assert.ok(attention!.reasons.some((r) => /auth\.service\.ts changed/.test(r)));
    assert.ok(snapshot.changedFiles.some((c) => c.path === "src/auth/auth.service.ts" && c.status === "modified"));
    // Sync does not update the doc timestamp to fake freshness.
    const raw = readRepoFile(cwd, "docs/OVERVIEW.md")!;
    assert.match(raw, /> \*\*Last Updated:\*\* 2026-01-01/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("editing a reviewed document marks it needs-review", () => {
  const cwd = setup();
  try {
    reviewService(cwd, ["docs/OVERVIEW.md"]);
    const raw = readRepoFile(cwd, "docs/OVERVIEW.md")!;
    writeFileSync(join(cwd, "docs/OVERVIEW.md"), raw + "\nNew paragraph.\n");
    const snapshot = syncService(cwd);
    const doc = snapshot.manifest.documents["docs/OVERVIEW.md"]!;
    assert.equal(doc.verification.state, "needs-review");
    const attention = snapshot.report.needsAttention.find((d) => d.path === "docs/OVERVIEW.md")!;
    assert.ok(attention.reasons.some((r) => /document changed since review/.test(r)));
  } finally {
    cleanupTemp(cwd);
  }
});

test("broken links, missing files and missing symbols are structural invalid states", () => {
  const cwd = setup();
  try {
    writeFiles(cwd, {
      "docs/BROKEN.md": `# Broken

> **Purpose:** Broken refs doc.
>
> **Sources:** src/auth/auth.service.ts#NoSuchSymbol, src/does-not-exist.ts

## Content

[missing link](missing.md)
`,
    });
    const snapshot = syncService(cwd);
    const doc = snapshot.manifest.documents["docs/BROKEN.md"]!;
    assert.equal(doc.verification.state, "invalid");
    assert.ok(doc.structural.issues.some((i) => i.kind === "missing-symbol"));
    assert.ok(doc.structural.issues.some((i) => i.kind === "missing-file"));
    assert.ok(doc.structural.issues.some((i) => i.kind === "broken-link"));
    assert.ok(snapshot.report.brokenLinks >= 1);

    // Explicit review cannot override structural invalidity.
    const reviewed = reviewService(cwd, ["docs/BROKEN.md"]);
    assert.equal(reviewed.reviewed[0]!.state, "invalid");
    assert.ok(reviewed.reviewed[0]!.issueCount >= 3);
  } finally {
    cleanupTemp(cwd);
  }
});

test("sync detects deleted and renamed source files", () => {
  const cwd = setup();
  try {
    rmSync(join(cwd, "src/auth/auth.controller.ts"));
    const afterDelete = syncService(cwd);
    assert.ok(afterDelete.changedFiles.some((c) => c.path === "src/auth/auth.controller.ts" && c.status === "deleted"));
    assert.equal(
      afterDelete.manifest.documents["docs/OVERVIEW.md"]!.verification.state,
      "unverified",
    );

    renameSync(
      join(cwd, "src/models/user.ts"),
      join(cwd, "src/models/account.ts"),
    );
    const afterRename = syncService(cwd);
    const renamed = afterRename.changedFiles.find((c) => c.status === "renamed");
    assert.ok(renamed);
    assert.equal(renamed!.path, "src/models/account.ts");
    assert.equal(renamed!.oldPath, "src/models/user.ts");
  } finally {
    cleanupTemp(cwd);
  }
});

test("sync detects git committed and working tree changes since last revision", () => {
  const cwd = setup();
  try {
    const git = (args: string[]) =>
      execFileSync("git", args, {
        cwd,
        stdio: ["ignore", "ignore", "ignore"],
      });
    git(["init"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    git(["add", "."]);
    git(["commit", "-m", "initial"]);
    // Refresh baseline revision after commit.
    syncService(cwd);

    writeFiles(cwd, { "src/auth/auth.service.ts": "export const changed = true;\n" });
    const snapshot = statusService(cwd);
    assert.ok(snapshot.changedFiles.some((c) => c.path === "src/auth/auth.service.ts"));
  } finally {
    cleanupTemp(cwd);
  }
});

test("dry-run sync does not write metadata and scoped sync filters attention", () => {
  const cwd = setup();
  try {
    const before = readRepoFile(cwd, ".docgraph/manifest.json")!;
    const dry = syncService(cwd, { dryRun: true });
    assert.equal(readRepoFile(cwd, ".docgraph/manifest.json"), before);
    assert.ok(dry.report);

    const scoped = syncService(cwd, { path: "docs/OVERVIEW.md" });
    assert.deepEqual(scoped.report.needsAttention.map((d) => d.path), ["docs/OVERVIEW.md"]);
    assert.throws(() => syncService(cwd, { path: "docs/NOPE.md" }));
  } finally {
    cleanupTemp(cwd);
  }
});

test("manifest reflects source hashes and structural validation is separate from state", () => {
  const cwd = setup();
  try {
    const index = readIndex(cwd)!;
    const manifest = loadManifest(cwd)!;
    const doc = manifest.documents["docs/OVERVIEW.md"]!;
    assert.ok(doc.sources.includes("src/auth/auth.service.ts"));
    assert.ok(doc.sources.includes("src/models/user.ts"));
    const recomputed = analyzeDocument(
      cwd,
      "docs/OVERVIEW.md",
      readRepoFile(cwd, "docs/OVERVIEW.md")!,
      index,
      doc,
    );
    assert.equal(recomputed.structural.valid, true);
    assert.equal(recomputed.verification.state, "unverified");
  } finally {
    cleanupTemp(cwd);
  }
});
