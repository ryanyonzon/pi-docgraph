import { test } from "node:test";
import assert from "node:assert/strict";
import fs, {
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

import { buildContext } from "../src/context.ts";
import { loadConfig } from "../src/config.ts";
import { buildIndex, readIndex } from "../src/indexer.ts";
import { initService } from "../src/init.ts";
import {
  MAX_SEARCH_INDEX_BYTES,
  readSearchIndex,
  readSearchIndexResult,
} from "../src/search-index.ts";
import { safeReadFileBounded } from "../src/security.ts";
import {
  cleanupTemp,
  makeTempRepo,
  readRepoFile,
  writeFiles,
  writeSearchFixture,
} from "./helpers.ts";

const SEARCH_PATH = ".docgraph/search-index.json";
const SEARCH_ONLY_PATH = "db/migrations/001_sessions.sql";

type RawSearchIndex = {
  files: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
};

function writeRaw(cwd: string, raw: unknown): void {
  writeFileSync(join(cwd, SEARCH_PATH), JSON.stringify(raw));
}

function readValid(cwd: string) {
  return readSearchIndex(cwd, { config: loadConfig(cwd) });
}

function rebuild(cwd: string): void {
  buildIndex(cwd, { write: true });
  assert.ok(readValid(cwd));
}

function boundedReadWithOpenReplacement(
  cwd: string,
  relPath: string,
  maxBytes: number,
  replaceBeforeOpen: () => void,
) {
  const originalOpenSync = fs.openSync;
  const originalReadSync = fs.readSync;
  const originalCloseSync = fs.closeSync;
  let triggered = false;
  let openCalls = 0;
  let successfulOpens = 0;
  let closeCalls = 0;
  let readCalls = 0;

  fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
    openCalls++;
    if (!triggered) {
      triggered = true;
      replaceBeforeOpen();
    }
    const fd = originalOpenSync(...args);
    successfulOpens++;
    return fd;
  }) as typeof fs.openSync;
  fs.readSync = ((...args: Parameters<typeof fs.readSync>) => {
    readCalls++;
    return originalReadSync(...args);
  }) as typeof fs.readSync;
  fs.closeSync = ((fd: number) => {
    closeCalls++;
    return originalCloseSync(fd);
  }) as typeof fs.closeSync;
  syncBuiltinESMExports();

  try {
    const result = safeReadFileBounded(cwd, relPath, maxBytes);
    return { result, triggered, openCalls, successfulOpens, closeCalls, readCalls };
  } finally {
    fs.openSync = originalOpenSync;
    fs.readSync = originalReadSync;
    fs.closeSync = originalCloseSync;
    syncBuiltinESMExports();
  }
}

test("search-only files validate size, timestamps, identity, and metadata presence", () => {
  const cwd = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    initService(cwd);

    const projectIndex = readIndex(cwd)!;
    assert.equal(projectIndex.files[SEARCH_ONLY_PATH], undefined);
    assert.ok(readValid(cwd));

    // Unchanged search-only file remains valid.
    assert.ok(readValid(cwd)!.files[SEARCH_ONLY_PATH]);

    // Modified content with a changed size invalidates the entry.
    writeFiles(cwd, {
      [SEARCH_ONLY_PATH]: "-- session revocation sweep with a longer marker\nDELETE FROM sessions WHERE revoked = true;\n",
    });
    assert.equal(readValid(cwd), null);
    rebuild(cwd);

    // Same-size content change with changed timestamps invalidates the entry.
    const full = join(cwd, SEARCH_ONLY_PATH);
    const sameSize = readRepoFile(cwd, SEARCH_ONLY_PATH)!;
    writeFileSync(full, sameSize);
    utimesSync(full, new Date("2020-01-02T03:04:05.000Z"), new Date("2020-01-02T03:04:05.000Z"));
    assert.equal(readValid(cwd), null);
    rebuild(cwd);

    const originalRaw = readRepoFile(cwd, SEARCH_PATH)!;

    // Changed inode/device metadata in the persisted entry is detected.
    for (const field of ["ino", "dev"] as const) {
      const raw = JSON.parse(originalRaw) as RawSearchIndex;
      const entry = raw.files[SEARCH_ONLY_PATH]!;
      assert.equal(typeof entry[field], "string");
      entry[field] = (BigInt(entry[field] as string) + 1n).toString();
      writeRaw(cwd, raw);
      assert.equal(readValid(cwd), null, `${field} metadata mismatch`);
    }
    writeFileSync(join(cwd, SEARCH_PATH), originalRaw);

    // Missing required metadata cannot be silently accepted.
    for (const field of ["size", "mtimeNs", "ctimeNs", "ino", "dev"] as const) {
      const raw = JSON.parse(originalRaw) as RawSearchIndex;
      delete raw.files[SEARCH_ONLY_PATH]![field];
      writeRaw(cwd, raw);
      assert.equal(readValid(cwd), null, `missing ${field}`);
    }
    writeFileSync(join(cwd, SEARCH_PATH), originalRaw);
    assert.ok(readValid(cwd));

    // A filesystem replace that changes the inode also invalidates the entry.
    const replacement = join(cwd, "db/migrations/001_sessions.next.sql");
    writeFileSync(replacement, sameSize);
    renameSync(replacement, full);
    assert.equal(readValid(cwd), null);
  } finally {
    cleanupTemp(cwd);
  }
});

