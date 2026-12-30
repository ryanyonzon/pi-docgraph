import { basename, posix } from "node:path";

import { INDEX_PATH, loadConfigForIndex } from "./config.js";
import { getGitChangeSet } from "./git.js";
import {
  MAX_CONFIG_BYTES,
  MAX_METADATA_BYTES,
  MAX_PACKAGE_JSON_BYTES,
} from "./limits.js";
import { validateProjectIndex } from "./metadata-validation.js";
import { withRepoLock } from "./lock.js";
import {
  isConfigPath,
  isIndexable,
  isSearchablePath,
  isTestPath,
} from "./file-policy.js";
import {
  SEARCH_ANALYZER_VERSION,
  createSearchIndexAccumulator,
  readSearchIndex,
  searchConfigHash,
  writeSearchIndex,
  type SearchFileMetadata,
  type SearchIndex,
} from "./search-index.js";
import { scanRepoFilesDetailed, type ScannedFile } from "./scan.js";
import {
  safeExists,
  safeHashFile,
  safeReadFileBounded,
  safeStatFile,
  writeGenerated,
  type FsObserver,
} from "./security.js";
import {
  analyzeFile,
  analyzerVersionForPath,
  getLanguageAdapter,
  languageForPath,
} from "./languages/index.js";
import type {
  CachedFileMetadata,
  CachedPackageMetadata,
  CachedWorkspaceConfig,
  Diagnostic,
  DocgraphConfig,
  IndexMetadataCache,
  IndexedFile,
  IndexingStats,
  PackageJsonMetadata,
  ProjectIndex,
  ProjectStack,
  RouteInfo,
  SearchIndexingStats,
  SymbolInfo,
} from "./types.js";
import { INDEX_VERSION, METADATA_CACHE_VERSION } from "./types.js";
import { sameFileMetadata, sha256 } from "./utils.js";

export { sha256 };
export { isSearchablePath, isTestPath } from "./file-policy.js";
export { writeSearchIndex, readSearchIndex } from "./search-index.js";

const NON_LANGUAGE_NAMES = new Set(["JSON", "YAML", "TOML", "Unknown"]);

const FRAMEWORK_MAP: Array<[RegExp, string]> = [
  [/^next$/, "Next.js"],
  [/^react$/, "React"],
  [/^vue$/, "Vue"],
  [/^nuxt$/, "Nuxt"],
  [/^svelte$/, "Svelte"],
  [/^@angular\/core$/, "Angular"],
  [/^express$/, "Express"],
  [/^fastify$/, "Fastify"],
  [/^koa$/, "Koa"],
  [/^@nestjs\/core$/, "NestJS"],
  [/^hono$/, "Hono"],
  [/^@remix-run\/react$/, "Remix"],
  [/^astro$/, "Astro"],
  [/^vite$/, "Vite"],
  [/^tailwindcss$/, "Tailwind CSS"],
  [/^prisma$|^@prisma\/client$/, "Prisma"],
  [/^drizzle-orm$/, "Drizzle"],
  [/^mongoose$|^mongodb$/, "MongoDB"],
  [/^sequelize$/, "Sequelize"],
  [/^typeorm$/, "TypeORM"],
  [/^zod$/, "Zod"],
  [/^vitest$/, "Vitest"],
  [/^jest$/, "Jest"],
  [/^mocha$/, "Mocha"],
  [/^@playwright\/test$/, "Playwright"],
  [/^cypress$/, "Cypress"],
  [/^typescript$/, "TypeScript"],
];

type PackageJson = PackageJsonMetadata;

function parseJson(text: string | null): PackageJson | null {
  if (text === null) return null;
  try {
    return JSON.parse(text) as PackageJson;
  } catch {
    return null;
  }
}

function sanitizePackageJson(parsed: PackageJson): PackageJson {
  const out: PackageJson = {};
  const keys: Array<keyof PackageJson> = [
    "name",
    "version",
    "description",
    "main",
    "module",
    "bin",
    "scripts",
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
    "workspaces",
    "engines",
  ];
  for (const key of keys) {
    if (parsed[key] !== undefined) {
      (out as Record<string, unknown>)[key] = parsed[key];
    }
  }
  return out;
}

function parsePackageJson(text: string | null): PackageJson | null {
  const parsed = parseJson(text);
  return parsed ? sanitizePackageJson(parsed) : null;
}

function detectPackageManager(root: string, observer?: FsObserver): string | null {
  if (safeExists(root, "pnpm-lock.yaml", observer)) return "pnpm";
  if (safeExists(root, "yarn.lock", observer)) return "yarn";
  if (safeExists(root, "bun.lock", observer) || safeExists(root, "bun.lockb", observer)) return "bun";
  if (safeExists(root, "package-lock.json", observer)) return "npm";
  if (safeExists(root, "package.json", observer)) return "npm";
  if (safeExists(root, "pyproject.toml", observer) || safeExists(root, "requirements.txt", observer)) return "pip";
  if (safeExists(root, "Cargo.toml", observer)) return "cargo";
  if (safeExists(root, "go.mod", observer)) return "go";
  return null;
}

function detectRuntime(
  root: string,
  rootPkg: PackageJson | null,
  languages: string[],
  observer?: FsObserver,
): string | null {
  if (rootPkg?.engines?.node) return `node ${rootPkg.engines.node}`;
  if (languages.includes("Python")) return "python";
  if (languages.includes("Go")) return "go";
  if (languages.includes("Rust")) return "rust";
  if (languages.includes("TypeScript") || languages.includes("JavaScript")) return "node";
  if (safeExists(root, "go.mod", observer)) return "go";
  if (safeExists(root, "Cargo.toml", observer)) return "rust";
  if (safeExists(root, "pyproject.toml", observer)) return "python";
  return null;
}

