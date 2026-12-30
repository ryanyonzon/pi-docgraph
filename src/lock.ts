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
const LOCK_CLEANUP_PATH = ".docgraph/write.lock.cleanup";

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

function lockFullPath(root: string, relPath: string): string {
  const full = resolveGeneratedPath(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  const revalidated = resolveGeneratedPath(root, relPath);
  if (revalidated !== full) {
    throw new Error("Docgraph lock path could not be validated.");
  }
  return full;
}

function tryCreateLockFile(
  root: string,
  relPath: string,
  token: string,
): { created: boolean; full: string } {
  let full: string;
  try {
    full = lockFullPath(root, relPath);
  } catch (error) {
    throw new Error(
      `Failed to acquire Docgraph write lock (${errorCode(error) || "unknown error"}).`,
    );
  }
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

function lockAgeMs(root: string, relPath: string): number {
  const stat = safeStatFile(root, relPath);
  if (!stat.ok) return Number.POSITIVE_INFINITY;
  const mtimeMs = Number(stat.metadata.mtimeNs) / 1_000_000;
  return Number.isFinite(mtimeMs) ? Date.now() - mtimeMs : Number.POSITIVE_INFINITY;
}

function parseLockInfo(content: string): LockInfo {
  try {
    const parsed = JSON.parse(content) as unknown;
    return typeof parsed === "object" && parsed !== null
      ? (parsed as LockInfo)
      : {};
  } catch {
    return {};
  }
}

function isStaleLockInfo(root: string, relPath: string, info: LockInfo): boolean {
  const pid = typeof info.pid === "number" ? info.pid : -1;
  if (Number.isInteger(pid) && pid > 0) return !isPidAlive(pid);
  return lockAgeMs(root, relPath) >= DEFAULT_LOCK_STALE_MS;
}

function lockedError(info: LockInfo): Error {
  const pid = typeof info.pid === "number" && Number.isInteger(info.pid) && info.pid > 0
    ? info.pid
    : null;
  return new Error(
    pid !== null
      ? `Docgraph is locked by another operation (pid ${pid}); retry after it completes.`
      : `Docgraph is locked by another operation (${LOCK_PATH}); retry after it completes.`,
  );
}

function releaseOwnedLockFile(
  root: string,
  relPath: string,
  full: string,
  token: string,
): void {
  try {
    const read = safeReadFileBounded(root, relPath, 4096);
    if (!read.ok) return;
    const parsed = parseLockInfo(read.content);
    if (parsed.token === token) unlinkSync(full);
  } catch {
    /* best-effort lock release */
  }
}

/**
 * Serialize stale-lock cleanup so two processes cannot both decide the same
 * stale lock is removable and one delete a freshly acquired live lock.
 */
function acquireCleanupGuard(root: string, token: string): (() => void) | null {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { created, full } = tryCreateLockFile(root, LOCK_CLEANUP_PATH, token);
    if (created) {
      return () => releaseOwnedLockFile(root, LOCK_CLEANUP_PATH, full, token);
    }
    const read = safeReadFileBounded(root, LOCK_CLEANUP_PATH, 4096);
    if (!read.ok) {
      if (read.reason === "missing") continue;
      if (lockAgeMs(root, LOCK_CLEANUP_PATH) >= DEFAULT_LOCK_STALE_MS) {
        try {
          unlinkSync(full);
          continue;
        } catch {
          return null;
        }
      }
      return null;
    }
    const info = parseLockInfo(read.content);
    if (!isStaleLockInfo(root, LOCK_CLEANUP_PATH, info)) return null;
    try {
      unlinkSync(full);
      continue;
    } catch {
      return null;
    }
  }
  return null;
}

type StaleCleanupResult = "cleaned" | "missing" | "not-stale";

function cleanupStaleMainLock(root: string, token: string): StaleCleanupResult {
  const releaseGuard = acquireCleanupGuard(root, token);
  if (!releaseGuard) {
    throw new Error(
      `Docgraph is locked by another operation (${LOCK_PATH}); retry after it completes.`,
    );
  }
  try {
    const full = lockFullPath(root, LOCK_PATH);
    const read = safeReadFileBounded(root, LOCK_PATH, 4096);
    if (!read.ok) {
      if (read.reason === "missing") return "missing";
      if (lockAgeMs(root, LOCK_PATH) < DEFAULT_LOCK_STALE_MS) return "not-stale";
      try {
        unlinkSync(full);
        return "cleaned";
      } catch {
        return "not-stale";
      }
    }
    const info = parseLockInfo(read.content);
    if (!isStaleLockInfo(root, LOCK_PATH, info)) return "not-stale";
    try {
      unlinkSync(full);
      return "cleaned";
    } catch (error) {
      return errorCode(error) === "ENOENT" ? "missing" : "not-stale";
    }
  } finally {
    releaseGuard();
  }
}

/**
 * Acquire an exclusive per-repository mutation lock. Throws when another live
 * process holds the lock; dead/malformed stale locks are cleaned up under a
 * serialized cleanup guard so a stale lock can never delete a newly acquired
 * live lock.
 */
export function acquireRepoLock(root: string): () => void {
  const token = randomBytes(8).toString("hex");
  for (let attempt = 0; attempt < 4; attempt++) {
    const { created, full } = tryCreateLockFile(root, LOCK_PATH, token);
    if (created) {
      return () => releaseOwnedLockFile(root, LOCK_PATH, full, token);
    }

    const read = safeReadFileBounded(root, LOCK_PATH, 4096);
    if (!read.ok) {
      if (read.reason === "missing") continue;
      if (lockAgeMs(root, LOCK_PATH) < DEFAULT_LOCK_STALE_MS) {
        throw new Error(
          `Docgraph write lock could not be inspected (${read.reason}); retry after the other operation completes.`,
        );
      }
      if (cleanupStaleMainLock(root, token) !== "not-stale") continue;
      throw new Error(
        `Docgraph is locked by another operation (${LOCK_PATH}); retry after it completes.`,
      );
    }

    const info = parseLockInfo(read.content);
    if (!isStaleLockInfo(root, LOCK_PATH, info)) {
      throw lockedError(info);
    }
    if (cleanupStaleMainLock(root, token) !== "not-stale") continue;
    throw lockedError(info);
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
