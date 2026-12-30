import { createHash } from "node:crypto";

/** Extract text content from a tool result content item. */
export function contentText(item: { type: string; text?: string } | undefined): string {
  return item?.type === "text" && typeof item.text === "string" ? item.text : "";
}

export function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function hashKey(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export interface FileMetadataLike {
  size?: number;
  mtimeNs?: string;
  ctimeNs?: string;
  ino?: string;
  dev?: string;
}

/** Exact filesystem metadata identity used by validated metadata caches. */
export function sameFileMetadata(a: FileMetadataLike, b: FileMetadataLike): boolean {
  return (
    a.size !== undefined &&
    a.mtimeNs !== undefined &&
    a.ctimeNs !== undefined &&
    a.ino !== undefined &&
    a.dev !== undefined &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.ino === b.ino &&
    a.dev === b.dev
  );
}

export { isInitialized } from "./sync.js";