function packageWorkspaceGlobs(rootPkg: PackageJson | null): string[] {
  if (Array.isArray(rootPkg?.workspaces)) {
    return rootPkg.workspaces.filter((w) => typeof w === "string");
  }
  if (Array.isArray(rootPkg?.workspaces?.packages)) {
    return rootPkg.workspaces.packages.filter((w) => typeof w === "string");
  }
  return [];
}

function parseWorkspaceGlobs(raw: string): string[] {
  return raw
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("-"))
    .map((l) => l.replace(/^-\s*/, "").replace(/^['"]|['"]$/g, "").trim())
    .filter(Boolean);
}

function resolveInternalImport(from: string, specifier: string, files: Record<string, IndexedFile>): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = posix.normalize(posix.join(posix.dirname(from), specifier));
  if (base.startsWith("..")) return null;
  const candidates = [base];
  if (/\.(js|mjs|cjs)$/i.test(base)) {
    const stem = base.replace(/\.(js|mjs|cjs)$/i, "");
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  }
  for (const ext of [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]) {
    candidates.push(base + ext, `${base}/index${ext}`);
  }
  for (const candidate of candidates) {
    if (files[candidate]) return candidate;
  }
  return null;
}

function detectEntryPoints(
  root: string,
  allFilePaths: Set<string>,
  packageFiles: Record<string, PackageJson>,
  observer?: FsObserver,
): Array<{ path: string; kind: string }> {
  const out: Array<{ path: string; kind: string }> = [];
  const add = (path: string, kind: string) => {
    const normalized = posix.normalize(path.replace(/^\.\//, ""));
    if (normalized.startsWith("..") || normalized === ".") return;
    if (!allFilePaths.has(normalized) && !safeExists(root, normalized, observer)) return;
    if (!out.some((e) => e.path === normalized)) out.push({ path: normalized, kind });
  };

  for (const [pkgPath, pkg] of Object.entries(packageFiles)) {
    const dir = posix.dirname(pkgPath) === "." ? "" : posix.dirname(pkgPath);
    const join = (p: string) => (dir ? posix.join(dir, p) : p);
    if (typeof pkg.main === "string") add(join(pkg.main), "package-main");
    if (typeof pkg.module === "string") add(join(pkg.module), "package-module");
    if (typeof pkg.bin === "string") add(join(pkg.bin), "bin");
    else if (pkg.bin && typeof pkg.bin === "object") {
      for (const binPath of Object.values(pkg.bin)) add(join(binPath), "bin");
    }
  }

  const conventions: Array<[string, string]> = [
    ["src/index.ts", "entry"],
    ["src/index.tsx", "entry"],
    ["src/index.js", "entry"],
    ["src/main.ts", "entry"],
    ["src/main.tsx", "entry"],
    ["src/server.ts", "entry"],
    ["src/app.ts", "entry"],
    ["src/cli.ts", "cli"],
    ["index.ts", "entry"],
    ["index.js", "entry"],
    ["main.ts", "entry"],
    ["main.js", "entry"],
    ["server.ts", "entry"],
    ["server.js", "entry"],
    ["app.ts", "entry"],
    ["app.js", "entry"],
    ["main.py", "entry"],
    ["app.py", "entry"],
    ["cmd/main.go", "entry"],
    ["src/app/page.tsx", "route"],
    ["src/app/page.ts", "route"],
    ["app/page.tsx", "route"],
    ["app/page.ts", "route"],
    ["src/pages/index.tsx", "route"],
    ["pages/index.tsx", "route"],
  ];
  for (const [p, kind] of conventions) add(p, kind);
  return out;
}

function computeDirectories(files: Record<string, IndexedFile>): Array<{ path: string; files: number }> {
  const counts = new Map<string, number>();
  for (const path of Object.keys(files)) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      counts.set(dir, (counts.get(dir) ?? 0) + 1);
    }
  }
  let dirs = [...counts.entries()].map(([path, files]) => ({ path, files }));
  dirs.sort((a, b) => a.path.localeCompare(b.path));
  if (dirs.length > 500) {
    dirs = dirs.sort((a, b) => b.files - a.files || a.path.localeCompare(b.path)).slice(0, 500);
    dirs.sort((a, b) => a.path.localeCompare(b.path));
  }
  return dirs;
}

function findTestTarget(testPath: string, sourceFiles: Record<string, IndexedFile>): string | null {
  const stripped = testPath.replace(/\.(test|spec)\.([cm]?[jt]sx?)$/i, ".$2");
  const candidates: string[] = [];
  if (stripped !== testPath) {
    candidates.push(stripped);
    for (const ext of [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]) {
      candidates.push(stripped.replace(/\.[cm]?[jt]sx?$/i, ext));
    }
  }
  for (const candidate of candidates) {
    if (sourceFiles[candidate] && !sourceFiles[candidate]!.test) return candidate;
  }

  const testStem = basename(testPath)
    .replace(/\.(test|spec)\.([cm]?[jt]sx?)$/i, "")
    .replace(/\.[cm]?[jt]sx?$/i, "");
  const matches = Object.keys(sourceFiles).filter((p) => {
    if (sourceFiles[p]!.test) return false;
    const stem = basename(p).replace(/\.[cm]?[jt]sx?$/i, "");
    return stem === testStem;
  });
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    const normalizedTest = testPath.replace(/^(?:src\/)?(?:test|tests|__tests__)\//, "");
    const testStemPath = normalizedTest.replace(/\.[cm]?[jt]sx?$/i, "");
    return (
      matches.find((p) => p.replace(/\.[cm]?[jt]sx?$/i, "").endsWith(testStemPath)) ??
      matches[0]!
    );
  }
  return null;
}

export interface BuildIndexOptions {
  previous?: ProjectIndex | null;
  force?: boolean;
  write?: boolean;
}

export interface BuildIndexResult {
  index: ProjectIndex;
  changed: boolean;
}

export interface BuildIndexWithSearchResult {
  index: ProjectIndex;
  searchIndex: SearchIndex;
  searchChanged: boolean;
}

function metadataFromScan(file: ScannedFile): Pick<IndexedFile, "mtimeNs" | "ctimeNs" | "ino" | "dev"> {
  return {
    mtimeNs: file.mtimeNs,
    ctimeNs: file.ctimeNs,
    ino: file.ino,
    dev: file.dev,
  };
}

function cacheMetadataFromScan(file: ScannedFile) {
  if (!file.mtimeNs || !file.ctimeNs || !file.ino || !file.dev) return null;
  return {
    size: file.size,
    mtimeNs: file.mtimeNs,
    ctimeNs: file.ctimeNs,
    ino: file.ino,
    dev: file.dev,
  };
}

function metadataMatches(entry: IndexedFile, file: ScannedFile): boolean {
  return (
    entry.mtimeNs !== undefined &&
    entry.mtimeNs === file.mtimeNs &&
    entry.ctimeNs === file.ctimeNs &&
    entry.ino === file.ino &&
    entry.dev === file.dev &&
    entry.size === file.size
  );
}

function indexConfigHash(config: DocgraphConfig): string {
  return sha256(
    JSON.stringify({
      exclude: config.exclude,
      maxAnalysisBytes: config.indexing.maxAnalysisBytes,
    }),
  );
}

function emptyAnalysisFor(relPath: string) {
  return {
    language: languageForPath(relPath),
    symbols: [] as SymbolInfo[],
    imports: [] as string[],
    exports: [] as string[],
    routes: [] as RouteInfo[],
    envVars: [] as string[],
    models: [] as string[],
  };
}

export interface ReadIndexOptions {
  observer?: FsObserver;
  onRead?: (bytes: number) => void;
}

export type IndexReadFailure =
  | "missing"
  | "corrupt-json"
  | "too-large"
  | "unreadable"
  | "invalid-schema"
  | "incompatible-version";

export interface IndexReadResult {
  index: ProjectIndex | null;
  failure: IndexReadFailure | null;
  bytesRead: number;
  contentHash?: string;
  metadata?: CachedFileMetadata;
}

export function readIndexDetailed(
  root: string,
  options: ReadIndexOptions = {},
): IndexReadResult {
  try {
    const read = safeReadFileBounded(
      root,
      INDEX_PATH,
      MAX_METADATA_BYTES,
      options.observer,
    );
    if (!read.ok) {
      return {
        index: null,
        failure:
          read.reason === "too-large"
            ? "too-large"
            : read.reason === "missing"
              ? "missing"
              : "unreadable",
        bytesRead: 0,
      };
    }
    options.onRead?.(read.bytes);
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.content) as unknown;
    } catch {
      return {
        index: null,
        failure: "corrupt-json",
        bytesRead: read.bytes,
        metadata: read.metadata,
      };
    }
    const validated = validateProjectIndex(parsed);
    if (!validated.ok) {
      return {
        index: null,
        failure: validated.reason,
        bytesRead: read.bytes,
        metadata: read.metadata,
      };
    }
    return {
      index: validated.index,
      failure: null,
      bytesRead: read.bytes,
      contentHash: sha256(read.content),
      metadata: read.metadata,
    };
  } catch {
    return { index: null, failure: "unreadable", bytesRead: 0 };
  }
}

