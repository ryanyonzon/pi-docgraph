import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";

import { DEFAULT_LOCK_STALE_MS } from "./limits.js";
import {
  resolveGeneratedPath,
  safeReadFileBounded,
  safeStatFile,
} from "./security.js";

export const LOCK_PATH = ".docgraph/write.lock";

interface LockInfo {
  pid?: unknown;
  token?: unknown;
  createdAt?: unknown;
}

function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = errorCode(error);
    return code === "EPERM";
  }
}

function lockFullPath(root: string): string {
  const full = resolveGeneratedPath(root, LOCK_PATH);
  mkdirSync(dirname(full), { recursive: true });
  const revalidated = resolveGeneratedPath(root, LOCK_PATH);
  if (revalidated !== full) {
    throw new Error("Docgraph lock path could not be validated.");
  }
  return full;
}

function tryCreateLock(root: string, token: string): { created: boolean; full: string } {
  const full = lockFullPath(root);
  try {
    const fd = openSync(full, "wx", 0o600);
    try {
      const payload = JSON.stringify({
        pid: process.pid,
        token,
        createdAt: new Date().toISOString(),
      });
      writeSync(fd, payload);
    } finally {
      closeSync(fd);
    }
    return { created: true, full };
  } catch (error) {
    if (errorCode(error) === "EEXIST") return { created: false, full };
    throw new Error(
      `Failed to acquire Docgraph write lock (${errorCode(error) || "unknown error"}).`,
    );
  }
}

function lockAgeMs(root: string): number {
  const stat = safeStatFile(root, LOCK_PATH);
  if (!stat.ok) return Number.POSITIVE_INFINITY;
  const mtimeMs = Number(stat.metadata.mtimeNs) / 1_000_000;
  return Number.isFinite(mtimeMs) ? Date.now() - mtimeMs : Number.POSITIVE_INFINITY;
}

/**
 * Acquire an exclusive per-repository mutation lock. Throws when another live
 * process holds the lock; dead/malformed stale locks are cleaned up safely.
 */
export function acquireRepoLock(root: string): () => void {
  const token = randomBytes(8).toString("hex");
  for (let attempt = 0; attempt < 2; attempt++) {
    const { created, full } = tryCreateLock(root, token);
    if (created) {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          const read = safeReadFileBounded(root, LOCK_PATH, 4096);
          if (!read.ok) return;
          let parsed: LockInfo;
          try {
            parsed = JSON.parse(read.content) as LockInfo;
          } catch {
            return;
          }
          if (parsed.token === token) unlinkSync(full);
        } catch {
          /* best-effort lock release */
        }
      };
    }

    const read = safeReadFileBounded(root, LOCK_PATH, 4096);
    if (!read.ok) {
      if (read.reason === "missing") continue;
      throw new Error(
        `Docgraph write lock could not be inspected (${read.reason}); retry after the other operation completes.`,
      );
    }
    let info: LockInfo = {};
    try {
      info = JSON.parse(read.content) as LockInfo;
    } catch {
      info = {};
    }
    const pid = typeof info.pid === "number" ? info.pid : -1;
    if (pid > 0 && isPidAlive(pid)) {
      throw new Error(
        `Docgraph is locked by another operation (pid ${pid}); retry after it completes.`,
      );
    }
    if (pid > 0 && !isPidAlive(pid)) {
      try {
        unlinkSync(full);
        continue;
      } catch {
        throw new Error(
          `Docgraph is locked by another operation (stale lock at ${LOCK_PATH}).`,
        );
      }
    }
    if (lockAgeMs(root) >= DEFAULT_LOCK_STALE_MS) {
      try {
        unlinkSync(full);
        continue;
      } catch {
        throw new Error(
          `Docgraph is locked by another operation (stale lock at ${LOCK_PATH}).`,
        );
      }
    }
    throw new Error(
      `Docgraph is locked by another operation (${LOCK_PATH}); retry after it completes.`,
    );
  }
  throw new Error(
    `Docgraph is locked by another operation (${LOCK_PATH}); retry after it completes.`,
  );
}

export function withRepoLock<T>(root: string, fn: () => T): T {
  const release = acquireRepoLock(root);
  try {
    return fn();
  } finally {
    release();
  }
}
