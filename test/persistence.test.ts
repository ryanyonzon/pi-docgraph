import { test } from "node:test";
import assert from "node:assert/strict";
import fs, {
  chmodSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

import { initService } from "../src/init.ts";
import { loadManifest } from "../src/documents.ts";
import { buildIndex, readIndex, writeIndex } from "../src/indexer.ts";
import { writeGenerated } from "../src/security.ts";
import { reviewService, syncService } from "../src/sync.ts";
import {
  makeTempRepo,
  cleanupTemp,
  writeAuthFixture,
  writeFiles,
  readRepoFile,
} from "./helpers.ts";

function setupInitialized(): string {
  const cwd = makeTempRepo();
  writeAuthFixture(cwd);
  initService(cwd);
  return cwd;
}

function tempFilesIn(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.endsWith(".tmp"));
}

test("init fails when index or manifest persistence fails and cleans temp files", () => {
  const indexFailure = makeTempRepo();
  try {
    writeFiles(indexFailure, { "src/index.ts": "export const app = 1;\n" });
    mkdirSync(join(indexFailure, ".docgraph", "index.json"), { recursive: true });
    assert.throws(() => initService(indexFailure), /index/i);
    assert.equal(readRepoFile(indexFailure, ".docgraph/manifest.json"), null);
    assert.deepEqual(tempFilesIn(join(indexFailure, ".docgraph")), []);
  } finally {
    cleanupTemp(indexFailure);
  }

  const manifestFailure = makeTempRepo();
  try {
    writeFiles(manifestFailure, { "src/index.ts": "export const app = 1;\n" });
    mkdirSync(join(manifestFailure, ".docgraph", "manifest.json"), { recursive: true });
    assert.throws(() => initService(manifestFailure), /manifest/i);
    assert.ok(readRepoFile(manifestFailure, ".docgraph/index.json"));
    assert.deepEqual(tempFilesIn(join(manifestFailure, ".docgraph")), []);
  } finally {
    cleanupTemp(manifestFailure);
  }
});

test("sync fails when index or manifest persistence fails", () => {
  const indexFailure = setupInitialized();
  try {
    rmSync(join(indexFailure, ".docgraph", "index.json"));
    mkdirSync(join(indexFailure, ".docgraph", "index.json"));
    assert.throws(() => syncService(indexFailure), /index/i);
    assert.deepEqual(tempFilesIn(join(indexFailure, ".docgraph")), []);
  } finally {
    cleanupTemp(indexFailure);
  }

  const manifestFailure = setupInitialized();
  try {
    rmSync(join(manifestFailure, ".docgraph", "manifest.json"));
    mkdirSync(join(manifestFailure, ".docgraph", "manifest.json"));
    assert.throws(() => syncService(manifestFailure), /manifest/i);
    assert.deepEqual(tempFilesIn(join(manifestFailure, ".docgraph")), []);
  } finally {
    cleanupTemp(manifestFailure);
  }
});

test("review does not report or persist verified state when persistence fails", () => {
  const indexFailure = setupInitialized();
  try {
    assert.equal(
      loadManifest(indexFailure)!.documents["docs/OVERVIEW.md"]!.verification.state,
      "unverified",
    );
    rmSync(join(indexFailure, ".docgraph", "index.json"));
    mkdirSync(join(indexFailure, ".docgraph", "index.json"));
    assert.throws(() => reviewService(indexFailure, ["docs/OVERVIEW.md"]), /index/i);
    assert.equal(
      loadManifest(indexFailure)!.documents["docs/OVERVIEW.md"]!.verification.state,
      "unverified",
    );
    assert.deepEqual(tempFilesIn(join(indexFailure, ".docgraph")), []);
  } finally {
    cleanupTemp(indexFailure);
  }

  const manifestFailure = setupInitialized();
  try {
    rmSync(join(manifestFailure, ".docgraph", "manifest.json"));
    mkdirSync(join(manifestFailure, ".docgraph", "manifest.json"));
    assert.throws(() => reviewService(manifestFailure, ["docs/OVERVIEW.md"]), /manifest/i);
    assert.deepEqual(tempFilesIn(join(manifestFailure, ".docgraph")), []);
  } finally {
    cleanupTemp(manifestFailure);
  }
});

test("atomic writes handle nested destinations and clean up when the target is unusable", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    const index = buildIndex(cwd, { write: false });
    assert.equal(writeGenerated(cwd, ".docgraph/nested/deep/a.json", "first"), true);
    assert.equal(writeGenerated(cwd, ".docgraph/nested/deep/a.json", "second"), true);
    assert.equal(readRepoFile(cwd, ".docgraph/nested/deep/a.json"), "second");

    assert.equal(writeIndex(cwd, index), true);
    rmSync(join(cwd, ".docgraph", "index.json"));
    mkdirSync(join(cwd, ".docgraph", "index.json", "keep"), { recursive: true });
    writeFileSync(join(cwd, ".docgraph", "index.json", "keep", "file.txt"), "keep\n");
    assert.equal(writeIndex(cwd, index), false);
    assert.equal(
      readRepoFile(cwd, ".docgraph/index.json/keep/file.txt"),
      "keep\n",
    );
    assert.deepEqual(tempFilesIn(join(cwd, ".docgraph")), []);
  } finally {
    cleanupTemp(cwd);
  }
});