export function readIndex(
  root: string,
  options: ReadIndexOptions = {},
): ProjectIndex | null {
  return readIndexDetailed(root, options).index;
}

export function writeIndex(root: string, index: ProjectIndex): boolean {
  return writeGenerated(root, INDEX_PATH, JSON.stringify(index));
}

function emptySearchIndexingStats(): SearchIndexingStats {
  return {
    searchableFiles: 0,
    filesIndexed: 0,
    filesReused: 0,
    filesRemoved: 0,
    filesSkipped: 0,
    bytesProcessed: 0,
    sourceReads: 0,
    cacheHits: 0,
    cacheMisses: 0,
    indexReads: 0,
    indexBytesRead: 0,
    totalFiles: 0,
    totalTerms: 0,
    durationMs: 0,
  };
}

function emptyIndexingStats(): IndexingStats {
  return {
    discoveredFiles: 0,
    files: 0,
    sourceFiles: 0,
    testFiles: 0,
    symbols: 0,
    parsedFiles: 0,
    astParses: 0,
    reusedFiles: 0,
    filesRead: 0,
    bytesRead: 0,
    fingerprintReads: 0,
    filesHashed: 0,
    metadataCacheHits: 0,
    metadataCacheMisses: 0,
    packageMetadataReads: 0,
    packageMetadataCacheHits: 0,
    packageMetadataCacheMisses: 0,
    workspaceConfigReads: 0,
    workspaceConfigCacheHits: 0,
    workspaceConfigCacheMisses: 0,
    configReads: 0,
    configCacheHits: 0,
    configCacheMisses: 0,
    indexCacheReads: 0,
    indexCacheBytesRead: 0,
    ancillaryContentReads: 0,
    ancillaryBytesRead: 0,
    filesystemStatOperations: 0,
    directoryEntriesRead: 0,
    skippedAnalysisFiles: 0,
    durationMs: 0,
    search: emptySearchIndexingStats(),
  };
}

