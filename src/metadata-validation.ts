import type {
  CachedFileMetadata,
  Diagnostic,
  DocumentRecord,
  DocMetadata,
  Manifest,
  ProjectIndex,
} from "./types.js";
import { INDEX_VERSION, MANIFEST_VERSION, METADATA_CACHE_VERSION } from "./types.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isMetadataString(value: unknown): value is string {
  return typeof value === "string" && /^\d+$/.test(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isMetadataSnapshot(value: unknown): value is CachedFileMetadata {
  if (!isPlainObject(value)) return false;
  if (!isNonNegativeInteger(value.size)) return false;
  for (const key of ["mtimeNs", "ctimeNs", "ino", "dev"] as const) {
    if (!isMetadataString(value[key])) return false;
  }
  if (value.mode !== undefined && !isNonNegativeInteger(value.mode)) return false;
  return true;
}

function isDiagnostics(value: unknown): value is Diagnostic[] {
  if (!Array.isArray(value)) return false;
  return value.every(
    (item) =>
      isPlainObject(item) &&
      isString(item.kind) &&
      isString(item.message) &&
      (item.path === undefined || isString(item.path)) &&
      (item.code === undefined || isString(item.code)),
  );
}

function isRouteInfo(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (!isString(value.method) || !isString(value.path)) return false;
  if (value.line !== undefined && !isPositiveInteger(value.line)) return false;
  if (value.framework !== undefined && !isString(value.framework)) return false;
  return true;
}

function isSymbolInfo(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (!isString(value.name) || !isString(value.kind)) return false;
  if (!isPositiveInteger(value.line)) return false;
  if (value.endLine !== undefined && !isPositiveInteger(value.endLine)) return false;
  if (typeof value.exported !== "boolean") return false;
  return true;
}

function isIndexedFile(key: string, value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (value.path !== key) return false;
  if (!isString(value.language) || !isSha256(value.hash)) return false;
  if (!isNonNegativeInteger(value.size)) return false;
  if (!Array.isArray(value.symbols) || !value.symbols.every(isSymbolInfo)) return false;
  if (!isStringArray(value.imports) || !isStringArray(value.exports)) return false;
  if (!Array.isArray(value.routes) || !value.routes.every(isRouteInfo)) return false;
  if (!isStringArray(value.envVars) || !isStringArray(value.models)) return false;
  if (typeof value.test !== "boolean") return false;
  for (const field of ["mtimeNs", "ctimeNs", "ino", "dev", "analyzerVersion"] as const) {
    if (value[field] !== undefined && !isString(value[field])) return false;
  }
  if (value.gitDirty !== undefined && typeof value.gitDirty !== "boolean") return false;
  return true;
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isRepoRelativeKey(value: unknown): value is string {
  if (!isString(value) || value.length === 0) return false;
  if (value.includes("\\") || value.includes("\0") || value.startsWith("/")) return false;
  return value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isPlainObject(value) &&
    Object.values(value).every((item) => typeof item === "string")
  );
}

function isValidPackageJsonMetadata(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  for (const key of ["name", "version", "description", "main", "module"] as const) {
    if (value[key] !== undefined && !isString(value[key])) return false;
  }
  if (
    value.bin !== undefined &&
    !(isString(value.bin) || isStringRecord(value.bin))
  ) {
    return false;
  }
  for (const key of [
    "scripts",
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ] as const) {
    if (value[key] !== undefined && !isStringRecord(value[key])) return false;
  }
  if (value.workspaces !== undefined) {
    if (Array.isArray(value.workspaces)) {
      if (!isStringArray(value.workspaces)) return false;
    } else if (isPlainObject(value.workspaces)) {
      if (
        value.workspaces.packages !== undefined &&
        !isStringArray(value.workspaces.packages)
      ) {
        return false;
      }
    } else {
      return false;
    }
  }
  if (value.engines !== undefined) {
    if (
      !isPlainObject(value.engines) ||
      (value.engines.node !== undefined && !isString(value.engines.node))
    ) {
      return false;
    }
  }
  return true;
}

function isValidCachedPackageMetadata(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (!isSha256(value.hash)) return false;
  if (value.metadata !== null && !isValidPackageJsonMetadata(value.metadata)) return false;
  return true;
}

function isValidCachedIgnoreFile(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    isRepoRelativeKey(value.path) &&
    isSha256(value.hash) &&
    isMetadataSnapshot(value.metadata) &&
    isStringArray(value.lines)
  );
}