test("search-only files reject deleted, inaccessible, and unsafe paths", () => {
  const cwd = makeTempRepo();
  const outside = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    initService(cwd);
    const full = join(cwd, SEARCH_ONLY_PATH);
    const originalSql = readRepoFile(cwd, SEARCH_ONLY_PATH)!;

    rmSync(full);
    assert.equal(readValid(cwd), null);

    writeFileSync(full, originalSql);
    rebuild(cwd);
    rmSync(full);
    mkdirSync(full);
    assert.equal(readValid(cwd), null);
    rmSync(full, { recursive: true });

    writeFileSync(full, originalSql);
    rebuild(cwd);
    rmSync(full);
    writeFileSync(join(outside, "outside.sql"), "-- outside\nSELECT 1;\n");
    symlinkSync(join(outside, "outside.sql"), full);
    assert.equal(readValid(cwd), null);
  } finally {
    cleanupTemp(cwd);
    cleanupTemp(outside);
  }
});

test("search-only metadata validation performs no source-content reads", () => {
  const cwd = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    initService(cwd);
    writeFiles(cwd, {
      [SEARCH_ONLY_PATH]: "-- session revocation sweep\nDELETE FROM sessions WHERE revoked = true;\n",
    });

    const originalReadFileSync = fs.readFileSync;
    const originalOpenSync = fs.openSync;
    const readPaths: string[] = [];
    const openedPaths: string[] = [];
    fs.readFileSync = ((path: Parameters<typeof fs.readFileSync>[0], ...args: unknown[]) => {
      readPaths.push(String(path));
      return (originalReadFileSync as (...a: unknown[]) => unknown)(path, ...args);
    }) as typeof fs.readFileSync;
    fs.openSync = ((path: Parameters<typeof fs.openSync>[0], ...args: unknown[]) => {
      openedPaths.push(String(path));
      return (originalOpenSync as (...a: unknown[]) => unknown)(path, ...args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    try {
      const result = readSearchIndex(cwd, { config: loadConfig(cwd) });
      assert.equal(result, null);
      const isSourcePath = (p: string) =>
        p.startsWith(cwd) && !p.startsWith(join(cwd, ".docgraph"));
      assert.deepEqual([...readPaths, ...openedPaths].filter(isSourcePath), []);
    } finally {
      fs.readFileSync = originalReadFileSync;
      fs.openSync = originalOpenSync;
      syncBuiltinESMExports();
    }
  } finally {
    cleanupTemp(cwd);
  }
});

test("bounded search-index loading rejects oversized files before reading contents", () => {
  const cwd = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    initService(cwd);
    const projectIndex = readIndex(cwd)!;
    const config = loadConfig(cwd);
    const searchFull = join(cwd, SEARCH_PATH);
    // Extend sparsely so the test does not allocate the oversized file.
    truncateSync(searchFull, MAX_SEARCH_INDEX_BYTES + 1);

    const originalReadSync = fs.readSync;
    const originalReadFileSync = fs.readFileSync;
    const readFilePaths: string[] = [];
    let readSyncCalls = 0;
    let onReadCalls = 0;
    fs.readSync = ((...args: Parameters<typeof fs.readSync>) => {
      readSyncCalls++;
      return originalReadSync(...args);
    }) as typeof fs.readSync;
    fs.readFileSync = ((path: Parameters<typeof fs.readFileSync>[0], ...args: unknown[]) => {
      readFilePaths.push(String(path));
      return (originalReadFileSync as (...a: unknown[]) => unknown)(path, ...args);
    }) as typeof fs.readFileSync;
    syncBuiltinESMExports();
    try {
      const result = readSearchIndexResult(cwd, {
        config,
        projectIndex,
        onRead() {
          onReadCalls++;
        },
      });
      assert.equal(result.index, null);
      assert.equal(result.failure, "index-too-large");
      assert.equal(readSyncCalls, 0);
      assert.equal(onReadCalls, 0);
      assert.equal(readFilePaths.includes(searchFull), false);
    } finally {
      fs.readSync = originalReadSync;
      fs.readFileSync = originalReadFileSync;
      syncBuiltinESMExports();
    }
  } finally {
    cleanupTemp(cwd);
  }
});

test("bounded reading enforces the size boundary and survives file growth after stat", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "data/below.txt": "123456789",
      "data/at.txt": "1234567890",
      "data/over.txt": "12345678901",
      "data/race.txt": "x".repeat(1000),
    });

    const below = safeReadFileBounded(cwd, "data/below.txt", 10);
    assert.equal(below.ok, true);
    if (below.ok) {
      assert.equal(below.content, "123456789");
      assert.equal(below.bytes, 9);
    }
    const at = safeReadFileBounded(cwd, "data/at.txt", 10);
    assert.equal(at.ok, true);
    if (at.ok) assert.equal(at.content, "1234567890");
    const over = safeReadFileBounded(cwd, "data/over.txt", 10);
    assert.equal(over.ok, false);
    if (!over.ok) assert.equal(over.reason, "too-large");

    // Simulate a TOCTOU race: metadata reports a small file, but the actual
    // file is much larger. The bounded loop must stop after max + 1 bytes.
    const originalFstatSync = fs.fstatSync;
    const originalReadSync = fs.readSync;
    let bytesRead = 0;
    fs.fstatSync = ((...args: Parameters<typeof fs.fstatSync>) => {
      const real = originalFstatSync(...args) as { dev?: unknown; ino?: unknown };
      return {
        isFile: () => true,
        isDirectory: () => false,
        isSymbolicLink: () => false,
        size: 5n,
        dev: real.dev,
        ino: real.ino,
      } as unknown as ReturnType<typeof fs.fstatSync>;
    }) as typeof fs.fstatSync;
    fs.readSync = ((...args: Parameters<typeof fs.readSync>) => {
      const count = originalReadSync(...args);
      bytesRead += count;
      return count;
    }) as typeof fs.readSync;
    syncBuiltinESMExports();
    try {
      const raced = safeReadFileBounded(cwd, "data/race.txt", 16);
      assert.equal(raced.ok, false);
      if (!raced.ok) assert.equal(raced.reason, "too-large");
      assert.ok(bytesRead > 0 && bytesRead <= 17, `bounded read ${bytesRead}`);
    } finally {
      fs.fstatSync = originalFstatSync;
      fs.readSync = originalReadSync;
      syncBuiltinESMExports();
    }
  } finally {
    cleanupTemp(cwd);
  }
});

