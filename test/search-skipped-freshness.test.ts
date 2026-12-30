import { test } from "node:test";
import assert from "node:assert/strict";
import fs, {
  chmodSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

import { buildContext } from "../src/context.ts";
import { loadConfig } from "../src/config.ts";
import { buildIndex, readSearchIndex } from "../src/indexer.ts";
import { initService } from "../src/init.ts";
import {
  SEARCH_INDEX_POLICY_VERSION,
  SEARCH_INDEX_SCHEMA_VERSION,
  readSearchIndexResult,
  type SearchIndex,
} from "../src/search-index.ts";
import { safeStatFile } from "../src/security.ts";
import { syncService } from "../src/sync.ts";
import {
  cleanupTemp,
  makeTempRepo,
  readRepoFile,
  writeFiles,
} from "./helpers.ts";

const SEARCH_PATH = ".docgraph/search-index.json";
const SKIPPED_PATH = "db/large-schema.sql";

type RawSearchIndex = {
  version: number;
  policyVersion: number;
  analyzerVersion: string;
  configHash: string;
  generatedAt: string;
  files: Record<string, Record<string, unknown>>;
  skipped: Record<string, Record<string, unknown>>;
  terms: Record<string, Record<string, unknown>>;
};

function writeRaw(cwd: string, raw: unknown): void {
  writeFileSync(join(cwd, SEARCH_PATH), JSON.stringify(raw));
}

function writeSkippedFixture(cwd: string, maxAnalysisBytes = 180): void {
  writeFiles(cwd, {
    ".docgraph/config.json": JSON.stringify({
      version: 1,
      context: { defaultBudget: 1200, maximumBudget: 4000 },
      exclude: [],
      indexing: { maxAnalysisBytes },
    }),
    "package.json": JSON.stringify({ name: "skipped-fixture" }),
    "src/small.ts": `export const small = "smalltoken";\n`,
    [SKIPPED_PATH]:
      `-- largeoldtoken\n` +
      `SELECT '${"x".repeat(240)}' AS oversized_value;\n`,
  });
}

function readValid(cwd: string): SearchIndex | null {
  return readSearchIndex(cwd, { config: loadConfig(cwd) });
}

function rebuild(cwd: string): void {
  buildIndex(cwd, { write: true });
}

test("skipped entries record filesystem metadata and validate unchanged metadata without content reads", () => {
  const cwd = makeTempRepo();
  try {
    writeSkippedFixture(cwd);
    initService(cwd);

    const index = readValid(cwd)!;
    assert.ok(index);
    const skipped = index.skipped[SKIPPED_PATH]!;
    assert.equal(skipped.reason, "size");
    assert.equal(typeof skipped.size, "number");
    assert.match(skipped.mtimeNs ?? "", /^\d+$/);
    assert.match(skipped.ctimeNs ?? "", /^\d+$/);
    assert.match(skipped.ino ?? "", /^\d+$/);
    assert.match(skipped.dev ?? "", /^\d+$/);
    assert.equal(typeof skipped.mode, "number");

    // Unchanged oversized files remain valid skipped entries.
    assert.ok(readValid(cwd)!.skipped[SKIPPED_PATH]);

    // Validation uses filesystem metadata only and never opens source files.
    const originalOpenSync = fs.openSync;
    const originalReadSync = fs.readSync;
    const openedSourcePaths: string[] = [];
    const fdPaths = new Map<number, string>();
    const isSourcePath = (p: string) =>
      p.startsWith(cwd) && !p.startsWith(join(cwd, ".docgraph"));
    fs.openSync = ((path: Parameters<typeof fs.openSync>[0], ...args: unknown[]) => {
      const full = String(path);
      const fd = (originalOpenSync as (...a: unknown[]) => number)(path, ...args);
      if (isSourcePath(full)) openedSourcePaths.push(full);
      if (typeof fd === "number") fdPaths.set(fd, full);
      return fd;
    }) as typeof fs.openSync;
    fs.readSync = ((fd: Parameters<typeof fs.readSync>[0], ...args: unknown[]) => {
      const path = fdPaths.get(fd as number);
      if (path && isSourcePath(path)) openedSourcePaths.push(path);
      return (originalReadSync as (...a: unknown[]) => number)(fd, ...args);
    }) as typeof fs.readSync;
    syncBuiltinESMExports();
    try {
      assert.ok(readValid(cwd)!.skipped[SKIPPED_PATH]);
      const context = buildContext(cwd, {
        query: "How does the oversized value get stored?",
        budget: 1200,
      });
      assert.equal(context.search.sourceReads, 0);
      assert.equal(context.search.recovered, false);
      assert.deepEqual(openedSourcePaths, []);
    } finally {
      fs.openSync = originalOpenSync;
      fs.readSync = originalReadSync;
      syncBuiltinESMExports();
    }
  } finally {
    cleanupTemp(cwd);
  }
});

test("skipped entry freshness detects size, timestamp, identity, deletion, and unsafe path changes", () => {
  const cwd = makeTempRepo();
  const outside = makeTempRepo();
  try {
    writeSkippedFixture(cwd);
    initService(cwd);
    const full = join(cwd, SKIPPED_PATH);
    const original = readRepoFile(cwd, SKIPPED_PATH)!;

    // Changed size invalidates the skipped entry.
    writeFileSync(full, original + "SELECT 2;\n");
    let result = readSearchIndexResult(cwd, { config: loadConfig(cwd) });
    assert.equal(result.index, null);
    assert.equal(result.failure, "stale-skipped");
    assert.equal(result.issues?.[0]?.path, SKIPPED_PATH);
    assert.equal(result.issues?.[0]?.status, "stale");
    assert.equal(result.issues?.[0]?.previousReason, "size");
    assert.match(result.issues?.[0]?.detail ?? "", /size changed/i);
    rebuild(cwd);

    // Same-size timestamp change invalidates the entry.
    writeFileSync(full, original);
    utimesSync(
      full,
      new Date("2020-01-02T03:04:05.000Z"),
      new Date("2020-01-02T03:04:05.000Z"),
    );
    result = readSearchIndexResult(cwd, { config: loadConfig(cwd) });
    assert.equal(result.index, null);
    assert.equal(result.failure, "stale-skipped");
    assert.equal(result.issues?.[0]?.status, "stale");
    rebuild(cwd);

    // Replacement by another filesystem object changes identity metadata.
    const replacement = join(cwd, "db", "replacement.sql");
    writeFileSync(replacement, original);
    renameSync(replacement, full);
    result = readSearchIndexResult(cwd, { config: loadConfig(cwd) });
    assert.equal(result.index, null);
    assert.equal(result.failure, "stale-skipped");
    assert.equal(result.issues?.[0]?.path, SKIPPED_PATH);
    rebuild(cwd);

    // Deleted skipped files are reported as missing.
    rmSync(full);
    result = readSearchIndexResult(cwd, { config: loadConfig(cwd) });
    assert.equal(result.index, null);
    assert.equal(result.failure, "stale-skipped");
    assert.equal(result.issues?.[0]?.status, "missing");
    assert.match(result.issues?.[0]?.detail ?? "", /missing/i);

    // Reintroducing a path that escapes the repository is rejected.
    writeFileSync(join(outside, "outside.sql"), original);
    symlinkSync(join(outside, "outside.sql"), full);
    result = readSearchIndexResult(cwd, { config: loadConfig(cwd) });
    assert.equal(result.index, null);
    assert.equal(result.failure, "stale-skipped");
    assert.equal(result.issues?.[0]?.status, "stale");
  } finally {
    cleanupTemp(cwd);
    cleanupTemp(outside);
  }
});

test("skipped metadata that cannot be inspected is unverifiable rather than current", () => {
  const cwd = makeTempRepo();
  try {
    writeSkippedFixture(cwd);
    initService(cwd);
    const full = join(cwd, SKIPPED_PATH);
    const mutableFs = fs as unknown as { statSync: typeof fs.statSync };
    const originalStatSync = fs.statSync;
    mutableFs.statSync = ((path: Parameters<typeof fs.statSync>[0], ...args: unknown[]) => {
      if (String(path) === full) {
        const error = new Error("permission denied") as NodeJS.ErrnoException;
        error.code = "EACCES";
        throw error;
      }
      return (originalStatSync as (...a: unknown[]) => unknown)(path, ...args);
    }) as typeof fs.statSync;
    syncBuiltinESMExports();
    try {
      const result = readSearchIndexResult(cwd, { config: loadConfig(cwd) });
      assert.equal(result.index, null);
      assert.equal(result.failure, "stale-skipped");
      assert.equal(result.issues?.[0]?.path, SKIPPED_PATH);
      assert.equal(result.issues?.[0]?.status, "unverifiable");
      assert.match(result.issues?.[0]?.detail ?? "", /metadata could not be verified/i);
    } finally {
      mutableFs.statSync = originalStatSync;
      syncBuiltinESMExports();
    }
  } finally {
    cleanupTemp(cwd);
  }
});

test("stale skipped entries block retrieval, return a diagnostic, and recover through explicit sync", () => {
  const cwd = makeTempRepo();
  try {
    writeSkippedFixture(cwd);
    initService(cwd);
    assert.ok(readValid(cwd)!.skipped[SKIPPED_PATH]);
    assert.equal(readValid(cwd)!.files[SKIPPED_PATH], undefined);

    // The oversized file becomes small enough to index with a unique term.
    writeFileSync(
      join(cwd, SKIPPED_PATH),
      `-- recoveredschematoken\nSELECT 1;\n`,
    );
    const beforeRaw = readRepoFile(cwd, SEARCH_PATH)!;

    assert.equal(readValid(cwd), null);
    const context = buildContext(cwd, {
      query: "recoveredschematoken",
      budget: 1400,
    });
    assert.equal(context.search.executed, true);
    assert.equal(context.search.empty, true);
    assert.equal(context.search.recovered, false);
    assert.equal(context.search.sourceReads, 0);
    assert.match(context.text, /DOCGRAPH SEARCH INDEX STALE/);
    assert.match(context.text, /Affected files: 1/);
    assert.match(context.text, new RegExp(SKIPPED_PATH.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(context.text, /Previously skipped: size/);
    assert.match(context.text, /Status: stale/);
    assert.match(context.text, /docgraph_sync/);

    // Context retrieval must not silently rebuild or overwrite the index.
    assert.equal(readRepoFile(cwd, SEARCH_PATH), beforeRaw);
    assert.equal(readValid(cwd), null);

    // Explicit sync reclassifies, indexes, and persists updated metadata.
    syncService(cwd);
    const repaired = readValid(cwd)!;
    assert.equal(repaired.files[SKIPPED_PATH] !== undefined, true);
    assert.equal(repaired.skipped[SKIPPED_PATH], undefined);
    assert.ok(repaired.terms.recoveredschematoken?.[SKIPPED_PATH]);

    const repairedContext = buildContext(cwd, {
      query: "recoveredschematoken",
      budget: 1400,
    });
    assert.equal(repairedContext.search.empty, false);
    assert.match(repairedContext.text, /db\/large-schema\.sql/);
    assert.doesNotMatch(repairedContext.text, /DOCGRAPH SEARCH INDEX STALE/);
    assert.equal(repairedContext.search.sourceReads, 0);

    // A still-oversized skipped file gets refreshed metadata after sync.
    writeSkippedFixture(cwd);
    syncService(cwd);
    const firstMetadata = readValid(cwd)!.skipped[SKIPPED_PATH]!;
    writeFileSync(join(cwd, SKIPPED_PATH), readRepoFile(cwd, SKIPPED_PATH)! + "-- touched\n");
    assert.equal(readValid(cwd), null);
    syncService(cwd);
    const refreshed = readValid(cwd)!.skipped[SKIPPED_PATH]!;
    assert.equal(refreshed.reason, "size");
    assert.notEqual(refreshed.size, firstMetadata.size);
    assert.equal(refreshed.mtimeNs, safeStatFile(cwd, SKIPPED_PATH).ok
      ? (safeStatFile(cwd, SKIPPED_PATH) as { ok: true; metadata: { mtimeNs: string } }).metadata.mtimeNs
      : undefined);
  } finally {
    cleanupTemp(cwd);
  }
});

test("skipped-entry configuration changes invalidate classifications and sync re-indexes affected files", () => {
  const cwd = makeTempRepo();
  try {
    writeSkippedFixture(cwd);
    initService(cwd);
    assert.ok(readValid(cwd)!.skipped[SKIPPED_PATH]);
    assert.equal(readValid(cwd)!.files[SKIPPED_PATH], undefined);

    // Raising the threshold makes the previously skipped file indexable.
    writeFiles(cwd, {
      ".docgraph/config.json": JSON.stringify({
        version: 1,
        context: { defaultBudget: 1200, maximumBudget: 4000 },
        exclude: [],
        indexing: { maxAnalysisBytes: 10_000 },
      }),
    });
    // Threshold change is a search-index configuration mismatch.
    const changed = readSearchIndexResult(cwd, { config: loadConfig(cwd) });
    assert.equal(changed.index, null);
    assert.equal(changed.failure, "config-mismatch");

    syncService(cwd);
    const rebuilt = readValid(cwd)!;
    assert.equal(rebuilt.files[SKIPPED_PATH] !== undefined, true);
    assert.equal(rebuilt.skipped[SKIPPED_PATH], undefined);
    assert.ok(rebuilt.terms.largeoldtoken?.[SKIPPED_PATH]);

    // Exclusion changes invalidate and remove the entry on sync.
    writeFiles(cwd, {
      ".docgraph/config.json": JSON.stringify({
        version: 1,
        context: { defaultBudget: 1200, maximumBudget: 4000 },
        exclude: ["db/"],
        indexing: { maxAnalysisBytes: 10_000 },
      }),
    });
    assert.equal(readValid(cwd), null);
    syncService(cwd);
    const excluded = readValid(cwd)!;
    assert.equal(excluded.files[SKIPPED_PATH], undefined);
    assert.equal(excluded.skipped[SKIPPED_PATH], undefined);
    assert.equal(excluded.terms.largeoldtoken, undefined);
  } finally {
    cleanupTemp(cwd);
  }
});

test("skipped-entry freshness classifies a size-skip whose current file is below the threshold as stale", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      ".docgraph/config.json": JSON.stringify({
        version: 1,
        context: { defaultBudget: 1200, maximumBudget: 4000 },
        exclude: [],
        indexing: { maxAnalysisBytes: 10_000 },
      }),
      "package.json": JSON.stringify({ name: "below-threshold-fixture" }),
      "db/small.sql": "-- belowthresholdtoken\nSELECT 1;\n",
    });
    initService(cwd);
    const raw = JSON.parse(readRepoFile(cwd, SEARCH_PATH)!) as RawSearchIndex;
    // Remove the indexed entry/postings and forge a size-skip record using the
    // exact current filesystem metadata.
    for (const filesMap of Object.values(raw.terms)) {
      delete filesMap["db/small.sql"];
    }
    delete raw.files["db/small.sql"];
    const stat = safeStatFile(cwd, "db/small.sql");
    assert.equal(stat.ok, true);
    if (!stat.ok) return;
    raw.skipped["db/small.sql"] = {
      reason: "size",
      size: stat.metadata.size,
      mtimeNs: stat.metadata.mtimeNs,
      ctimeNs: stat.metadata.ctimeNs,
      ino: stat.metadata.ino,
      dev: stat.metadata.dev,
      ...(stat.metadata.mode !== undefined ? { mode: stat.metadata.mode } : {}),
    };
    writeRaw(cwd, raw);
    const result = readSearchIndexResult(cwd, { config: loadConfig(cwd) });
    assert.equal(result.index, null);
    assert.equal(result.failure, "stale-skipped");
    assert.equal(result.issues?.[0]?.path, "db/small.sql");
    assert.match(result.issues?.[0]?.detail ?? "", /size limit/i);
  } finally {
    cleanupTemp(cwd);
  }
});

