import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

import { loadConfig } from "../src/config.ts";
import { buildContext } from "../src/context.ts";
import { loadManifest, loadManifestDetailed } from "../src/documents.ts";
import { buildIndex, buildIndexWithSearch, readIndex, readIndexDetailed } from "../src/indexer.ts";
import { initService } from "../src/init.ts";
import { acquireRepoLock, withRepoLock } from "../src/lock.ts";
import { MAX_METADATA_BYTES } from "../src/limits.ts";
import { readDocument } from "../src/read.ts";
import {
  MAX_VALIDATED_SEARCH_INDEX_CACHE_ENTRIES,
  clearSearchIndexReadCache,
  readSearchIndexResult,
} from "../src/search-index.ts";
import { indexService, reviewService, statusService, syncService } from "../src/sync.ts";
import { formatStatusReport } from "../src/health.ts";
import { sha256 } from "../src/utils.ts";
import {
  cleanupTemp,
  makeTempRepo,
  writeAuthFixture,
  writeFiles,
  writeSearchFixture,
} from "./helpers.ts";

const docHeader = (sources: string) => `# Doc

> **Purpose:** p
>
> **Audience:** Both
>
> **Source of Truth:** Codebase (implementation is authoritative)
>
> **Last Updated:** 2026-01-01
>
> **Depends On:** None
>
> **Referenced By:** None
>
> **Sources:** ${sources}

body
`;

test("oversized documents are rejected with bounds, diagnostics, and preserved metadata", () => {
  const cwd = makeTempRepo();
  try {
    const smallDoc = `# Small\n\n${docHeader("src/a.ts").split("\n").slice(2).join("\n")}`;
    writeFiles(cwd, {
      ".docgraph/config.json": JSON.stringify({
        version: 1,
        context: { defaultBudget: 1200, maximumBudget: 4000 },
        exclude: [],
        indexing: { maxAnalysisBytes: 512_000, maxDocumentBytes: 2000 },
      }),
      "package.json": JSON.stringify({ name: "bounded-doc-fixture" }),
      "src/a.ts": "export const a = 1;\n",
      "docs/SMALL.md": smallDoc,
      "docs/BIG.md": `# Big\n\n${"x".repeat(3000)}\n`,
    });
    const init = initService(cwd);
    const manifest = loadManifest(cwd)!;
    const big = manifest.documents["docs/BIG.md"]!;
    assert.equal(big.verification.state, "invalid");
    assert.ok(big.structural.issues.some((i) => i.kind === "oversized-document"));
    assert.equal(init.index.stats.documentAnalysis?.oversizedDocuments, 1);

    const read = readDocument(cwd, { path: "docs/BIG.md", mode: "summary" });
    assert.equal(read.error, "too_large");
    assert.match(read.text, /exceeds maximum supported size/i);

    const status = statusService(cwd);
    assert.ok(status.report.diagnostics.some((d) => d.kind === "oversized-document"));
    assert.match(formatStatusReport(status.report), /Diagnostics:/);

    // Preserve review attestation when a reviewed document becomes oversized.
    reviewService(cwd, ["docs/SMALL.md"]);
    const reviewed = loadManifest(cwd)!.documents["docs/SMALL.md"]!;
    assert.equal(reviewed.verification.state, "verified");
    const reviewedAt = reviewed.verification.reviewedAt;
    assert.ok(reviewedAt);
    writeFiles(cwd, { "docs/SMALL.md": `# Small\n\n${"y".repeat(3000)}\n` });
    const afterGrow = syncService(cwd);
    const preserved = afterGrow.manifest.documents["docs/SMALL.md"]!;
    assert.ok(preserved);
    assert.equal(preserved.verification.reviewedAt, reviewedAt);
    assert.equal(preserved.verification.state, "invalid");
    assert.ok(preserved.structural.issues.some((i) => i.kind === "oversized-document"));
    assert.ok(afterGrow.report.diagnostics.some((d) => d.path === "docs/SMALL.md"));
  } finally {
    cleanupTemp(cwd);
  }
});