export function buildIndexWithSearch(
  root: string,
  opts: BuildIndexOptions = {},
): BuildIndexWithSearchResult {
  const started = Date.now();
  const stats = emptyIndexingStats();
  const observer: FsObserver = {
    statOperation() {
      stats.filesystemStatOperations++;
    },
    directoryEntriesRead(count) {
      stats.directoryEntriesRead += count;
    },
  };
  const readIndexOptions: ReadIndexOptions = {
    observer,
    onRead(bytes) {
      stats.indexCacheReads++;
      stats.indexCacheBytesRead += bytes;
    },
  };
  const previousCandidate = opts.force
    ? null
    : opts.previous !== undefined
      ? opts.previous
      : readIndex(root, readIndexOptions);
  const previousCacheCandidate =
    previousCandidate &&
    previousCandidate.version === INDEX_VERSION &&
    previousCandidate.metadataCache?.version === METADATA_CACHE_VERSION
      ? previousCandidate.metadataCache
      : null;
  const configLoad = loadConfigForIndex(
    root,
    previousCacheCandidate?.configFile ?? null,
    observer,
  );
  const config = configLoad.config;
  const configHash = indexConfigHash(config);
  if (configLoad.read) stats.configReads++;
  if (configLoad.cacheHit) stats.configCacheHits++;
  if (configLoad.cacheMiss) stats.configCacheMisses++;
  stats.ancillaryBytesRead += configLoad.bytesRead;

  const previous =
    !opts.force &&
    previousCandidate &&
    previousCandidate.version === INDEX_VERSION &&
    previousCandidate.configHash === configHash
      ? previousCandidate
      : null;
  const metadataCache =
    previous?.metadataCache?.version === METADATA_CACHE_VERSION
      ? previous.metadataCache
      : null;
  const scanResult = scanRepoFilesDetailed(root, {
    exclude: config.exclude,
    observer,
    ignoreCache: metadataCache?.ignoreFile ?? null,
    ignoreCaches: metadataCache?.ignoreFiles ?? null,
  });
  const scanned = scanResult.files;
  const diagnostics: Diagnostic[] = [...scanResult.diagnostics];
  const searchMetaFor = (
    relPath: string,
    scannedFile: ScannedFile,
  ): SearchFileMetadata => {
    const stat = safeStatFile(root, relPath, observer);
    return stat.ok ? stat.metadata : scannedFile;
  };
  stats.configReads += scanResult.ignoreFileStats.reads;
  stats.configCacheHits += scanResult.ignoreFileStats.cacheHits;
  stats.configCacheMisses += scanResult.ignoreFileStats.cacheMisses;
  stats.ancillaryBytesRead += scanResult.ignoreFileStats.bytesRead;

  const allPaths = new Set(scanned.map((f) => f.path));
  const scannedByPath = new Map(scanned.map((f) => [f.path, f]));
  const gitState = getGitChangeSet(
    root,
    previous ? (previous.gitRevision ?? null) : undefined,
  );
  const gitTrusted = previous !== null && gitState.available && gitState.reliable;
  const metadataCacheTrusted =
    previous !== null && (!gitState.available || gitState.reliable);
  const gitWorkingTreePaths = new Set(gitState.available ? gitState.workingTreePaths : []);
  const gitRevisionPaths = new Set(gitTrusted ? gitState.revisionPaths : []);

  const searchStarted = Date.now();
  let searchIndexReads = 0;
  let searchIndexBytesRead = 0;
  let searchSourceReads = 0;
  const previousSearch = opts.force
    ? null
    : readSearchIndex(root, {
        config,
        projectIndex: previous,
        checkSearchOnlyFreshness: false,
        checkSkippedFreshness: false,
        observer,
        onRead(bytes) {
          searchIndexReads++;
          searchIndexBytesRead += bytes;
        },
      });
  const searchAccumulator = createSearchIndexAccumulator(
    previousSearch,
    searchConfigHash(config),
  );
  const searchMetadataTrusted =
    previousSearch !== null && (!gitState.available || gitState.reliable);
  const searchGitTrusted =
    previousSearch !== null && gitState.available && gitState.reliable;
  const searchChangedByGit = (relPath: string, gitDirty: boolean | undefined) => {
    if (!searchGitTrusted) return false;
    if (gitRevisionPaths.has(relPath)) return true;
    const oldSearch = previousSearch?.files[relPath];
    return oldSearch !== undefined && oldSearch.gitDirty !== gitDirty;
  };

  const oldFiles = previous?.files ?? {};
  const files: Record<string, IndexedFile> = {};
  const packageJsonContent = new Map<string, string>();
  const maxAnalysisBytes = config.indexing.maxAnalysisBytes;

  const processSearchContent = (
    relPath: string,
    content: string,
    hash: string,
    scannedFile: ScannedFile,
    gitDirty: boolean | undefined,
  ) => {
    searchAccumulator.recordBytes(Buffer.byteLength(content, "utf-8"));
    if (
      !searchAccumulator.reuseByHash(
        relPath,
        hash,
        scannedFile,
        SEARCH_ANALYZER_VERSION,
        gitDirty,
      )
    ) {
      searchAccumulator.indexContent(
        relPath,
        content,
        hash,
        scannedFile,
        SEARCH_ANALYZER_VERSION,
        gitDirty,
      );
    }
  };

  for (const scannedFile of scanned) {
    const relPath = scannedFile.path;
    if (!isIndexable(relPath)) continue;
    const oldSame = oldFiles[relPath];
    const analyzerVersion = analyzerVersionForPath(relPath);
    const metadata = metadataFromScan(scannedFile);
    const gitDirty = gitState.available ? gitWorkingTreePaths.has(relPath) : undefined;
    // Committed changes (previous revision -> HEAD) and working-tree state
    // transitions are evaluated independently. A file that was already indexed
    // while dirty remains eligible for the metadata-cache fast path if it is
    // still dirty and unchanged on disk.
    const changedByCommittedGit = gitTrusted && gitRevisionPaths.has(relPath);
    const dirtyStateChanged =
      gitTrusted && oldSame !== undefined && oldSame.gitDirty !== gitDirty;
    const changedByGit = changedByCommittedGit || dirtyStateChanged;

    // Resolve search postings from metadata cache first when safe, so
    // unchanged files need no content read for either index.
    const searchable = isSearchablePath(relPath);
    let searchResolved = false;
    if (searchable) {
      const searchGitChanged = searchChangedByGit(relPath, gitDirty);
      if (
        searchAccumulator.canReuseMetadata(
          relPath,
          scannedFile,
          SEARCH_ANALYZER_VERSION,
          gitDirty,
          searchGitChanged,
          searchMetadataTrusted,
        )
      ) {
        searchAccumulator.reuseMetadata(relPath, scannedFile, gitDirty);
        searchResolved = true;
      }
    }

    // Trusted Git change detection forces verification for committed changes
    // and dirty-state transitions; otherwise a validated filesystem metadata
    // cache is the fast path. Changed or uncertain files always verify their
    // content hash below.
    if (
      metadataCacheTrusted &&
      oldSame &&
      metadataMatches(oldSame, scannedFile) &&
      oldSame.analyzerVersion === analyzerVersion &&
      !changedByGit
    ) {
      let searchRepair: { content: string; hash: string } | null = null;
      let canReuseCachedFile = true;
      // Search index may be stale/missing while the structural cache is valid.
      if (searchable && !searchResolved) {
        if (scannedFile.size > maxAnalysisBytes) {
          searchAccumulator.skipFile(relPath, "size", scannedFile);
        } else {
          const read = safeReadFileBounded(root, relPath, maxAnalysisBytes, observer);
          searchSourceReads++;
          if (!read.ok || read.content.includes("\0")) {
            // The file changed or disappeared after the scan; fall through to
            // full verification so diagnostics and structural/search entries
            // are rebuilt from one consistent content snapshot.
            canReuseCachedFile = false;
          } else {
            const readHash = sha256(read.content);
            if (
              !sameFileMetadata(read.metadata, scannedFile) ||
              read.bytes !== scannedFile.size ||
              readHash !== oldSame.hash
            ) {
              canReuseCachedFile = false;
            } else {
              searchRepair = { content: read.content, hash: readHash };
            }
          }
        }
      }

      if (canReuseCachedFile) {
        files[relPath] = {
          ...oldSame,
          path: relPath,
          test: isTestPath(relPath),
          gitDirty,
          ...metadata,
        };
        stats.reusedFiles++;
        stats.metadataCacheHits++;
        if (searchRepair) {
          processSearchContent(
            relPath,
            searchRepair.content,
            searchRepair.hash,
            scannedFile,
            gitDirty,
          );
        }
        continue;
      }
    }
    stats.metadataCacheMisses++;

    let tooLarge = scannedFile.size > maxAnalysisBytes;
    let growthRace = false;
    let hash: string;
    let byteSize: number;
    let content: string | null = null;
    if (tooLarge) {
      const hashed = safeHashFile(root, relPath, observer);
      if (!hashed.ok) {
        diagnostics.push({
          kind: "unreadable-file",
          path: relPath,
          code: hashed.reason,
          message: `Cannot fingerprint file ${relPath} (${hashed.reason}).`,
        });
        if (searchable && !searchResolved) {
          searchAccumulator.skipFile(relPath, "unreadable", scannedFile);
        }
        continue;
      }
      stats.filesRead++;
      stats.fingerprintReads++;
      stats.filesHashed++;
      stats.bytesRead += hashed.size;
      hash = hashed.hash;
      byteSize = hashed.size;
    } else {
      const read = safeReadFileBounded(root, relPath, maxAnalysisBytes, observer);
      if (!read.ok) {
        if (read.reason === "too-large") {
          tooLarge = true;
          growthRace = true;
          const hashed = safeHashFile(root, relPath, observer);
          if (!hashed.ok) {
            diagnostics.push({
              kind: "unreadable-file",
              path: relPath,
              code: hashed.reason,
              message: `Cannot fingerprint file ${relPath} (${hashed.reason}).`,
            });
            if (searchable && !searchResolved) {
              searchAccumulator.skipFile(relPath, "unreadable", scannedFile);
            }
            continue;
          }
          stats.filesRead++;
          stats.fingerprintReads++;
          stats.filesHashed++;
          stats.bytesRead += hashed.size;
          hash = hashed.hash;
          byteSize = hashed.size;
        } else {
          diagnostics.push({
            kind: "unreadable-file",
            path: relPath,
            code: read.reason,
            message: `Cannot read indexed file ${relPath} (${read.reason}).`,
          });
          if (searchable && !searchResolved) {
            searchAccumulator.skipFile(relPath, "unreadable", scannedFile);
          }
          continue;
        }
      } else {
        content = read.content;
        stats.filesRead++;
        stats.bytesRead += read.bytes;
        if (content.includes("\0")) {
          if (searchable && !searchResolved) {
            searchAccumulator.skipFile(relPath, "binary", scannedFile);
          }
          continue;
        }
        if (posix.basename(relPath) === "package.json") {
          packageJsonContent.set(relPath, content);
        }
        hash = sha256(content);
        stats.filesHashed++;
        byteSize = read.bytes;
      }
    }

    if (searchable && !searchResolved) {
      if (tooLarge) {
        searchAccumulator.skipFile(
          relPath,
          "size",
          growthRace ? searchMetaFor(relPath, scannedFile) : scannedFile,
        );
      } else {
        processSearchContent(relPath, content!, hash, scannedFile, gitDirty);
      }
    }

    // Content-hash analysis reuse is safe only for the same path: analysis
    // output may depend on path, extension, and directory structure. Renamed,
    // moved, or newly added paths are always re-analyzed at the destination.
    if (oldSame && oldSame.hash === hash && oldSame.analyzerVersion === analyzerVersion) {
      files[relPath] = {
        ...oldSame,
        path: relPath,
        size: byteSize,
        test: isTestPath(relPath),
        gitDirty,
        ...metadata,
      };
      stats.reusedFiles++;
      continue;
    }

    const hasAdapter = getLanguageAdapter(relPath) !== null;
    const analysis = tooLarge
      ? emptyAnalysisFor(relPath)
      : analyzeFile(relPath, content!);
    if (tooLarge) {
      stats.skippedAnalysisFiles++;
    } else {
      stats.parsedFiles++;
      if (hasAdapter) stats.astParses++;
    }
    files[relPath] = {
      path: relPath,
      language: analysis.language,
      hash,
      size: byteSize,
      ...metadata,
      analyzerVersion,
      gitDirty,
      symbols: analysis.symbols,
      imports: analysis.imports,
      exports: analysis.exports,
      routes: analysis.routes,
      envVars: analysis.envVars,
      models: analysis.models,
      test: isTestPath(relPath),
    };
  }

  // Search-only implementation text artifacts (SQL/JSON/YAML/TOML/etc.) use
  // the same discovery, security, metadata, and Git rules as the code index.
  for (const scannedFile of scanned) {
    const relPath = scannedFile.path;
    if (isIndexable(relPath)) continue;
    if (!isSearchablePath(relPath)) continue;
    if (searchAccumulator.hasProcessed(relPath)) continue;
    const gitDirty = gitState.available ? gitWorkingTreePaths.has(relPath) : undefined;
    const searchGitChanged = searchChangedByGit(relPath, gitDirty);
    if (
      searchAccumulator.canReuseMetadata(
        relPath,
        scannedFile,
        SEARCH_ANALYZER_VERSION,
        gitDirty,
        searchGitChanged,
        searchMetadataTrusted,
      )
    ) {
      searchAccumulator.reuseMetadata(relPath, scannedFile, gitDirty);
      continue;
    }
    if (scannedFile.size > maxAnalysisBytes) {
      searchAccumulator.skipFile(relPath, "size", scannedFile);
      continue;
    }
    const read = safeReadFileBounded(root, relPath, maxAnalysisBytes, observer);
    searchSourceReads++;
    if (!read.ok) {
      if (read.reason === "too-large") {
        searchAccumulator.skipFile(relPath, "size", searchMetaFor(relPath, scannedFile));
      } else {
        diagnostics.push({
          kind: "unreadable-file",
          path: relPath,
          code: read.reason,
          message: `Cannot read searchable file ${relPath} (${read.reason}).`,
        });
        searchAccumulator.skipFile(relPath, "unreadable", scannedFile);
      }
      continue;
    }
    if (read.content.includes("\0")) {
      searchAccumulator.skipFile(relPath, "binary", scannedFile);
      continue;
    }
    processSearchContent(
      relPath,
      read.content,
      sha256(read.content),
      scannedFile,
      gitDirty,
    );
  }

  // Validate cached entries still match safe readable files (defensive).
  for (const p of Object.keys(files)) {
    if (!allPaths.has(p)) delete files[p];
  }

  // Package metadata discovery with hash-validated parsed metadata cache.
  const packageFiles: Record<string, PackageJson> = {};
  const packageCacheOut: Record<string, CachedPackageMetadata> = {};
  let rootPkg: PackageJson | null = null;
  let rootPackageProcessed = false;
  for (const p of [...allPaths].sort()) {
    if (posix.basename(p) !== "package.json") continue;
    if (p === "package.json") rootPackageProcessed = true;
    const currentHash = files[p]?.hash;
    const cachedPkg =
      currentHash && metadataCache?.packages[p]?.hash === currentHash
        ? metadataCache.packages[p]
        : undefined;
    if (cachedPkg) {
      stats.packageMetadataCacheHits++;
      if (cachedPkg.metadata) packageFiles[p] = cachedPkg.metadata;
      if (p === "package.json") rootPkg = cachedPkg.metadata;
      packageCacheOut[p] = cachedPkg;
      continue;
    }
    stats.packageMetadataCacheMisses++;
    let raw: string | null | undefined = packageJsonContent.get(p);
    if (raw === undefined) {
      const read = safeReadFileBounded(root, p, MAX_PACKAGE_JSON_BYTES, observer);
      raw = read.ok ? read.content : null;
      if (read.ok) {
        stats.packageMetadataReads++;
        stats.ancillaryBytesRead += read.bytes;
      } else if (read.reason !== "missing") {
        diagnostics.push({
          kind: read.reason === "too-large" ? "oversized-package-json" : "unreadable-package-json",
          path: p,
          code: read.reason,
          message: `Cannot read package metadata ${p} (${read.reason}).`,
        });
      }
    }
    const metadata = parsePackageJson(raw ?? null);
    const hash = currentHash ?? (raw !== null ? sha256(raw) : undefined);
    if (hash) packageCacheOut[p] = { hash, metadata };
    if (metadata) packageFiles[p] = metadata;
    if (p === "package.json") rootPkg = metadata;
  }
  if (!rootPackageProcessed) {
    const read = safeReadFileBounded(root, "package.json", MAX_PACKAGE_JSON_BYTES, observer);
    if (read.ok) {
      stats.packageMetadataReads++;
      stats.ancillaryBytesRead += read.bytes;
      rootPkg = parsePackageJson(read.content);
    } else {
      rootPkg = null;
    }
  }

  // Workspace configuration discovery with metadata-validated parsed cache.
  let workspaceGlobsResolved = packageWorkspaceGlobs(rootPkg);
  let workspaceConfigCache: CachedWorkspaceConfig | null = null;
  if (workspaceGlobsResolved.length === 0) {
    const wsPath = "pnpm-workspace.yaml";
    const scannedWs = scannedByPath.get(wsPath);
    const wsExists = scannedWs !== undefined || safeExists(root, wsPath, observer);
    const cached =
      metadataCache?.workspaceConfig?.path === wsPath
        ? metadataCache.workspaceConfig
        : null;
    if (!wsExists && cached) {
      stats.workspaceConfigCacheMisses++;
    }
    if (wsExists) {
      let wsMetadata = scannedWs ? cacheMetadataFromScan(scannedWs) : null;
      if (!wsMetadata) {
        const stat = safeStatFile(root, wsPath, observer);
        if (stat.ok) wsMetadata = stat.metadata;
      }
      const wsGitDirty = gitState.available ? gitWorkingTreePaths.has(wsPath) : undefined;
      const wsChangedByCommittedGit = gitTrusted && gitRevisionPaths.has(wsPath);
      const wsDirtyStateChanged =
        gitTrusted && cached !== null && cached.gitDirty !== wsGitDirty;
      const wsChangedByGit = wsChangedByCommittedGit || wsDirtyStateChanged;
      if (
        cached &&
        wsMetadata &&
        sameFileMetadata(cached.metadata, wsMetadata) &&
        !wsChangedByGit
      ) {
        stats.workspaceConfigCacheHits++;
        workspaceGlobsResolved = cached.globs;
        workspaceConfigCache = { ...cached, gitDirty: wsGitDirty };
      } else {
        stats.workspaceConfigCacheMisses++;
        const read = safeReadFileBounded(root, wsPath, MAX_CONFIG_BYTES, observer);
        if (read.ok) {
          const raw = read.content;
          stats.workspaceConfigReads++;
          stats.ancillaryBytesRead += read.bytes;
          workspaceGlobsResolved = parseWorkspaceGlobs(raw);
          if (wsMetadata) {
            workspaceConfigCache = {
              path: wsPath,
              hash: sha256(raw),
              metadata: wsMetadata,
              globs: workspaceGlobsResolved,
              gitDirty: wsGitDirty,
            };
          }
        } else {
          workspaceGlobsResolved = [];
          if (read.reason !== "missing") {
            diagnostics.push({
              kind: "unreadable-workspace-config",
              path: wsPath,
              code: read.reason,
              message: `Cannot read workspace config ${wsPath} (${read.reason}).`,
            });
          }
        }
      }
    }
  }

  const newMetadataCache: IndexMetadataCache = {
    version: METADATA_CACHE_VERSION,
    packages: packageCacheOut,
    workspaceConfig: workspaceConfigCache,
    ignoreFile: scanResult.ignoreFileCache,
    ignoreFiles: scanResult.ignoreFilesCache,
    configFile: configLoad.cache,
  };

  const packages: Array<{ path: string; name: string }> = [];
  for (const p of Object.keys(packageFiles)) {
    if (p === "package.json") continue;
    const dir = posix.dirname(p);
    packages.push({ path: dir, name: packageFiles[p]!.name ?? dir });
  }
  packages.sort((a, b) => a.path.localeCompare(b.path));

  // Stack
  const languageCounts = new Map<string, number>();
  for (const entry of Object.values(files)) {
    if (NON_LANGUAGE_NAMES.has(entry.language)) continue;
    if (isConfigPath(entry.path)) continue;
    languageCounts.set(entry.language, (languageCounts.get(entry.language) ?? 0) + 1);
  }
  const languages = [...languageCounts.entries()]
    .map(([name, count]) => ({ name, files: count }))
    .sort((a, b) => b.files - a.files || a.name.localeCompare(b.name));

  const deps = new Set<string>();
  const devDeps = new Set<string>();
  const allDependencyNames = new Set<string>();
  for (const pkg of Object.values(packageFiles)) {
    for (const name of Object.keys(pkg.dependencies ?? {})) deps.add(name);
    for (const name of Object.keys(pkg.devDependencies ?? {})) devDeps.add(name);
    for (const name of Object.keys(pkg.dependencies ?? {})) allDependencyNames.add(name);
    for (const name of Object.keys(pkg.devDependencies ?? {})) allDependencyNames.add(name);
    for (const name of Object.keys(pkg.peerDependencies ?? {})) allDependencyNames.add(name);
    for (const name of Object.keys(pkg.optionalDependencies ?? {})) allDependencyNames.add(name);
  }
  const frameworks = new Set<string>();
  for (const dep of allDependencyNames) {
    for (const [re, label] of FRAMEWORK_MAP) {
      if (re.test(dep)) frameworks.add(label);
    }
  }

  const allPackagesLast = packageFiles;
  const configFiles = Object.keys(files).filter((p) => isConfigPath(p)).sort();
  const stack: ProjectStack = {
    languages,
    frameworks: [...frameworks].sort(),
    runtime: detectRuntime(root, rootPkg ?? null, languages.map((l) => l.name), observer),
    packageManager: detectPackageManager(root, observer),
    dependencies: [...deps].sort(),
    devDependencies: [...devDeps].sort(),
    commands: { ...(rootPkg?.scripts ?? {}) },
    configFiles,
  };

  // Internal dependencies & test targets
  const internal: Array<{ from: string; to: string }> = [];
  const depSeen = new Set<string>();
  for (const entry of Object.values(files)) {
    for (const spec of entry.imports) {
      const target = resolveInternalImport(entry.path, spec, files);
      if (!target) continue;
      const key = `${entry.path}->${target}`;
      if (depSeen.has(key)) continue;
      depSeen.add(key);
      internal.push({ from: entry.path, to: target });
    }
  }
  internal.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

  const tests = Object.values(files)
    .filter((f) => f.test)
    .map((f) => ({ file: f.path, target: findTestTarget(f.path, files) }))
    .sort((a, b) => a.file.localeCompare(b.file));

  const routes: Array<RouteInfo & { file: string }> = [];
  const envVarFiles = new Map<string, Set<string>>();
  const models: Array<{ name: string; file: string }> = [];
  for (const entry of Object.values(files)) {
    for (const route of entry.routes) {
      routes.push({ ...route, file: entry.path });
    }
    for (const env of entry.envVars) {
      if (!envVarFiles.has(env)) envVarFiles.set(env, new Set());
      envVarFiles.get(env)!.add(entry.path);
    }
    for (const model of entry.models) {
      models.push({ name: model, file: entry.path });
    }
  }
  const envVars: Record<string, string[]> = {};
  for (const name of [...envVarFiles.keys()].sort()) {
    envVars[name] = [...envVarFiles.get(name)!].sort();
  }
  routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  models.sort((a, b) => a.name.localeCompare(b.name) || a.file.localeCompare(b.file));

  const entryPoints = detectEntryPoints(root, allPaths, allPackagesLast, observer);
  const importantSet = new Set<string>();
  for (const e of entryPoints) importantSet.add(e.path);
  for (const p of ["README.md", "AGENTS.md", "docs/OVERVIEW.md", "package.json"]) {
    if (allPaths.has(p) || safeExists(root, p, observer)) importantSet.add(p);
  }
  for (const c of configFiles) importantSet.add(c);
  const importantFiles = [...importantSet].slice(0, 50);

  const symbolCount = Object.values(files).reduce((n, f) => n + f.symbols.length, 0);
  const testFiles = Object.values(files).filter((f) => f.test).length;
  const sourceFiles = Object.values(files).filter(
    (f) => !f.test && !NON_LANGUAGE_NAMES.has(f.language) && !isConfigPath(f.path),
  ).length;

  const searchOutcome = searchAccumulator.finalize();
  stats.search = {
    ...searchOutcome.stats,
    indexReads: searchIndexReads,
    indexBytesRead: searchIndexBytesRead,
    sourceReads: searchSourceReads,
    durationMs: Date.now() - searchStarted,
  };

  stats.discoveredFiles = scanned.length;
  stats.files = Object.keys(files).length;
  stats.sourceFiles = sourceFiles;
  stats.testFiles = testFiles;
  stats.symbols = symbolCount;
  stats.ancillaryContentReads =
    stats.packageMetadataReads + stats.workspaceConfigReads + stats.configReads;
  stats.durationMs = Date.now() - started;

  const index: ProjectIndex = {
    version: INDEX_VERSION,
    diagnostics,
    generatedAt: new Date().toISOString(),
    gitRevision: gitState.revision,
    configHash,
    metadataCache: newMetadataCache,
    project: {
      name: rootPkg?.name ?? null,
      version: rootPkg?.version ?? null,
      description: rootPkg?.description ?? null,
      workspaces: workspaceGlobsResolved,
      packages,
    },
    stack,
    directories: computeDirectories(files),
    entryPoints,
    importantFiles,
    files,
    dependencies: { internal },
    routes,
    envVars,
    models,
    tests,
    stats,
  };

  return {
    index,
    searchIndex: searchOutcome.index,
    searchChanged: searchOutcome.changed,
  };
}

export function buildIndex(root: string, opts: BuildIndexOptions = {}): ProjectIndex {
  const write = opts.write !== false;
  const run = () => {
    const built = buildIndexWithSearch(root, opts);
    if (write) {
      if (built.searchChanged && !writeSearchIndex(root, built.searchIndex)) {
        throw new Error(
          "Failed to persist Docgraph search index (.docgraph/search-index.json). Check repository write permissions.",
        );
      }
      if (!writeIndex(root, built.index)) {
        throw new Error(
          "Failed to persist Docgraph index (.docgraph/index.json). Check repository write permissions.",
        );
      }
    }
    return built.index;
  };
  return write ? withRepoLock(root, run) : run();
}