function isValidCachedWorkspaceConfig(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    isRepoRelativeKey(value.path) &&
    isSha256(value.hash) &&
    isMetadataSnapshot(value.metadata) &&
    isStringArray(value.globs) &&
    (value.gitDirty === undefined || typeof value.gitDirty === "boolean")
  );
}

/** Accept legacy cached configs missing newer optional fields; normalizeConfig fills defaults. */
function isValidCachedConfig(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (value.context !== undefined) {
    if (!isPlainObject(value.context)) return false;
    for (const key of ["defaultBudget", "maximumBudget"] as const) {
      if (
        value.context[key] !== undefined &&
        !isPositiveFiniteNumber(value.context[key])
      ) {
        return false;
      }
    }
    if (
      value.context.budgetMode !== undefined &&
      value.context.budgetMode !== "soft" &&
      value.context.budgetMode !== "hard"
    ) {
      return false;
    }
  }
  if (value.exclude !== undefined && !isStringArray(value.exclude)) return false;
  if (value.indexing !== undefined) {
    if (!isPlainObject(value.indexing)) return false;
    for (const key of ["maxAnalysisBytes", "maxDocumentBytes"] as const) {
      if (
        value.indexing[key] !== undefined &&
        !isPositiveFiniteNumber(value.indexing[key])
      ) {
        return false;
      }
    }
  }
  if (value.metrics !== undefined) {
    if (!isPlainObject(value.metrics)) return false;
    if (value.metrics.enabled !== undefined && typeof value.metrics.enabled !== "boolean") {
      return false;
    }
  }
  return true;
}

function isValidCachedConfigFile(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    isRepoRelativeKey(value.path) &&
    isSha256(value.hash) &&
    isMetadataSnapshot(value.metadata) &&
    isValidCachedConfig(value.config)
  );
}

function validateMetadataCache(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (value.version !== METADATA_CACHE_VERSION) return false;
  if (!isPlainObject(value.packages)) return false;
  for (const [path, entry] of Object.entries(value.packages)) {
    if (!isRepoRelativeKey(path) || !isValidCachedPackageMetadata(entry)) return false;
  }
  if (
    value.workspaceConfig !== null &&
    !isValidCachedWorkspaceConfig(value.workspaceConfig)
  ) {
    return false;
  }
  if (value.ignoreFile !== null && !isValidCachedIgnoreFile(value.ignoreFile)) {
    return false;
  }
  if (value.ignoreFiles !== undefined) {
    if (
      !Array.isArray(value.ignoreFiles) ||
      !value.ignoreFiles.every(isValidCachedIgnoreFile)
    ) {
      return false;
    }
  }
  if (value.configFile !== null && !isValidCachedConfigFile(value.configFile)) {
    return false;
  }
  return true;
}

function isSearchIndexingStats(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const fields = [
    "searchableFiles",
    "filesIndexed",
    "filesReused",
    "filesRemoved",
    "filesSkipped",
    "bytesProcessed",
    "sourceReads",
    "cacheHits",
    "cacheMisses",
    "indexReads",
    "indexBytesRead",
    "totalFiles",
    "totalTerms",
    "durationMs",
  ] as const;
  return fields.every((field) => isNonNegativeInteger(value[field]));
}

function isDocumentAnalysisStats(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const fields = [
    "documents",
    "documentReads",
    "documentBytesRead",
    "sourceFingerprints",
    "sourceFingerprintCacheHits",
    "directoryScans",
    "unreadableDocuments",
    "oversizedDocuments",
  ] as const;
  return fields.every((field) => isNonNegativeInteger(value[field]));
}

function isIndexingStats(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const fields = [
    "discoveredFiles",
    "files",
    "sourceFiles",
    "testFiles",
    "symbols",
    "parsedFiles",
    "astParses",
    "reusedFiles",
    "filesRead",
    "bytesRead",
    "fingerprintReads",
    "filesHashed",
    "metadataCacheHits",
    "metadataCacheMisses",
    "packageMetadataReads",
    "packageMetadataCacheHits",
    "packageMetadataCacheMisses",
    "workspaceConfigReads",
    "workspaceConfigCacheHits",
    "workspaceConfigCacheMisses",
    "configReads",
    "configCacheHits",
    "configCacheMisses",
    "indexCacheReads",
    "indexCacheBytesRead",
    "ancillaryContentReads",
    "ancillaryBytesRead",
    "filesystemStatOperations",
    "directoryEntriesRead",
    "skippedAnalysisFiles",
    "durationMs",
  ] as const;
  if (!fields.every((field) => isNonNegativeInteger(value[field]))) return false;
  if (!isSearchIndexingStats(value.search)) return false;
  if (
    value.documentAnalysis !== undefined &&
    !isDocumentAnalysisStats(value.documentAnalysis)
  ) {
    return false;
  }
  return true;
}