test("source files grown after scan stream fingerprints instead of unbounded reads", () => {
  const cwd = makeTempRepo();
  const originalOpenSync = fs.openSync;
  try {
    writeFiles(cwd, {
      ".docgraph/config.json": JSON.stringify({
        version: 1,
        context: { defaultBudget: 1200, maximumBudget: 4000 },
        exclude: [],
        indexing: { maxAnalysisBytes: 100, maxDocumentBytes: 4000 },
      }),
      "package.json": JSON.stringify({ name: "growth-fixture" }),
      "src/grow.ts": "export const small = 1;\n",
    });
    const target = join(cwd, "src", "grow.ts");
    const grown = `export const grown = 1;\n${"// padding line\n".repeat(40)}`;
    let replaced = false;
    fs.openSync = ((path: Parameters<typeof fs.openSync>[0], ...args: unknown[]) => {
      if (!replaced && String(path).endsWith(join("src", "grow.ts"))) {
        replaced = true;
        writeFileSync(target, grown);
      }
      return (originalOpenSync as (...a: unknown[]) => number)(path, ...args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    let built: ReturnType<typeof buildIndexWithSearch> | undefined;
    try {
      built = buildIndexWithSearch(cwd, { write: false });
    } finally {
      fs.openSync = originalOpenSync;
      syncBuiltinESMExports();
    }
    assert.equal(replaced, true);
    const entry = built.index.files["src/grow.ts"]!;
    assert.ok(entry);
    assert.equal(entry.hash, sha256(grown));
    assert.equal(entry.symbols.length, 0);
    assert.ok(built.index.stats.fingerprintReads >= 1);
    assert.equal(built.searchIndex.skipped["src/grow.ts"]?.reason, "size");
  } finally {
    fs.openSync = originalOpenSync;
    syncBuiltinESMExports();
    cleanupTemp(cwd);
  }
});

test("malformed and oversized persisted metadata fail safely with recovery diagnostics", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "malformed-fixture" }),
      "src/a.ts": "export const a = 1;\n",
    });
    initService(cwd);

    // Version-matching but structurally invalid index.
    writeFileSync(
      join(cwd, ".docgraph", "index.json"),
      JSON.stringify({ version: 5, metadataCache: {} }),
    );
    const indexRead = readIndexDetailed(cwd);
    assert.equal(indexRead.index, null);
    assert.equal(indexRead.failure, "invalid-schema");
    assert.throws(
      () => buildContext(cwd, { query: "a" }),
      /Docgraph index is invalid-schema/,
    );

    // sync repairs the invalid index and reports a diagnostic.
    const repaired = syncService(cwd);
    assert.ok(readIndex(cwd));
    assert.ok(
      repaired.report.diagnostics.some(
        (d) => d.kind === "index-invalid-schema" && d.path === ".docgraph/index.json",
      ),
    );

    // Malformed manifest shape is rejected and rebuilt.
    writeFileSync(
      join(cwd, ".docgraph", "manifest.json"),
      JSON.stringify({ version: 2, generatedAt: new Date().toISOString(), revision: null, documents: [] }),
    );
    assert.equal(loadManifestDetailed(cwd).failure, "invalid-schema");
    assert.equal(loadManifest(cwd), null);
    assert.throws(
      () => buildContext(cwd, { query: "a" }),
      /Docgraph manifest is invalid-schema/,
    );
    const repairedManifest = syncService(cwd);
    assert.ok(loadManifest(cwd));
    assert.ok(
      repairedManifest.report.diagnostics.some((d) => d.kind === "manifest-invalid-schema"),
    );

    // Oversized index is rejected before content is read.
    const indexPath = join(cwd, ".docgraph", "index.json");
    const originalReadSync = fs.readSync;
    let readCalls = 0;
    fs.readSync = ((...args: Parameters<typeof fs.readSync>) => {
      readCalls++;
      return originalReadSync(...args);
    }) as typeof fs.readSync;
    syncBuiltinESMExports();
    try {
      const sparse = fs.openSync(indexPath, "w");
      fs.ftruncateSync(sparse, MAX_METADATA_BYTES + 1);
      fs.closeSync(sparse);
      const oversized = readIndexDetailed(cwd);
      assert.equal(oversized.index, null);
      assert.equal(oversized.failure, "too-large");
      assert.equal(readCalls, 0);
    } finally {
      fs.readSync = originalReadSync;
      syncBuiltinESMExports();
    }
  } finally {
    cleanupTemp(cwd);
  }
});

