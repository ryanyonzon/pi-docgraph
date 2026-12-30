import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

import { loadConfig } from "../src/config.ts";
import { buildIndex, readIndex } from "../src/indexer.ts";
import { initService } from "../src/init.ts";
import {
  SEARCH_ANALYZER_VERSION,
  readSearchIndex,
} from "../src/search-index.ts";
import {
  cleanupTemp,
  makeTempRepo,
  readRepoFile,
  writeFiles,
  writeSearchFixture,
} from "./helpers.ts";

const SEARCH_PATH = ".docgraph/search-index.json";

type RawSearchIndex = {
  version: number;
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

function readValid(cwd: string) {
  return readSearchIndex(cwd, { config: loadConfig(cwd) });
}

function renamePath(raw: RawSearchIndex, oldPath: string, newPath: string): void {
  if (raw.files[oldPath]) {
    raw.files[newPath] = raw.files[oldPath]!;
    delete raw.files[oldPath];
  }
  if (raw.skipped[oldPath]) {
    raw.skipped[newPath] = raw.skipped[oldPath]!;
    delete raw.skipped[oldPath];
  }
  for (const filesMap of Object.values(raw.terms)) {
    if (Object.prototype.hasOwnProperty.call(filesMap, oldPath)) {
      filesMap[newPath] = filesMap[oldPath]!;
      delete filesMap[oldPath];
    }
  }
}

test("search index validation rejects malformed structure, numeric metadata, and postings", () => {
  const cwd = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    initService(cwd);
    const original = readRepoFile(cwd, SEARCH_PATH)!;
    assert.ok(readValid(cwd));

    const cases: Array<[string, (raw: RawSearchIndex) => void]> = [
      ["missing terms", (raw) => { delete (raw as Partial<RawSearchIndex>).terms; }],
      ["invalid schema version", (raw) => { raw.version = 999; }],
      ["invalid analyzer version", (raw) => { raw.analyzerVersion = "1"; }],
      ["invalid config hash", (raw) => { raw.configHash = "not-a-hash"; }],
      ["mismatched config hash", (raw) => { raw.configHash = "0".repeat(64); }],
      ["invalid generatedAt", (raw) => { raw.generatedAt = "yesterday"; }],
      ["unexpected top-level key", (raw) => { (raw as unknown as Record<string, unknown>).extra = true; }],
      ["invalid file hash", (raw) => { raw.files["src/ledger/engine.ts"]!.hash = "bad"; }],
      ["negative size", (raw) => { raw.files["src/ledger/engine.ts"]!.size = -1; }],
      ["non-positive lines", (raw) => { raw.files["src/ledger/engine.ts"]!.lines = 0; }],
      ["non-integer tokens", (raw) => { raw.files["src/ledger/engine.ts"]!.tokens = 1.5; }],
      ["invalid metadata type", (raw) => { raw.files["src/ledger/engine.ts"]!.mtimeNs = 123; }],
      ["unexpected file key", (raw) => { raw.files["src/ledger/engine.ts"]!.extra = 1; }],
      ["invalid skipped reason", (raw) => { raw.skipped["db/skipped.sql"] = { reason: "binary", size: 1 }; }],
      ["skipped path also indexed", (raw) => {
        raw.skipped["src/ledger/engine.ts"] = { reason: "size", size: 1 };
      }],
      ["invalid term key", (raw) => {
        raw.terms["___"] = { "src/ledger/engine.ts": [[1, [0]]] };
      }],
      ["overlong term key", (raw) => {
        raw.terms["a".repeat(600)] = { "src/ledger/engine.ts": [[1, [0]]] };
      }],
      ["empty term postings", (raw) => {
        raw.terms["payment"]!["src/ledger/engine.ts"] = [];
      }],
      ["posting line zero", (raw) => {
        raw.terms["payment"]!["src/ledger/engine.ts"] = [[0, [0]]];
      }],
      ["posting line beyond file", (raw) => {
        const lines = raw.files["src/ledger/engine.ts"]!.lines as number;
        raw.terms["payment"]!["src/ledger/engine.ts"] = [[lines + 1, [0]]];
      }],
      ["duplicate posting line", (raw) => {
        raw.terms["payment"]!["src/ledger/engine.ts"] = [[1, [0]], [1, [1]]];
      }],
      ["negative posting position", (raw) => {
        raw.terms["payment"]!["src/ledger/engine.ts"] = [[1, [-1]]];
      }],
      ["non-integer posting position", (raw) => {
        raw.terms["payment"]!["src/ledger/engine.ts"] = [[1, [0.5]]];
      }],
      ["posting position beyond tokens", (raw) => {
        const tokens = raw.files["src/ledger/engine.ts"]!.tokens as number;
        raw.terms["payment"]!["src/ledger/engine.ts"] = [[1, [tokens]]];
      }],
      ["unsorted positions", (raw) => {
        raw.terms["payment"]!["src/ledger/engine.ts"] = [[1, [1, 0]]];
      }],
      ["token frequency mismatch", (raw) => {
        const entry = raw.files["src/ledger/engine.ts"]!;
        entry.tokens = (entry.tokens as number) + 1;
      }],
      ["orphan term path", (raw) => {
        raw.terms["ghostterm"] = { "src/missing.ts": [[1, [0]]] };
      }],
      ["oversized posting structure", (raw) => {
        const lines = raw.files["src/ledger/engine.ts"]!.lines as number;
        raw.terms["payment"]!["src/ledger/engine.ts"] = Array.from(
          { length: lines + 1 },
          (_, i) => [i + 1, [0]],
        );
      }],
      ["oversized positions structure", (raw) => {
        const tokens = raw.files["src/ledger/engine.ts"]!.tokens as number;
        raw.terms["payment"]!["src/ledger/engine.ts"] = [
          [1, Array.from({ length: tokens + 1 }, (_, i) => i)],
        ];
      }],
    ];

    for (const [name, mutate] of cases) {
      const raw = JSON.parse(original) as RawSearchIndex;
      mutate(raw);
      writeRaw(cwd, raw);
      assert.equal(readValid(cwd), null, name);
    }

    writeFileSync(join(cwd, SEARCH_PATH), "{not valid json");
    assert.equal(readValid(cwd), null);
    assert.ok(readSearchIndex(cwd, { config: loadConfig(cwd) }) === null);
  } finally {
    cleanupTemp(cwd);
  }
});