test("bounded reading rejects final-component symlink replacement before opening", () => {
  const cwd = makeTempRepo();
  const outside = makeTempRepo();
  try {
    writeFiles(cwd, { [SEARCH_PATH]: '{"inside":true}' });
    const outsideFile = join(outside, "search-index.json");
    writeFileSync(outsideFile, "OUTSIDE_SECRET_CONTENT");

    const race = boundedReadWithOpenReplacement(cwd, SEARCH_PATH, 1024, () => {
      rmSync(join(cwd, SEARCH_PATH));
      symlinkSync(outsideFile, join(cwd, SEARCH_PATH));
    });

    assert.equal(race.triggered, true);
    assert.equal(race.result.ok, false);
    assert.equal(race.readCalls, 0);
    assert.equal(race.closeCalls, race.successfulOpens);
    assert.equal(JSON.stringify(race.result).includes("OUTSIDE_SECRET_CONTENT"), false);
  } finally {
    cleanupTemp(cwd);
    cleanupTemp(outside);
  }
});

test("bounded reading rejects intermediate-directory symlink replacement before opening", () => {
  const cwd = makeTempRepo();
  const outside = makeTempRepo();
  try {
    writeFiles(cwd, { [SEARCH_PATH]: '{"inside":true}' });
    writeFileSync(join(outside, "search-index.json"), "OUTSIDE_SECRET_CONTENT");
    const docDir = join(cwd, ".docgraph");
    const backup = join(cwd, ".docgraph-backup");

    const race = boundedReadWithOpenReplacement(cwd, SEARCH_PATH, 1024, () => {
      renameSync(docDir, backup);
      symlinkSync(outside, docDir, "dir");
    });

    assert.equal(race.triggered, true);
    assert.equal(race.successfulOpens, 1);
    assert.equal(race.result.ok, false);
    if (!race.result.ok) assert.equal(race.result.reason, "outside-repository");
    assert.equal(race.readCalls, 0);
    assert.equal(race.closeCalls, race.successfulOpens);
    assert.equal(JSON.stringify(race.result).includes("OUTSIDE_SECRET_CONTENT"), false);
  } finally {
    cleanupTemp(cwd);
    cleanupTemp(outside);
  }
});