test("context downgrades persisted verified docs when sources or docs changed without sync", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    initService(cwd);
    reviewService(cwd, ["docs/OVERVIEW.md"]);
    writeFiles(cwd, {
      "src/auth/auth.service.ts": "export class AuthService { changed = true; }\n",
    });
    const result = buildContext(cwd, { query: "authentication", budget: 1500 });
    assert.match(result.text, /docs\/OVERVIEW\.md#authentication \[needs-review\]/);
    assert.match(result.text, /auth\.service\.ts changed/);
    assert.equal(readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "summary" }).state, "needs-review");

    // Re-sync/review, then edit the document itself without syncing.
    syncService(cwd);
    reviewService(cwd, ["docs/OVERVIEW.md"]);
    const raw = readFileSync(join(cwd, "docs/OVERVIEW.md"), "utf-8");
    writeFileSync(join(cwd, "docs/OVERVIEW.md"), `${raw}\nextra line\n`);
    const docChanged = buildContext(cwd, { query: "authentication", budget: 1500 });
    assert.match(docChanged.text, /docs\/OVERVIEW\.md#authentication \[needs-review\]/);
    assert.match(docChanged.text, /document changed since last sync/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("manifest analysis caches fingerprint/scan work and reports document statistics", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "stats-fixture" }),
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 2;\n",
      "docs/A.md": docHeader("src/"),
      "docs/B.md": docHeader("src/"),
    });
    const result = initService(cwd);
    const stats = result.index.stats.documentAnalysis!;
    assert.ok(stats);
    const manifest = loadManifest(cwd)!;
    const docsCount = Object.keys(manifest.documents).length;
    assert.equal(stats.documents, docsCount);
    assert.equal(stats.documentReads, docsCount);
    assert.ok(stats.documentBytesRead > 0);
    assert.equal(stats.directoryScans, 1);
    const uniqueSources = new Set<string>();
    let summed = 0;
    for (const doc of Object.values(manifest.documents)) {
      for (const source of Object.keys(doc.sourceFingerprints)) {
        uniqueSources.add(source);
        summed++;
      }
    }
    assert.equal(stats.sourceFingerprints, uniqueSources.size);
    assert.ok(summed > uniqueSources.size);
    assert.ok(stats.sourceFingerprintCacheHits > 0);
    const report = statusService(cwd).report;
    assert.ok(report.index.documentAnalysis);
    assert.ok(report.index.documentAnalysis.documentReads >= docsCount);
  } finally {
    cleanupTemp(cwd);
  }
});

