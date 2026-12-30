/** Shared bounded-read limits for non-code metadata and documentation. */
export const MAX_CONFIG_BYTES = 1_000_000;
export const MAX_PACKAGE_JSON_BYTES = 8_000_000;
export const MAX_IGNORE_FILE_BYTES = 4_000_000;
export const MAX_METADATA_BYTES = 256 * 1024 * 1024;
export const MAX_METRICS_BYTES = 8_000_000;
export const DEFAULT_MAX_DOCUMENT_BYTES = 2_000_000;
export const DEFAULT_LOCK_STALE_MS = 10 * 60 * 1000;