test("permission errors fail persistence cleanly and preserve existing metadata", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("permission checks are unreliable when running as root");
    return;
  }
  const cwd = makeTempRepo();
  const docgraph = join(cwd, ".docgraph");
  try {
    writeAuthFixture(cwd);
    const index = buildIndex(cwd, { write: false });
    assert.equal(writeIndex(cwd, index), true);
    const before = readRepoFile(cwd, ".docgraph/index.json");

    chmodSync(docgraph, 0o555);
    try {
      assert.equal(writeIndex(cwd, index), false);
      assert.equal(readRepoFile(cwd, ".docgraph/index.json"), before);
      assert.deepEqual(tempFilesIn(docgraph), []);
    } finally {
      chmodSync(docgraph, 0o755);
    }
  } finally {
    try {
      chmodSync(docgraph, 0o755);
    } catch {
      /* already restored or removed */
    }
    cleanupTemp(cwd);
  }
});

test("sync recovers after index persistence succeeds and manifest persistence fails", () => {
  const cwd = setupInitialized();
  const originalRename = fs.renameSync;
  const restoreRename = () => {
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
  };
  try {
    const docPath = "docs/OVERVIEW.md";
    const sourcePath = "src/auth/auth.service.ts";
    reviewService(cwd, [docPath]);
    const initialManifest = loadManifest(cwd)!;
    const initialManifestRaw = readRepoFile(cwd, ".docgraph/manifest.json")!;
    const initialDoc = initialManifest.documents[docPath]!;
    assert.equal(initialDoc.verification.state, "verified");
    const initialSourceHash = initialDoc.sourceFingerprints[sourcePath];
    assert.ok(initialSourceHash);

    writeFiles(cwd, {
      [sourcePath]: `export class AuthService { login() { return "changed"; } }\n`,
    });

    let indexRenames = 0;
    let manifestRenames = 0;
    const renameWithManifestFailure: typeof fs.renameSync = (src, dest) => {
      const destination = String(dest);
      if (destination.endsWith(`${join(".docgraph", "manifest.json")}`)) {
        manifestRenames++;
        throw new Error("injected manifest persistence failure");
      }
      if (destination.endsWith(`${join(".docgraph", "index.json")}`)) indexRenames++;
      return originalRename(src, dest);
    };
    fs.renameSync = renameWithManifestFailure;
    syncBuiltinESMExports();
    try {
      assert.throws(() => syncService(cwd), /manifest/i);
    } finally {
      restoreRename();
    }
    assert.ok(indexRenames >= 1, "index persistence should have succeeded");
    assert.ok(manifestRenames >= 1, "manifest persistence should have been attempted");

    // Existing manifest remains intact and no temp/corrupt files are left.
    assert.equal(readRepoFile(cwd, ".docgraph/manifest.json"), initialManifestRaw);
    assert.equal(loadManifest(cwd)!.documents[docPath]!.verification.state, "verified");
    assert.deepEqual(tempFilesIn(join(cwd, ".docgraph")), []);
    const updatedIndex = readIndex(cwd)!;
    assert.notEqual(updatedIndex.files[sourcePath]!.hash, initialSourceHash);

    // Recovery: subsequent sync reconciles the newer index with the older
    // manifest, detects the changed source, and requires explicit review.
    const recovered = syncService(cwd);
    const recoveredDoc = recovered.manifest.documents[docPath]!;
    assert.equal(recoveredDoc.verification.state, "needs-review");
    assert.notEqual(recoveredDoc.sourceFingerprints[sourcePath], initialSourceHash);
    assert.ok(
      recovered.changedFiles.some(
        (change) => change.path === sourcePath && change.status === "modified",
      ),
    );
    assert.ok(
      recovered.report.needsAttention
        .find((d) => d.path === docPath)!
        .reasons.some((reason) => reason.includes(`${sourcePath} changed`)),
    );
    assert.notEqual(recoveredDoc.verification.state, "verified");

    const reviewed = reviewService(cwd, [docPath]);
    assert.equal(reviewed.reviewed[0]!.state, "verified");
    const finalDoc = loadManifest(cwd)!.documents[docPath]!;
    assert.equal(finalDoc.verification.state, "verified");
    assert.equal(
      finalDoc.verification.reviewedSources?.[sourcePath],
      recoveredDoc.sourceFingerprints[sourcePath],
    );
    assert.deepEqual(tempFilesIn(join(cwd, ".docgraph")), []);
  } finally {
    restoreRename();
    cleanupTemp(cwd);
  }
});