function validateStack(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (
    !Array.isArray(value.languages) ||
    !value.languages.every(
      (entry) =>
        isPlainObject(entry) &&
        isString(entry.name) &&
        isNonNegativeInteger(entry.files),
    )
  ) {
    return false;
  }
  if (!isStringArray(value.frameworks)) return false;
  if (!isNullableString(value.runtime)) return false;
  if (!isNullableString(value.packageManager)) return false;
  if (!isStringArray(value.dependencies)) return false;
  if (!isStringArray(value.devDependencies)) return false;
  if (
    !isPlainObject(value.commands) ||
    !Object.values(value.commands).every((item) => typeof item === "string")
  ) {
    return false;
  }
  if (!isStringArray(value.configFiles)) return false;
  return true;
}

export type MetadataValidationFailure = "incompatible-version" | "invalid-schema";

export function validateProjectIndex(
  value: unknown,
): { ok: true; index: ProjectIndex } | { ok: false; reason: MetadataValidationFailure } {
  if (!isPlainObject(value)) return { ok: false, reason: "invalid-schema" };
  if (value.version !== INDEX_VERSION) return { ok: false, reason: "incompatible-version" };
  if (!isString(value.generatedAt)) return { ok: false, reason: "invalid-schema" };
  if (!isNullableString(value.gitRevision)) return { ok: false, reason: "invalid-schema" };
  if (!isSha256(value.configHash)) return { ok: false, reason: "invalid-schema" };
  if (!validateMetadataCache(value.metadataCache)) {
    return { ok: false, reason: "invalid-schema" };
  }
  if (
    !isPlainObject(value.project) ||
    !isNullableString(value.project.name) ||
    !isNullableString(value.project.version) ||
    !isNullableString(value.project.description) ||
    !isStringArray(value.project.workspaces) ||
    !Array.isArray(value.project.packages) ||
    !value.project.packages.every(
      (pkg) => isPlainObject(pkg) && isString(pkg.path) && isString(pkg.name),
    )
  ) {
    return { ok: false, reason: "invalid-schema" };
  }
  if (!validateStack(value.stack)) return { ok: false, reason: "invalid-schema" };
  if (
    !Array.isArray(value.directories) ||
    !value.directories.every(
      (dir) =>
        isPlainObject(dir) && isString(dir.path) && isNonNegativeInteger(dir.files),
    )
  ) {
    return { ok: false, reason: "invalid-schema" };
  }
  if (
    !Array.isArray(value.entryPoints) ||
    !value.entryPoints.every(
      (entry) => isPlainObject(entry) && isString(entry.path) && isString(entry.kind),
    )
  ) {
    return { ok: false, reason: "invalid-schema" };
  }
  if (!isStringArray(value.importantFiles)) return { ok: false, reason: "invalid-schema" };
  if (!isPlainObject(value.files)) return { ok: false, reason: "invalid-schema" };
  for (const [key, entry] of Object.entries(value.files)) {
    if (!isIndexedFile(key, entry)) return { ok: false, reason: "invalid-schema" };
  }
  if (
    !isPlainObject(value.dependencies) ||
    !Array.isArray(value.dependencies.internal) ||
    !value.dependencies.internal.every(
      (dep) => isPlainObject(dep) && isString(dep.from) && isString(dep.to),
    )
  ) {
    return { ok: false, reason: "invalid-schema" };
  }
  if (
    !Array.isArray(value.routes) ||
    !value.routes.every((route) => isRouteInfo(route) && isString((route as Record<string, unknown>).file))
  ) {
    return { ok: false, reason: "invalid-schema" };
  }
  if (
    !isPlainObject(value.envVars) ||
    !Object.values(value.envVars).every(isStringArray)
  ) {
    return { ok: false, reason: "invalid-schema" };
  }
  if (
    !Array.isArray(value.models) ||
    !value.models.every(
      (model) => isPlainObject(model) && isString(model.name) && isString(model.file),
    )
  ) {
    return { ok: false, reason: "invalid-schema" };
  }
  if (
    !Array.isArray(value.tests) ||
    !value.tests.every(
      (test) =>
        isPlainObject(test) &&
        isString(test.file) &&
        isNullableString(test.target),
    )
  ) {
    return { ok: false, reason: "invalid-schema" };
  }
  if (!isIndexingStats(value.stats)) return { ok: false, reason: "invalid-schema" };
  if (value.diagnostics !== undefined && !isDiagnostics(value.diagnostics)) {
    return { ok: false, reason: "invalid-schema" };
  }
  return { ok: true, index: value as unknown as ProjectIndex };
}