test("bounded reading rejects same-path regular file replacement by inode mismatch", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, { [SEARCH_PATH]: '{"original":true}' });
    const replacement = join(cwd, ".docgraph", "replacement.tmp");
    writeFileSync(replacement, '{"replacement":true}');

    const race = boundedReadWithOpenReplacement(cwd, SEARCH_PATH, 1024, () => {
      renameSync(replacement, join(cwd, SEARCH_PATH));
    });

    assert.equal(race.triggered, true);
    assert.equal(race.successfulOpens, 1);
    assert.equal(race.result.ok, false);
    if (!race.result.ok) assert.equal(race.result.reason, "missing");
    assert.equal(race.readCalls, 0);
    assert.equal(race.closeCalls, race.successfulOpens);
    assert.equal(JSON.stringify(race.result).includes("replacement"), false);
  } finally {
    cleanupTemp(cwd);
  }
});

test("bounded reading accepts an unchanged legitimate file", () => {
  const cwd = makeTempRepo();
  try {
    const content = '{"ok":true}';
    writeFiles(cwd, { [SEARCH_PATH]: content });
    const result = safeReadFileBounded(cwd, SEARCH_PATH, 1024);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.content, content);
      assert.equal(result.bytes, Buffer.byteLength(content));
    }
  } finally {
    cleanupTemp(cwd);
  }
});

test("bounded loading closes file handles on success, rejection, and errors", () => {
  const cwd = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    initService(cwd);
    writeFiles(cwd, {
      "data/valid.txt": "ok",
      "data/oversized.txt": "0123456789abcdef",
    });

    const originalOpenSync = fs.openSync;
    const originalCloseSync = fs.closeSync;
    const originalReadSync = fs.readSync;
    let openCount = 0;
    let closeCount = 0;
    fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
      openCount++;
      return originalOpenSync(...args);
    }) as typeof fs.openSync;
    fs.closeSync = ((fd: number) => {
      closeCount++;
      return originalCloseSync(fd);
    }) as typeof fs.closeSync;
    syncBuiltinESMExports();
    try {
      assert.equal(safeReadFileBounded(cwd, "data/valid.txt", 10).ok, true);
      assert.equal(safeReadFileBounded(cwd, "data/oversized.txt", 4).ok, false);
      assert.equal(openCount, closeCount);

      // A read failure still closes the descriptor.
      fs.readSync = (() => {
        throw new Error("injected read failure");
      }) as typeof fs.readSync;
      syncBuiltinESMExports();
      const failed = safeReadFileBounded(cwd, "data/valid.txt", 10);
      assert.equal(failed.ok, false);
      if (!failed.ok) assert.equal(failed.reason, "missing");
      assert.equal(openCount, closeCount);
    } finally {
      fs.openSync = originalOpenSync;
      fs.closeSync = originalCloseSync;
      fs.readSync = originalReadSync;
      syncBuiltinESMExports();
    }

    // Malformed JSON preserves the existing corrupt-json failure convention.
    writeFileSync(join(cwd, SEARCH_PATH), "{not valid json");
    const corrupt = readSearchIndexResult(cwd, {
      config: loadConfig(cwd),
      projectIndex: readIndex(cwd),
    });
    assert.equal(corrupt.index, null);
    assert.equal(corrupt.failure, "corrupt-json");

    // Missing/inaccessible paths preserve the existing missing convention.
    rmSync(join(cwd, SEARCH_PATH));
    const missing = readSearchIndexResult(cwd, {
      config: loadConfig(cwd),
      projectIndex: readIndex(cwd),
    });
    assert.equal(missing.index, null);
    assert.equal(missing.failure, "missing");
  } finally {
    cleanupTemp(cwd);
  }
});

