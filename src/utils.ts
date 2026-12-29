import { createHash } from "node:crypto";

/** Extract text content from a tool result content item. */
export function contentText(item: { type: string; text?: string } | undefined): string {
  return item?.type === "text" && typeof item.text === "string" ? item.text : "";
}

export function hashKey(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export { isInitialized } from "./sync.js";