test("search index validation enforces path security, exclusions, and file references", () => {
  const cwd = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    writeFiles(cwd, {
      "ignored/generated.sql": "-- ignored search-only artifact\nSELECT 1;\n",
    });
    initService(cwd);
    const original = readRepoFile(cwd, SEARCH_PATH)!;
    const originalMain = readRepoFile(cwd, ".docgraph/index.json")!;
    assert.ok(readValid(cwd));
    const oldPath = "db/migrations/001_sessions.sql";
    const oldRaw = JSON.parse(original) as RawSearchIndex;
    assert.ok(oldRaw.files[oldPath]);

    const badPaths = [
      "../outside.sql",
      "db/../../outside.sql",
      "/etc/passwd.sql",
      "C:/temp/evil.sql",
      "db\\migrations\\001_sessions.sql",
      "db//migrations/001_sessions.sql",
      ".docgraph/generated.sql",
      ".aws/config.sql",
      "config/secrets.yaml",
      "node_modules/pkg/file.sql",
      "ignored/generated.sql",
      "db/migrations/002_missing.sql",
    ];
    for (const bad of badPaths) {
      const raw = JSON.parse(original) as RawSearchIndex;
      renamePath(raw, oldPath, bad);
      writeRaw(cwd, raw);
      assert.equal(readValid(cwd), null, bad);
    }

    // Fingerprint mismatch against the structural index.
    {
      const raw = JSON.parse(original) as RawSearchIndex;
      raw.files["src/ledger/engine.ts"]!.hash = "f".repeat(64);
      writeRaw(cwd, raw);
      assert.equal(readValid(cwd), null, "search fingerprint mismatch");
    }
    {
      writeRaw(cwd, JSON.parse(original));
      const mainPath = join(cwd, ".docgraph/index.json");
      const mainRaw = JSON.parse(readRepoFile(cwd, ".docgraph/index.json")!) as {
        files: Record<string, { hash: string }>;
      };
      mainRaw.files["src/ledger/engine.ts"]!.hash = "e".repeat(64);
      writeFileSync(mainPath, JSON.stringify(mainRaw));
      assert.equal(readValid(cwd), null, "main fingerprint mismatch");
      writeFileSync(mainPath, originalMain);
    }

    // Missing main-index reference for an otherwise indexed source path.
    {
      writeRaw(cwd, JSON.parse(original));
      const mainRaw = JSON.parse(originalMain) as ReturnType<typeof readIndex>;
      delete mainRaw!.files["src/ledger/engine.ts"];
      writeFileSync(join(cwd, ".docgraph/index.json"), JSON.stringify(mainRaw));
      assert.equal(readValid(cwd), null, "missing main file reference");
    }

    // Recovery rebuild produces a valid sanitized index again.
    writeFileSync(join(cwd, ".docgraph/index.json"), originalMain);
    writeRaw(cwd, JSON.parse(original));
    assert.ok(readValid(cwd));
    writeFileSync(join(cwd, SEARCH_PATH), "corrupt");
    const rebuilt = buildIndex(cwd, { write: true });
    assert.ok(rebuilt.stats.search.filesIndexed > 0);
    assert.equal(readValid(cwd)!.analyzerVersion, SEARCH_ANALYZER_VERSION);
  } finally {
    cleanupTemp(cwd);
  }
});

test("search-index validation performs no source-content reads", () => {
  const cwd = makeTempRepo();
  try {
    writeSearchFixture(cwd);
    initService(cwd);

    const originalReadFileSync = fs.readFileSync;
    const readPaths: string[] = [];
    fs.readFileSync = ((path: Parameters<typeof fs.readFileSync>[0], ...args: unknown[]) => {
      readPaths.push(String(path));
      return (originalReadFileSync as (...a: unknown[]) => unknown)(path, ...args);
    }) as typeof fs.readFileSync;
    syncBuiltinESMExports();
    try {
      const result = readSearchIndex(cwd, { config: loadConfig(cwd) });
      assert.ok(result);
      const sourceReads = readPaths.filter(
        (p) => p.startsWith(cwd) && !p.startsWith(join(cwd, ".docgraph")),
      );
      assert.deepEqual(sourceReads, []);
    } finally {
      fs.readFileSync = originalReadFileSync;
      syncBuiltinESMExports();
    }
  } finally {
    cleanupTemp(cwd);
  }
});