test("context retrieval keeps zero source reads across stale, deleted, oversized, and malformed indexes", () => {
  const cwd = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    initService(cwd);

    const installInstrumentation = () => {
      const originalReadFileSync = fs.readFileSync;
      const originalOpenSync = fs.openSync;
      const originalReadSync = fs.readSync;
      const fdPaths = new Map<number, string>();
      const sourceReads: string[] = [];
      const isSourcePath = (path: string) =>
        path.startsWith(cwd) && !path.startsWith(join(cwd, ".docgraph"));
      fs.readFileSync = ((path: Parameters<typeof fs.readFileSync>[0], ...args: unknown[]) => {
        const full = String(path);
        if (isSourcePath(full)) sourceReads.push(full);
        return (originalReadFileSync as (...a: unknown[]) => unknown)(path, ...args);
      }) as typeof fs.readFileSync;
      fs.openSync = ((path: Parameters<typeof fs.openSync>[0], ...args: unknown[]) => {
        const full = String(path);
        const fd = (originalOpenSync as (...a: unknown[]) => number)(path, ...args);
        if (typeof fd === "number") fdPaths.set(fd, full);
        return fd;
      }) as typeof fs.openSync;
      fs.readSync = ((fd: Parameters<typeof fs.readSync>[0], ...args: unknown[]) => {
        const full = fdPaths.get(fd as number);
        if (full && isSourcePath(full)) sourceReads.push(full);
        return (originalReadSync as (...a: unknown[]) => number)(fd, ...args);
      }) as typeof fs.readSync;
      syncBuiltinESMExports();
      return {
        sourceReads,
        restore() {
          fs.readFileSync = originalReadFileSync;
          fs.openSync = originalOpenSync;
          fs.readSync = originalReadSync;
          syncBuiltinESMExports();
        },
      };
    };

    const run = (query: string) => {
      const instrumentation = installInstrumentation();
      try {
        const result = buildContext(cwd, { query, budget: 1200 });
        assert.equal(result.search.sourceReads, 0);
        assert.equal(result.search.recovered, false);
        assert.deepEqual(instrumentation.sourceReads, []);
        return result;
      } finally {
        instrumentation.restore();
      }
    };

    const behaviorQuery = "How does the application retry a failed payment?";
    const searchOnlyQuery = "session expiration cleanup";

    // 1. Valid, unchanged search index.
    const valid = run(behaviorQuery);
    assert.equal(valid.search.executed, true);
    assert.equal(valid.search.empty, false);
    assert.match(valid.text, /src\/ledger\/engine\.ts/);
    const validSearchOnly = run(searchOnlyQuery);
    assert.match(validSearchOnly.text, /db\/migrations\/001_sessions\.sql/);

    // 2. Search-only file metadata changed.
    writeFiles(cwd, {
      [SEARCH_ONLY_PATH]: "-- changed session marker\nSELECT 1;\n",
    });
    const changed = run(searchOnlyQuery);
    assert.equal(changed.search.empty, true);
    assert.match(changed.text, /docgraph_sync/);

    // 3. Search-only file deleted.
    rmSync(join(cwd, SEARCH_ONLY_PATH));
    const deleted = run(searchOnlyQuery);
    assert.equal(deleted.search.empty, true);

    // 4. Persisted search index oversized (sparse file).
    truncateSync(join(cwd, SEARCH_PATH), MAX_SEARCH_INDEX_BYTES + 1);
    const oversized = run(behaviorQuery);
    assert.equal(oversized.search.empty, true);
    assert.match(oversized.text, /docgraph_sync/);

    // 5. Persisted search index malformed.
    writeFileSync(join(cwd, SEARCH_PATH), "{not valid json");
    const malformed = run(behaviorQuery);
    assert.equal(malformed.search.empty, true);
    assert.match(malformed.text, /corrupt-json/);
  } finally {
    cleanupTemp(cwd);
  }
});