test("unreadable skipped entries validate metadata and invalidate when permissions change", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("permission checks are unreliable when running as root");
    return;
  }
  const cwd = makeTempRepo();
  const full = join(cwd, "db", "unreadable.sql");
  try {
    writeSkippedFixture(cwd, 10_000);
    writeFiles(cwd, { "db/unreadable.sql": "-- unreadabletoken\nSELECT 1;\n" });
    chmodSync(full, 0o000);
    try {
      initService(cwd);
      const index = readValid(cwd)!;
      assert.equal(index.skipped["db/unreadable.sql"]?.reason, "unreadable");
      assert.equal(index.files["db/unreadable.sql"], undefined);
      assert.ok(readValid(cwd)!.skipped["db/unreadable.sql"]);
    } finally {
      chmodSync(full, 0o644);
    }
    const result = readSearchIndexResult(cwd, { config: loadConfig(cwd) });
    assert.equal(result.index, null);
    assert.equal(result.failure, "stale-skipped");
    assert.equal(result.issues?.[0]?.path, "db/unreadable.sql");
    syncService(cwd);
    assert.ok(readValid(cwd)!.files["db/unreadable.sql"]);
  } finally {
    try {
      chmodSync(full, 0o644);
    } catch {
      /* already restored or removed */
    }
    cleanupTemp(cwd);
  }
});

