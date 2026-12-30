import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, {
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

import {
  openVerifiedRepoFile,
  safeHashFile,
  safeReadFile,
  safeReadFileBounded,
} from "../src/security.ts";
import {
  cleanupTemp,
  makeTempRepo,
  writeFiles,
} from "./helpers.ts";

type FsPatch = Partial<{
  openSync: typeof fs.openSync;
  readSync: typeof fs.readSync;
  closeSync: typeof fs.closeSync;
  fstatSync: typeof fs.fstatSync;
}>;

function patchFs(patch: FsPatch): () => void {
  const originals = {
    openSync: fs.openSync,
    readSync: fs.readSync,
    closeSync: fs.closeSync,
    fstatSync: fs.fstatSync,
  };
  if (patch.openSync) fs.openSync = patch.openSync;
  if (patch.readSync) fs.readSync = patch.readSync;
  if (patch.closeSync) fs.closeSync = patch.closeSync;
  if (patch.fstatSync) fs.fstatSync = patch.fstatSync;
  syncBuiltinESMExports();
  return () => {
    fs.openSync = originals.openSync;
    fs.readSync = originals.readSync;
    fs.closeSync = originals.closeSync;
    fs.fstatSync = originals.fstatSync;
    syncBuiltinESMExports();
  };
}

type Operation = "read" | "bounded" | "hash" | "open";

interface OperationResult {
  ok: boolean;
  content: string | null;
  reason?: string;
  serialized: string;
}

function exerciseOperation(
  operation: Operation,
  cwd: string,
  relPath: string,
  maxBytes = 1024,
): OperationResult {
  if (operation === "read") {
    const content = safeReadFile(cwd, relPath);
    return {
      ok: content !== null,
      content,
      serialized: String(content),
      ...(content === null ? { reason: "rejected" } : {}),
    };
  }
  if (operation === "bounded") {
    const result = safeReadFileBounded(cwd, relPath, maxBytes);
    return {
      ok: result.ok,
      content: result.ok ? result.content : null,
      serialized: JSON.stringify(result),
      ...(result.ok ? {} : { reason: result.reason }),
    };
  }
  if (operation === "hash") {
    const result = safeHashFile(cwd, relPath);
    return {
      ok: result.ok,
      content: null,
      serialized: JSON.stringify(result),
      ...(result.ok ? {} : { reason: result.reason }),
    };
  }
  const result = openVerifiedRepoFile(
    cwd,
    relPath,
    { requireFile: true, rejectBinary: true, maxBytes },
  );
  if (result.ok) fs.closeSync(result.file.fd);
  return {
    ok: result.ok,
    content: null,
    serialized: result.ok
      ? JSON.stringify({ ok: true })
      : JSON.stringify({ ok: false, reason: result.reason }),
    ...(result.ok ? {} : { reason: result.reason }),
  };
}

const OPERATIONS: Operation[] = ["read", "bounded", "hash", "open"];

function assertRejected(
  result: OperationResult,
  operation: Operation,
  expectedReason: string,
): void {
  assert.equal(result.ok, false, operation);
  if (operation !== "read") {
    assert.equal(result.reason, expectedReason, operation);
  }
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

test("regular file replacement before open is rejected by all verified operations", () => {
  for (const operation of OPERATIONS) {
    const cwd = makeTempRepo();
    try {
      writeFiles(cwd, {
        "data/target.txt": "ORIGINAL_CONTENT",
        "data/replacement.tmp": "REPLACEMENT_CONTENT",
      });
      const originalOpenSync = fs.openSync;
      const originalReadSync = fs.readSync;
      const originalCloseSync = fs.closeSync;
      let triggered = false;
      let successfulOpens = 0;
      let closeCalls = 0;
      let readCalls = 0;
      const restore = patchFs({
        openSync: ((...args: Parameters<typeof fs.openSync>) => {
          if (!triggered) {
            triggered = true;
            renameSync(
              join(cwd, "data", "replacement.tmp"),
              join(cwd, "data", "target.txt"),
            );
          }
          const fd = originalOpenSync(...args);
          successfulOpens++;
          return fd;
        }) as typeof fs.openSync,
        closeSync: ((fd: number) => {
          closeCalls++;
          return originalCloseSync(fd);
        }) as typeof fs.closeSync,
        readSync: ((...args: Parameters<typeof fs.readSync>) => {
          readCalls++;
          return originalReadSync(...args);
        }) as typeof fs.readSync,
      });
      try {
        const result = exerciseOperation(operation, cwd, "data/target.txt");
        assert.equal(triggered, true, operation);
        assertRejected(result, operation, "missing");
        assert.equal(result.serialized.includes("REPLACEMENT_CONTENT"), false, operation);
        assert.equal(readCalls, 0, operation);
        assert.equal(closeCalls, successfulOpens, operation);
      } finally {
        restore();
      }
    } finally {
      cleanupTemp(cwd);
    }
  }
});

test("final-component symlink replacement is rejected while internal symlinks still work", () => {
  for (const operation of OPERATIONS) {
    for (const replacement of ["outside", "internal"] as const) {
      const cwd = makeTempRepo();
      const outside = makeTempRepo();
      try {
        writeFiles(cwd, {
          "data/target.txt": "ORIGINAL_CONTENT",
          "data/other.txt": "OTHER_INTERNAL_CONTENT",
        });
        writeFileSync(join(outside, "target.txt"), "OUTSIDE_SECRET_CONTENT");
        const originalOpenSync = fs.openSync;
        const originalReadSync = fs.readSync;
        const originalCloseSync = fs.closeSync;
        let triggered = false;
        let successfulOpens = 0;
        let closeCalls = 0;
        const restore = patchFs({
          openSync: ((...args: Parameters<typeof fs.openSync>) => {
            if (!triggered) {
              triggered = true;
              rmSync(join(cwd, "data", "target.txt"));
              const linkTarget =
                replacement === "outside"
                  ? join(outside, "target.txt")
                  : "other.txt";
              symlinkSync(linkTarget, join(cwd, "data", "target.txt"));
            }
            const fd = originalOpenSync(...args);
            successfulOpens++;
            return fd;
          }) as typeof fs.openSync,
          closeSync: ((fd: number) => {
            closeCalls++;
            return originalCloseSync(fd);
          }) as typeof fs.closeSync,
          readSync: ((...args: Parameters<typeof fs.readSync>) => {
            return originalReadSync(...args);
          }) as typeof fs.readSync,
        });
        try {
          const result = exerciseOperation(operation, cwd, "data/target.txt");
          assert.equal(triggered, true, `${operation}/${replacement}`);
          assert.equal(result.ok, false, `${operation}/${replacement}`);
          assert.equal(
            result.serialized.includes("OUTSIDE_SECRET_CONTENT"),
            false,
            `${operation}/${replacement}`,
          );
          assert.equal(
            result.serialized.includes("OTHER_INTERNAL_CONTENT"),
            false,
            `${operation}/${replacement}`,
          );
          assert.equal(closeCalls, successfulOpens, `${operation}/${replacement}`);
        } finally {
          restore();
        }
      } finally {
        cleanupTemp(cwd);
        cleanupTemp(outside);
      }
    }
  }

  // Legitimate internal file symlinks remain supported.
  const cwd = makeTempRepo();
  try {
    const content = "INTERNAL_SYMLINK_CONTENT";
    writeFiles(cwd, { "data/real.txt": content });
    symlinkSync("real.txt", join(cwd, "data", "alias.txt"));
    assert.equal(safeReadFile(cwd, "data/alias.txt"), content);
    assert.equal(safeReadFileBounded(cwd, "data/alias.txt", 1024).ok, true);
    const hashed = safeHashFile(cwd, "data/alias.txt");
    assert.equal(hashed.ok, true);
    if (hashed.ok) assert.equal(hashed.hash, sha256(content));
    const opened = openVerifiedRepoFile(cwd, "data/alias.txt", {
      requireFile: true,
      rejectBinary: true,
    });
    assert.equal(opened.ok, true);
    if (opened.ok) fs.closeSync(opened.file.fd);
  } finally {
    cleanupTemp(cwd);
  }
});

test("parent-directory symlink replacement before open is rejected", () => {
  for (const operation of OPERATIONS) {
    const cwd = makeTempRepo();
    const outside = makeTempRepo();
    try {
      writeFiles(cwd, { "data/target.txt": "ORIGINAL_CONTENT" });
      writeFileSync(join(outside, "target.txt"), "OUTSIDE_SECRET_CONTENT");
      const originalOpenSync = fs.openSync;
      const originalReadSync = fs.readSync;
      const originalCloseSync = fs.closeSync;
      let triggered = false;
      let successfulOpens = 0;
      let closeCalls = 0;
      let readCalls = 0;
      const restore = patchFs({
        openSync: ((...args: Parameters<typeof fs.openSync>) => {
          if (!triggered) {
            triggered = true;
            renameSync(join(cwd, "data"), join(cwd, "data-backup"));
            symlinkSync(outside, join(cwd, "data"), "dir");
          }
          const fd = originalOpenSync(...args);
          successfulOpens++;
          return fd;
        }) as typeof fs.openSync,
        closeSync: ((fd: number) => {
          closeCalls++;
          return originalCloseSync(fd);
        }) as typeof fs.closeSync,
        readSync: ((...args: Parameters<typeof fs.readSync>) => {
          readCalls++;
          return originalReadSync(...args);
        }) as typeof fs.readSync,
      });
      try {
        const result = exerciseOperation(operation, cwd, "data/target.txt");
        assert.equal(triggered, true, operation);
        assertRejected(result, operation, "outside-repository");
        assert.equal(result.serialized.includes("OUTSIDE_SECRET_CONTENT"), false, operation);
        assert.equal(readCalls, 0, operation);
        assert.equal(closeCalls, successfulOpens, operation);
      } finally {
        restore();
      }
    } finally {
      cleanupTemp(cwd);
      cleanupTemp(outside);
    }
  }
});

test("path replacement after open is rejected before reading or hashing", () => {
  for (const operation of OPERATIONS) {
    const cwd = makeTempRepo();
    try {
      writeFiles(cwd, {
        "data/target.txt": "ORIGINAL_CONTENT",
        "data/replacement.tmp": "REPLACEMENT_CONTENT",
      });
      const originalOpenSync = fs.openSync;
      const originalReadSync = fs.readSync;
      const originalCloseSync = fs.closeSync;
      let triggered = false;
      let successfulOpens = 0;
      let closeCalls = 0;
      let readCalls = 0;
      const restore = patchFs({
        openSync: ((...args: Parameters<typeof fs.openSync>) => {
          const fd = originalOpenSync(...args);
          successfulOpens++;
          if (!triggered) {
            triggered = true;
            renameSync(
              join(cwd, "data", "replacement.tmp"),
              join(cwd, "data", "target.txt"),
            );
          }
          return fd;
        }) as typeof fs.openSync,
        closeSync: ((fd: number) => {
          closeCalls++;
          return originalCloseSync(fd);
        }) as typeof fs.closeSync,
        readSync: ((...args: Parameters<typeof fs.readSync>) => {
          readCalls++;
          return originalReadSync(...args);
        }) as typeof fs.readSync,
      });
      try {
        const result = exerciseOperation(operation, cwd, "data/target.txt");
        assert.equal(triggered, true, operation);
        assertRejected(result, operation, "missing");
        assert.equal(result.serialized.includes("ORIGINAL_CONTENT"), false, operation);
        assert.equal(result.serialized.includes("REPLACEMENT_CONTENT"), false, operation);
        assert.equal(readCalls, 0, operation);
        assert.equal(closeCalls, successfulOpens, operation);
      } finally {
        restore();
      }
    } finally {
      cleanupTemp(cwd);
    }
  }
});

test("opened descriptor identity and type mismatches are rejected and closed", () => {
  for (const operation of OPERATIONS) {
    const cwd = makeTempRepo();
    try {
      writeFiles(cwd, { "data/target.txt": "ORIGINAL_CONTENT" });
      const originalFstatSync = fs.fstatSync;
      const originalCloseSync = fs.closeSync;
      let closeCalls = 0;
      const restore = patchFs({
        fstatSync: ((...args: Parameters<typeof fs.fstatSync>) => {
          const real = originalFstatSync(...args) as unknown as {
            dev: bigint;
            ino: bigint;
            size: bigint;
          };
          return {
            isFile: () => true,
            isDirectory: () => false,
            isSymbolicLink: () => false,
            dev: real.dev,
            ino: real.ino + 1n,
            size: real.size,
          } as unknown as ReturnType<typeof fs.fstatSync>;
        }) as typeof fs.fstatSync,
        closeSync: ((fd: number) => {
          closeCalls++;
          return originalCloseSync(fd);
        }) as typeof fs.closeSync,
      });
      try {
        const result = exerciseOperation(operation, cwd, "data/target.txt");
        assertRejected(result, operation, "missing");
        assert.equal(closeCalls, 1, operation);
      } finally {
        restore();
      }

      const restoreType = patchFs({
        fstatSync: ((...args: Parameters<typeof fs.fstatSync>) => {
          const real = originalFstatSync(...args) as unknown as {
            dev: bigint;
            ino: bigint;
            size: bigint;
          };
          return {
            isFile: () => false,
            isDirectory: () => true,
            isSymbolicLink: () => false,
            dev: real.dev,
            ino: real.ino,
            size: real.size,
          } as unknown as ReturnType<typeof fs.fstatSync>;
        }) as typeof fs.fstatSync,
        closeSync: ((fd: number) => {
          closeCalls++;
          return originalCloseSync(fd);
        }) as typeof fs.closeSync,
      });
      const beforeType = closeCalls;
      try {
        const result = exerciseOperation(operation, cwd, "data/target.txt");
        assertRejected(result, operation, "not-a-file");
        assert.equal(closeCalls - beforeType, 1, operation);
      } finally {
        restoreType();
      }
    } finally {
      cleanupTemp(cwd);
    }
  }
});

test("all operations close descriptors on success, read errors, failures, and repetition", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "data/valid.txt": "VALID_CONTENT",
      "data/binary.txt": "text\0binary",
      "data/oversized.txt": "x".repeat(64),
    });

    const originalOpenSync = fs.openSync;
    const originalCloseSync = fs.closeSync;
    const originalReadSync = fs.readSync;
    let openCount = 0;
    let closeCount = 0;
    let failReads = false;
    const restore = patchFs({
      openSync: ((...args: Parameters<typeof fs.openSync>) => {
        const fd = originalOpenSync(...args);
        openCount++;
        return fd;
      }) as typeof fs.openSync,
      closeSync: ((fd: number) => {
        closeCount++;
        return originalCloseSync(fd);
      }) as typeof fs.closeSync,
      readSync: ((...args: Parameters<typeof fs.readSync>) => {
        if (failReads) throw new Error("injected read error");
        return originalReadSync(...args);
      }) as typeof fs.readSync,
    });

    try {
      for (let i = 0; i < 10; i++) {
        assert.equal(exerciseOperation("read", cwd, "data/valid.txt").ok, true);
        assert.equal(exerciseOperation("bounded", cwd, "data/valid.txt").ok, true);
        assert.equal(exerciseOperation("hash", cwd, "data/valid.txt").ok, true);
        assert.equal(exerciseOperation("open", cwd, "data/valid.txt").ok, true);
        assert.equal(openCount, closeCount);
      }

      // Oversized and binary rejection paths still close descriptors.
      assert.equal(exerciseOperation("bounded", cwd, "data/oversized.txt", 4).ok, false);
      assert.equal(openCount, closeCount);
      const binaryHash = exerciseOperation("hash", cwd, "data/binary.txt");
      assert.equal(binaryHash.ok, false);
      assert.equal(binaryHash.reason, "binary");
      assert.equal(openCount, closeCount);

      // Read/hash exceptions still close descriptors.
      failReads = true;
      assert.equal(exerciseOperation("read", cwd, "data/valid.txt").ok, false);
      assert.equal(openCount, closeCount);
      assert.equal(exerciseOperation("bounded", cwd, "data/valid.txt").ok, false);
      assert.equal(openCount, closeCount);
      assert.equal(exerciseOperation("hash", cwd, "data/valid.txt").ok, false);
      assert.equal(openCount, closeCount);
      failReads = false;

      // Validation failures do not leak descriptors either.
      assert.equal(exerciseOperation("read", cwd, "data/missing.txt").ok, false);
      assert.equal(exerciseOperation("bounded", cwd, "data/missing.txt").ok, false);
      assert.equal(exerciseOperation("hash", cwd, "data/missing.txt").ok, false);
      assert.equal(openCount, closeCount);
    } finally {
      restore();
    }
  } finally {
    cleanupTemp(cwd);
  }
});

test("verified hash and read match the opened file object", () => {
  const cwd = makeTempRepo();
  try {
    const content = "verified content for hashing\n";
    writeFiles(cwd, { "data/valid.txt": content });
    assert.equal(safeReadFile(cwd, "data/valid.txt"), content);
    const bounded = safeReadFileBounded(cwd, "data/valid.txt", 1024);
    assert.equal(bounded.ok, true);
    if (bounded.ok) assert.equal(bounded.content, content);
    const hashed = safeHashFile(cwd, "data/valid.txt");
    assert.equal(hashed.ok, true);
    if (hashed.ok) {
      assert.equal(hashed.hash, sha256(content));
      assert.equal(hashed.size, Buffer.byteLength(content));
    }
  } finally {
    cleanupTemp(cwd);
  }
});