test("validated search-index cache avoids repeated parses but rechecks freshness", () => {
  const cwd = makeTempRepo();
  const originalOpenSync = fs.openSync;
  try {
    writeSearchFixture(cwd);
    initService(cwd);
    clearSearchIndexReadCache();
    let searchIndexOpens = 0;
    fs.openSync = ((path: Parameters<typeof fs.openSync>[0], ...args: unknown[]) => {
      if (String(path).endsWith(join(".docgraph", "search-index.json"))) {
        searchIndexOpens++;
      }
      return (originalOpenSync as (...a: unknown[]) => number)(path, ...args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    try {
      const first = buildContext(cwd, {
        query: "How does the application retry a failed payment?",
        budget: 1200,
      });
      assert.equal(first.search.executed, true);
      assert.equal(first.search.empty, false);
      const opensAfterFirst = searchIndexOpens;
      assert.ok(opensAfterFirst >= 1);

      const second = buildContext(cwd, {
        query: "How does the application retry a failed payment?",
        budget: 1200,
      });
      assert.equal(second.search.empty, false);
      assert.equal(searchIndexOpens, opensAfterFirst, "cache hit should not reopen search index");
    } finally {
      fs.openSync = originalOpenSync;
      syncBuiltinESMExports();
    }

    // Changing a search-only file invalidates the cached validation.
    writeFiles(cwd, {
      "db/migrations/001_sessions.sql": "-- changed session expiration cleanup sweep\nSELECT 1;\n",
    });
    const stale = buildContext(cwd, {
      query: "session expiration cleanup",
      budget: 1200,
    });
    assert.equal(stale.search.empty, true);
    assert.match(stale.text, /docgraph_sync/);
    syncService(cwd);
    const recovered = buildContext(cwd, {
      query: "session expiration cleanup",
      budget: 1200,
    });
    assert.equal(recovered.search.empty, false);
  } finally {
    clearSearchIndexReadCache();
    fs.openSync = originalOpenSync;
    syncBuiltinESMExports();
    cleanupTemp(cwd);
  }
});

test("unreadable directories and documents are reported and preserve tracked records", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("permission checks are unreliable when running as root");
    return;
  }
  const cwd = makeTempRepo();
  const lockedDir = join(cwd, "docs", "private");
  const lockedDoc = join(cwd, "docs", "TOP.md");
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "permissions-fixture" }),
      "src/a.ts": "export const a = 1;\n",
      "docs/TOP.md": docHeader("src/a.ts"),
      "docs/private/LOCKED.md": docHeader("src/a.ts"),
    });
    initService(cwd);
    reviewService(cwd, ["docs/TOP.md", "docs/private/LOCKED.md"]);
    assert.equal(
      loadManifest(cwd)!.documents["docs/private/LOCKED.md"]!.verification.state,
      "verified",
    );

    chmodSync(lockedDir, 0o000);
    const lockedSnapshot = syncService(cwd);
    const lockedRecord = lockedSnapshot.manifest.documents["docs/private/LOCKED.md"]!;
    assert.ok(lockedRecord, "unreadable directory docs must be preserved");
    assert.equal(lockedRecord.verification.state, "invalid");
    assert.ok(lockedRecord.verification.reviewedAt);
    assert.ok(lockedRecord.structural.issues.some((i) => i.kind === "unreadable-document"));
    assert.ok(
      lockedSnapshot.report.diagnostics.some(
        (d) => d.kind === "unreadable-directory" && d.path === "docs/private",
      ),
    );
    chmodSync(lockedDir, 0o755);

    chmodSync(lockedDoc, 0o000);
    const lockedFileSnapshot = syncService(cwd);
    const lockedDocRecord = lockedFileSnapshot.manifest.documents["docs/TOP.md"]!;
    assert.ok(lockedDocRecord);
    assert.equal(lockedDocRecord.verification.state, "invalid");
    assert.ok(lockedDocRecord.structural.issues.some((i) => i.kind === "unreadable-document"));
    assert.ok(lockedFileSnapshot.report.diagnostics.some((d) => d.path === "docs/TOP.md"));
    chmodSync(lockedDoc, 0o644);

    const restored = syncService(cwd);
    assert.equal(
      restored.manifest.documents["docs/TOP.md"]!.verification.state,
      "verified",
      "restoring permissions should preserve the existing review attestation",
    );
  } finally {
    try {
      chmodSync(lockedDir, 0o755);
    } catch {
      /* ignore */
    }
    try {
      chmodSync(lockedDoc, 0o644);
    } catch {
      /* ignore */
    }
    cleanupTemp(cwd);
  }
});

test("malformed nested metadata caches are rejected as invalid schema and repaired", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "nested-cache-fixture" }),
      "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
      ".gitignore": "ignored/\n",
      "src/a.ts": "export const a = 1;\n",
    });
    initService(cwd);
    const indexPath = join(cwd, ".docgraph", "index.json");
    const valid = JSON.parse(readFileSync(indexPath, "utf-8"));
    const mutations: Array<[string, (data: any) => void]> = [
      ["config metadata", (d) => { d.metadataCache.configFile.metadata = null; }],
      ["config payload", (d) => { d.metadataCache.configFile.config = null; }],
      ["ignore metadata", (d) => { d.metadataCache.ignoreFile.metadata = null; }],
      ["ignore list metadata", (d) => { d.metadataCache.ignoreFiles[0].metadata = null; }],
      ["workspace metadata", (d) => { d.metadataCache.workspaceConfig.metadata = null; }],
      ["package metadata", (d) => { d.metadataCache.packages["package.json"].metadata = { dependencies: "not-an-object" }; }],
      ["stats payload", (d) => { d.stats.search.totalFiles = -1; }],
    ];
    for (const [label, mutate] of mutations) {
      const broken = structuredClone(valid);
      mutate(broken);
      writeFileSync(indexPath, JSON.stringify(broken));
      assert.equal(readIndexDetailed(cwd).failure, "invalid-schema", label);
      const repaired = syncService(cwd);
      assert.ok(readIndex(cwd), `${label} should be repaired`);
      assert.ok(
        repaired.report.diagnostics.some(
          (d) => d.kind === "index-invalid-schema" && d.path === ".docgraph/index.json",
        ),
        label,
      );
    }
  } finally {
    cleanupTemp(cwd);
  }
});