test("skipped-entry schema compatibility rejects older, missing, and malformed metadata", () => {
  const cwd = makeTempRepo();
  try {
    writeSkippedFixture(cwd);
    initService(cwd);
    const original = readRepoFile(cwd, SEARCH_PATH)!;
    assert.ok(readValid(cwd)!.skipped[SKIPPED_PATH]);

    // Older schema version and missing/wrong policy versions are incompatible.
    {
      const raw = JSON.parse(original) as RawSearchIndex;
      raw.version = 1;
      writeRaw(cwd, raw);
      let result = readSearchIndexResult(cwd, { config: loadConfig(cwd) });
      assert.equal(result.index, null);
      assert.equal(result.failure, "incompatible-version");
    }
    {
      const raw = JSON.parse(original) as RawSearchIndex;
      delete (raw as Partial<RawSearchIndex>).policyVersion;
      writeRaw(cwd, raw);
      const result = readSearchIndexResult(cwd, { config: loadConfig(cwd) });
      assert.equal(result.index, null);
      assert.equal(result.failure, "incompatible-policy");
    }
    {
      const raw = JSON.parse(original) as RawSearchIndex;
      raw.policyVersion = SEARCH_INDEX_POLICY_VERSION + 1;
      writeRaw(cwd, raw);
      const result = readSearchIndexResult(cwd, { config: loadConfig(cwd) });
      assert.equal(result.index, null);
      assert.equal(result.failure, "incompatible-policy");
    }
    assert.equal((JSON.parse(original) as RawSearchIndex).version, SEARCH_INDEX_SCHEMA_VERSION);

    // Missing required skipped metadata fields are rejected.
    for (const field of ["size", "mtimeNs", "ctimeNs", "ino", "dev"] as const) {
      const raw = JSON.parse(original) as RawSearchIndex;
      delete raw.skipped[SKIPPED_PATH]![field];
      writeRaw(cwd, raw);
      const result = readSearchIndexResult(cwd, { config: loadConfig(cwd) });
      assert.equal(result.index, null, `missing ${field}`);
      assert.equal(result.failure, "invalid-skipped", `missing ${field}`);
    }

    // Invalid metadata types and malformed entries are rejected.
    const invalidCases: Array<[string, (raw: RawSearchIndex) => void]> = [
      ["numeric mtime", (raw) => { raw.skipped[SKIPPED_PATH]!.mtimeNs = 123; }],
      ["invalid ctime", (raw) => { raw.skipped[SKIPPED_PATH]!.ctimeNs = "not-a-number"; }],
      ["invalid ino", (raw) => { raw.skipped[SKIPPED_PATH]!.ino = null; }],
      ["invalid dev", (raw) => { raw.skipped[SKIPPED_PATH]!.dev = {}; }],
      ["invalid mode", (raw) => { raw.skipped[SKIPPED_PATH]!.mode = "0644"; }],
      ["negative mode", (raw) => { raw.skipped[SKIPPED_PATH]!.mode = -1; }],
      ["invalid skipped reason", (raw) => { raw.skipped[SKIPPED_PATH]!.reason = "binary"; }],
      ["unexpected skipped key", (raw) => { raw.skipped[SKIPPED_PATH]!.extra = true; }],
      ["malformed skipped entry", (raw) => {
        raw.skipped[SKIPPED_PATH] = [] as unknown as Record<string, unknown>;
      }],
    ];
    for (const [name, mutate] of invalidCases) {
      const raw = JSON.parse(original) as RawSearchIndex;
      mutate(raw);
      writeRaw(cwd, raw);
      const result = readSearchIndexResult(cwd, { config: loadConfig(cwd) });
      assert.equal(result.index, null, name);
      assert.equal(result.failure, "invalid-skipped", name);
    }

    // Recovery still works for a clean rebuild after any invalid schema.
    writeFileSync(join(cwd, SEARCH_PATH), original);
    assert.ok(readValid(cwd));
    rebuild(cwd);
    assert.ok(readValid(cwd)!.skipped[SKIPPED_PATH]);
  } finally {
    cleanupTemp(cwd);
  }
});