function validateDocMetadata(value: unknown): value is DocMetadata {
  if (!isPlainObject(value)) return false;
  return (
    isString(value.purpose) &&
    (value.audience === "Human" || value.audience === "AI" || value.audience === "Both") &&
    isString(value.sourceOfTruth) &&
    isString(value.lastUpdated) &&
    isStringArray(value.dependsOn) &&
    isStringArray(value.referencedBy) &&
    isStringArray(value.sources)
  );
}

function validateDocumentRecord(key: string, value: unknown): value is DocumentRecord {
  if (!isPlainObject(value)) return false;
  if (value.path !== key || !isString(value.title) || !isSha256(value.hash)) return false;
  if (
    !Array.isArray(value.headings) ||
    !value.headings.every(
      (heading) =>
        isPlainObject(heading) &&
        isPositiveInteger(heading.level) &&
        (heading.level as number) <= 6 &&
        isString(heading.text) &&
        isString(heading.slug) &&
        isPositiveInteger(heading.line),
    )
  ) {
    return false;
  }
  if (!validateDocMetadata(value.metadata)) return false;
  if (
    !Array.isArray(value.refs) ||
    !value.refs.every(
      (ref) =>
        isPlainObject(ref) &&
        isString(ref.path) &&
        (ref.symbol === undefined || isString(ref.symbol)) &&
        (ref.kind === "explicit" || ref.kind === "link" || ref.kind === "mention"),
    )
  ) {
    return false;
  }
  if (!isStringArray(value.sources)) return false;
  if (
    !isPlainObject(value.sourceFingerprints) ||
    !Object.values(value.sourceFingerprints).every((hash) => isString(hash))
  ) {
    return false;
  }
  if (value.sourceMetadata !== undefined) {
    if (!isPlainObject(value.sourceMetadata)) return false;
    if (!Object.values(value.sourceMetadata).every(isMetadataSnapshot)) return false;
  }
  if (value.documentMetadata !== undefined && !isMetadataSnapshot(value.documentMetadata)) {
    return false;
  }
  if (!isPlainObject(value.verification)) return false;
  const verification = value.verification;
  if (
    !["verified", "needs-review", "unverified", "invalid"].includes(
      String(verification.state),
    )
  ) {
    return false;
  }
  if (
    !isNullableString(verification.reviewedAt) ||
    !isNullableString(verification.reviewedRevision) ||
    !(verification.reviewedBy === null || verification.reviewedBy === "agent") ||
    !isNullableString(verification.reviewedDocHash) ||
    !(
      verification.reviewedSources === null ||
      (isPlainObject(verification.reviewedSources) &&
        Object.values(verification.reviewedSources).every((hash) => isString(hash)))
    )
  ) {
    return false;
  }
  if (verification.note !== undefined && !isString(verification.note)) return false;
  if (!isPlainObject(value.structural)) return false;
  const structural = value.structural;
  if (
    typeof structural.valid !== "boolean" ||
    !isNullableString(structural.checkedAt) ||
    !Array.isArray(structural.issues) ||
    !structural.issues.every(
      (issue) =>
        isPlainObject(issue) &&
        isString(issue.kind) &&
        isString(issue.target) &&
        isString(issue.message),
    )
  ) {
    return false;
  }
  return true;
}

export function validateManifest(
  value: unknown,
): { ok: true; manifest: Manifest } | { ok: false; reason: MetadataValidationFailure } {
  if (!isPlainObject(value)) return { ok: false, reason: "invalid-schema" };
  if (value.version !== MANIFEST_VERSION) return { ok: false, reason: "incompatible-version" };
  if (!isString(value.generatedAt)) return { ok: false, reason: "invalid-schema" };
  if (!isNullableString(value.revision)) return { ok: false, reason: "invalid-schema" };
  if (!isPlainObject(value.documents)) return { ok: false, reason: "invalid-schema" };
  for (const [key, doc] of Object.entries(value.documents)) {
    if (!validateDocumentRecord(key, doc)) return { ok: false, reason: "invalid-schema" };
  }
  if (value.diagnostics !== undefined && !isDiagnostics(value.diagnostics)) {
    return { ok: false, reason: "invalid-schema" };
  }
  return { ok: true, manifest: value as unknown as Manifest };
}