test("indexService repairs corrupt persisted manifests with recovery diagnostics", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    initService(cwd);
    const manifestPath = join(cwd, ".docgraph", "manifest.json");
    writeFileSync(manifestPath, "{bad json");
    const snapshot = indexService(cwd);
    assert.ok(loadManifest(cwd));
    assert.ok(snapshot.manifest.documents["docs/OVERVIEW.md"]);
    assert.ok(
      snapshot.report.diagnostics.some(
        (d) => d.kind === "manifest-corrupt-json" && d.path === ".docgraph/manifest.json",
      ),
    );
  } finally {
    cleanupTemp(cwd);
  }
});

test("docgraph_read reports corrupted manifests instead of silently dropping state", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    initService(cwd);
    writeFileSync(join(cwd, ".docgraph", "manifest.json"), "{bad json");
    const result = readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "summary" });
    assert.equal(result.state, null);
    assert.equal(result.error, "manifest_unavailable");
    assert.match(result.text, /manifest is corrupt-json/i);
    assert.match(result.text, /docgraph_sync/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("metadata-cache-hit search repair falls back to verification on post-scan file change", () => {
  const cwd = makeTempRepo();
  const originalOpenSync = fs.openSync;
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "cache-search-race-fixture" }),
      "src/a.ts": "export const a = 1;\n",
    });
    initService(cwd);
    fs.unlinkSync(join(cwd, ".docgraph", "search-index.json"));
    const target = join(cwd, "src", "a.ts");
    const changed = "export const a = 2;\nexport const b = 3;\n";
    let replaced = false;
    fs.openSync = ((path: Parameters<typeof fs.openSync>[0], ...args: unknown[]) => {
      if (!replaced && String(path) === target) {
        replaced = true;
        writeFileSync(target, changed);
      }
      return (originalOpenSync as (...a: unknown[]) => number)(path, ...args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    let built: ReturnType<typeof buildIndexWithSearch> | undefined;
    try {
      built = buildIndexWithSearch(cwd, { write: false });
    } finally {
      fs.openSync = originalOpenSync;
      syncBuiltinESMExports();
    }
    assert.equal(replaced, true);
    assert.ok(built);
    const expected = sha256(changed);
    assert.equal(built.index.files["src/a.ts"]?.hash, expected);
    assert.equal(built.searchIndex.files["src/a.ts"]?.hash, expected);
  } finally {
    fs.openSync = originalOpenSync;
    syncBuiltinESMExports();
    cleanupTemp(cwd);
  }
});

test("stale-lock cleanup is serialized so a concurrent cleaner cannot remove a live lock", () => {
  const cwd = makeTempRepo();
  const originalUnlinkSync = fs.unlinkSync;
  let releaseA: (() => void) | null = null;
  let releaseB: (() => void) | null = null;
  let concurrentError: unknown = null;
  let injected = false;
  try {
    writeAuthFixture(cwd);
    initService(cwd);
    const lockPath = join(cwd, ".docgraph", "write.lock");
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 2147483647, token: "stale", createdAt: new Date().toISOString() }),
    );
    fs.unlinkSync = ((path: Parameters<typeof fs.unlinkSync>[0]) => {
      if (!injected && String(path) === lockPath) {
        injected = true;
        try {
          releaseB = acquireRepoLock(cwd);
        } catch (error) {
          concurrentError = error;
        }
      }
      return originalUnlinkSync(path);
    }) as typeof fs.unlinkSync;
    syncBuiltinESMExports();
    try {
      releaseA = acquireRepoLock(cwd);
    } finally {
      fs.unlinkSync = originalUnlinkSync;
      syncBuiltinESMExports();
    }
    assert.equal(injected, true);
    assert.equal(releaseB, null);
    assert.ok(concurrentError instanceof Error);
    assert.match((concurrentError as Error).message, /locked by another operation/i);
    assert.ok(releaseA);
    releaseA();
    assert.equal(existsSync(lockPath), false);
    assert.equal(existsSync(join(cwd, ".docgraph", "write.lock.cleanup")), false);
  } finally {
    fs.unlinkSync = originalUnlinkSync;
    syncBuiltinESMExports();
    if (releaseB) (releaseB as () => void)();
    if (releaseA) (releaseA as () => void)();
    cleanupTemp(cwd);
  }
});

test("status on an uninitialized large repo returns without scanning or reading files", () => {
  const cwd = makeTempRepo();
  const originalReaddirSync = fs.readdirSync;
  const originalOpenSync = fs.openSync;
  try {
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "uninitialized-large-fixture" }),
    };
    for (let i = 0; i < 80; i++) {
      files[`src/bulk/file${i}.ts`] = `export const bulk${i} = ${i};\n`;
    }
    writeFiles(cwd, files);
    let readdirCalls = 0;
    let openCalls = 0;
    fs.readdirSync = ((...args: unknown[]) => {
      readdirCalls++;
      return (originalReaddirSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof fs.readdirSync;
    fs.openSync = ((...args: unknown[]) => {
      openCalls++;
      return (originalOpenSync as (...a: unknown[]) => number)(...args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    let snapshot: ReturnType<typeof statusService> | undefined;
    try {
      snapshot = statusService(cwd);
    } finally {
      fs.readdirSync = originalReaddirSync;
      fs.openSync = originalOpenSync;
      syncBuiltinESMExports();
    }
    assert.ok(snapshot);
    assert.equal(readdirCalls, 0);
    assert.equal(openCalls, 0);
    assert.equal(snapshot.report.initialized, false);
    assert.equal(Object.keys(snapshot.index.files).length, 0);
    assert.equal(Object.keys(snapshot.manifest.documents).length, 0);
    assert.deepEqual(snapshot.changedFiles, []);
    assert.equal(existsSync(join(cwd, ".docgraph")), false);
  } finally {
    fs.readdirSync = originalReaddirSync;
    fs.openSync = originalOpenSync;
    syncBuiltinESMExports();
    cleanupTemp(cwd);
  }
});

test("status uses persisted metadata only on large repos and detects referenced source changes", () => {
  const cwd = makeTempRepo();
  const originalReaddirSync = fs.readdirSync;
  const originalOpenSync = fs.openSync;
  try {
    writeAuthFixture(cwd);
    const extras: Record<string, string> = {};
    for (let i = 0; i < 64; i++) {
      extras[`src/bulk/file${i}.ts`] = `export const bulk${i} = ${i};\n`;
    }
    writeFiles(cwd, extras);
    initService(cwd);
    reviewService(cwd, ["docs/OVERVIEW.md"]);
    writeFiles(cwd, {
      "src/auth/auth.service.ts": "export class AuthService { changedAfterReview = true; }\n",
    });

    let readdirCalls = 0;
    const opened: string[] = [];
    fs.readdirSync = ((...args: unknown[]) => {
      readdirCalls++;
      return (originalReaddirSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof fs.readdirSync;
    fs.openSync = ((path: Parameters<typeof fs.openSync>[0], ...args: unknown[]) => {
      opened.push(String(path));
      return (originalOpenSync as (...a: unknown[]) => number)(path, ...args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    let snapshot: ReturnType<typeof statusService> | undefined;
    try {
      snapshot = statusService(cwd);
    } finally {
      fs.readdirSync = originalReaddirSync;
      fs.openSync = originalOpenSync;
      syncBuiltinESMExports();
    }
    assert.ok(snapshot);
    assert.equal(readdirCalls, 0);
    assert.ok(opened.length > 0);
    assert.ok(
      opened.every(
        (p) =>
          p.endsWith(join(".docgraph", "index.json")) ||
          p.endsWith(join(".docgraph", "manifest.json")),
      ),
      `unexpected status file opens: ${opened.join(", ")}`,
    );
    assert.ok(opened.some((p) => p.endsWith(join(".docgraph", "index.json"))));
    assert.ok(opened.some((p) => p.endsWith(join(".docgraph", "manifest.json"))));
    assert.ok(!opened.some((p) => p.includes("search-index.json")));
    assert.ok(!opened.some((p) => p.includes("config.json")));
    assert.equal(snapshot.report.diagnostics.length, 0);
    assert.ok(
      snapshot.report.changedFiles.some(
        (c) => c.path === "src/auth/auth.service.ts" && c.status === "modified",
      ),
    );
    assert.equal(snapshot.report.documents.needsReview, 1);
    assert.equal(snapshot.report.documents.verified, 0);
    const attention = snapshot.report.needsAttention.find(
      (d) => d.path === "docs/OVERVIEW.md",
    );
    assert.ok(attention);
    assert.equal(attention.state, "needs-review");
    assert.ok(attention.reasons.some((r) => r.includes("auth.service.ts changed")));
    assert.ok(snapshot.report.index.files > 60);
  } finally {
    fs.readdirSync = originalReaddirSync;
    fs.openSync = originalOpenSync;
    syncBuiltinESMExports();
    cleanupTemp(cwd);
  }
});

test("status reports corrupt persisted metadata without rebuilding or writing", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    initService(cwd);
    const indexPath = join(cwd, ".docgraph", "index.json");
    writeFileSync(indexPath, "{bad json");
    const snapshot = statusService(cwd);
    assert.equal(snapshot.report.initialized, true);
    assert.ok(
      snapshot.report.diagnostics.some(
        (d) => d.kind === "index-corrupt-json" && d.path === ".docgraph/index.json",
      ),
    );
    assert.equal(readFileSync(indexPath, "utf-8"), "{bad json");
  } finally {
    cleanupTemp(cwd);
  }
});

test("validated search-index cache is bounded and evicts the least-recently-used root", () => {
  const roots: string[] = [];
  const originalOpenSync = fs.openSync;
  try {
    clearSearchIndexReadCache();
    const entries: Array<{
      root: string;
      index: NonNullable<ReturnType<typeof readIndex> >;
      config: ReturnType<typeof loadConfig>;
      key: string;
    }> = [];
    for (let i = 0; i <= MAX_VALIDATED_SEARCH_INDEX_CACHE_ENTRIES; i++) {
      const cwd = makeTempRepo();
      roots.push(cwd);
      writeFiles(cwd, {
        "package.json": JSON.stringify({ name: `cache-root-${i}` }),
        "src/a.ts": `export const cachedRoot${i} = ${i};\n`,
      });
      buildIndex(cwd, { write: true });
      const loaded = readIndexDetailed(cwd);
      assert.ok(loaded.index);
      assert.ok(loaded.contentHash);
      entries.push({
        root: cwd,
        index: loaded.index,
        config: loadConfig(cwd),
        key: loaded.contentHash,
      });
    }

    const opensByRoot = new Map<string, number>();
    fs.openSync = ((path: Parameters<typeof fs.openSync>[0], ...args: unknown[]) => {
      const opened = String(path);
      for (const root of roots) {
        if (opened.startsWith(root) && opened.endsWith("search-index.json")) {
          opensByRoot.set(root, (opensByRoot.get(root) ?? 0) + 1);
        }
      }
      return (originalOpenSync as (...a: unknown[]) => number)(path, ...args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    try {
      for (const entry of entries) {
        const read = readSearchIndexResult(entry.root, {
          config: entry.config,
          projectIndex: entry.index,
          projectIndexKey: entry.key,
        });
        assert.ok(read.index);
      }
      const first = entries[0]!;
      const last = entries[entries.length - 1]!;
      const firstOpens = opensByRoot.get(first.root) ?? 0;
      const reloadedFirst = readSearchIndexResult(first.root, {
        config: first.config,
        projectIndex: first.index,
        projectIndexKey: first.key,
      });
      assert.ok(reloadedFirst.index);
      assert.equal(
        opensByRoot.get(first.root) ?? 0,
        firstOpens + 1,
        "evicted oldest root must be re-read",
      );
      const lastOpens = opensByRoot.get(last.root) ?? 0;
      const cachedLast = readSearchIndexResult(last.root, {
        config: last.config,
        projectIndex: last.index,
        projectIndexKey: last.key,
      });
      assert.ok(cachedLast.index);
      assert.equal(
        opensByRoot.get(last.root) ?? 0,
        lastOpens,
        "most recently used root must remain cached",
      );
    } finally {
      fs.openSync = originalOpenSync;
      syncBuiltinESMExports();
    }
  } finally {
    clearSearchIndexReadCache();
    fs.openSync = originalOpenSync;
    syncBuiltinESMExports();
    for (const root of roots) cleanupTemp(root);
  }
});

test("committing reviewed document and source changes does not falsely mark them stale", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    initService(cwd);
    const git = (args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "ignore" });
    git(["init"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    git(["add", "."]);
    git(["commit", "-m", "initial"]);
    syncService(cwd);

    writeFiles(cwd, {
      "src/auth/auth.service.ts": "export class AuthService { reviewedBeforeCommit = true; }\n",
    });
    writeFileSync(
      join(cwd, "AGENTS.md"),
      `${readFileSync(join(cwd, "AGENTS.md"), "utf-8")}\nReviewed note.\n`,
    );
    syncService(cwd);
    reviewService(cwd, ["README.md", "AGENTS.md", "docs/OVERVIEW.md"]);
    git(["add", "."]);
    git(["commit", "-m", "reviewed changes"]);

    const status = statusService(cwd);
    assert.equal(status.report.documents.verified, 3);
    assert.equal(status.report.documents.needsReview, 0);
    assert.equal(status.report.needsAttention.length, 0);
    assert.equal(readDocument(cwd, { path: "AGENTS.md", mode: "summary" }).state, "verified");

    const agentsContext = buildContext(cwd, { query: "AGENTS", budget: 1500 });
    const agentsDoc = agentsContext.matches
      .flatMap((m) => m.docs)
      .find((d) => d.path === "AGENTS.md");
    assert.ok(agentsDoc);
    assert.equal(agentsDoc.state, "verified");

    const overviewContext = buildContext(cwd, { query: "authentication", budget: 1500 });
    const overviewDoc = overviewContext.matches
      .flatMap((m) => m.docs)
      .find((d) => d.path === "docs/OVERVIEW.md");
    assert.ok(overviewDoc);
    assert.equal(overviewDoc.state, "verified");

    // A real post-review source change must still invalidate the document.
    writeFiles(cwd, {
      "src/auth/auth.service.ts": "export class AuthService { changedAfterCommit = true; }\n",
    });
    const afterChange = statusService(cwd);
    assert.ok(afterChange.report.documents.needsReview >= 1);
    const attention = afterChange.report.needsAttention.find(
      (d) => d.path === "docs/OVERVIEW.md",
    );
    assert.ok(attention);
    assert.ok(attention.reasons.some((r) => r.includes("auth.service.ts changed")));
  } finally {
    cleanupTemp(cwd);
  }
});

test("cached legacy config without maxDocumentBytes is normalized on upgrade", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    initService(cwd);
    const indexPath = join(cwd, ".docgraph", "index.json");
    const raw = JSON.parse(readFileSync(indexPath, "utf-8")) as {
      metadataCache: { configFile: { config: { indexing: Record<string, unknown> } } };
    };
    delete raw.metadataCache.configFile.config.indexing.maxDocumentBytes;
    writeFileSync(indexPath, JSON.stringify(raw));
    const snapshot = syncService(cwd);
    assert.ok(snapshot.manifest.documents["docs/OVERVIEW.md"]);
    const read = readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "summary" });
    assert.equal(read.error, undefined);
  } finally {
    cleanupTemp(cwd);
  }
});

test("repository lock rejects concurrent mutations, cleans stale locks, and releases on errors", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    initService(cwd);
    const release = acquireRepoLock(cwd);
    try {
      assert.throws(() => syncService(cwd), /locked by another operation/i);
      assert.throws(() => initService(cwd), /locked by another operation/i);
      assert.throws(() => reviewService(cwd, ["docs/OVERVIEW.md"]), /locked by another operation/i);
      assert.throws(() => buildIndex(cwd, { write: true }), /locked by another operation/i);
      assert.equal(
        loadManifest(cwd)!.documents["docs/OVERVIEW.md"]!.verification.state,
        "unverified",
      );
    } finally {
      release();
    }
    assert.equal(existsSync(join(cwd, ".docgraph", "write.lock")), false);
    assert.doesNotThrow(() => syncService(cwd));

    // Dead-PID stale lock is cleaned up automatically.
    writeFileSync(
      join(cwd, ".docgraph", "write.lock"),
      JSON.stringify({ pid: 2147483647, token: "stale", createdAt: new Date().toISOString() }),
    );
    const releaseStale = acquireRepoLock(cwd);
    releaseStale();
    assert.equal(existsSync(join(cwd, ".docgraph", "write.lock")), false);

    // Lock is released when the guarded operation throws.
    assert.throws(
      () =>
        withRepoLock(cwd, () => {
          throw new Error("boom");
        }),
      /boom/,
    );
    const releaseAfterError = acquireRepoLock(cwd);
    releaseAfterError();
  } finally {
    cleanupTemp(cwd);
  }
});
