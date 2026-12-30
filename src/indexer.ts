import { createHash } from "node:crypto";
import { basename, posix } from "node:path";

import { INDEX_PATH, loadConfig } from "./config.js";
import { getGitChangeSet } from "./git.js";
import { scanRepoFiles, type ScannedFile } from "./scan.js";
import { safeExists, safeHashFile, safeReadFile, writeGenerated } from "./security.js";
import { analyzeFile, analyzerVersionForPath, languageForPath } from "./languages/index.js";
import type {
  IndexedFile,
  ProjectIndex,
  ProjectStack,
  RouteInfo,
  SymbolInfo,
} from "./types.js";
import { INDEX_VERSION } from "./types.js";

const CODE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".go", ".rs", ".rb", ".java", ".cs", ".php",
  ".swift", ".kt", ".vue", ".svelte", ".css", ".html", ".prisma", ".sh",
]);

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

const CONFIG_FILE_RE =
  /(^|\/)(package\.json|tsconfig[^/]*\.json|jsconfig\.json|[^/]*\.config\.(ts|js|mjs|cjs|json)|\.eslintrc[^/]*|pyproject\.toml|Cargo\.toml|go\.mod|Dockerfile|docker-compose[^/]*|Makefile|prisma\/schema\.prisma)$/i;

export function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function isConfigPath(relPath: string): boolean {
  return CONFIG_FILE_RE.test(relPath);
}

function isIndexable(relPath: string): boolean {
  if (/\.(md|mdx)$/i.test(relPath)) return false;
  const lower = relPath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot) : "";
  if (CODE_EXTENSIONS.has(ext)) return true;
  if (isConfigPath(relPath)) return true;
  return false;
}

export function isTestPath(relPath: string): boolean {
  return (
    /(^|\/)(__tests__|tests?)\//.test(relPath) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/i.test(relPath)
  );
}

interface PackageJson {
  name?: string;
  version?: string;
  description?: string;
  main?: string;
  module?: string;
  bin?: string | Record<string, string>;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
  engines?: { node?: string };
}

function parseJson(text: string | null): PackageJson | null {
  if (text === null) return null;
  try {
    return JSON.parse(text) as PackageJson;
  } catch {
    return null;
  }
}

function readPackageJsonAt(root: string, relPath: string): PackageJson | null {
  return parseJson(safeReadFile(root, relPath));
}

function detectPackageManager(root: string): string | null {
  if (safeExists(root, "pnpm-lock.yaml")) return "pnpm";
  if (safeExists(root, "yarn.lock")) return "yarn";
  if (safeExists(root, "bun.lock") || safeExists(root, "bun.lockb")) return "bun";
  if (safeExists(root, "package-lock.json")) return "npm";
  if (safeExists(root, "package.json")) return "npm";
  if (safeExists(root, "pyproject.toml") || safeExists(root, "requirements.txt")) return "pip";
  if (safeExists(root, "Cargo.toml")) return "cargo";
  if (safeExists(root, "go.mod")) return "go";
  return null;
}

function detectRuntime(root: string, rootPkg: PackageJson | null, languages: string[]): string | null {
  if (rootPkg?.engines?.node) return `node ${rootPkg.engines.node}`;
  if (languages.includes("Python")) return "python";
  if (languages.includes("Go")) return "go";
  if (languages.includes("Rust")) return "rust";
  if (languages.includes("TypeScript") || languages.includes("JavaScript")) return "node";
  if (safeExists(root, "go.mod")) return "go";
  if (safeExists(root, "Cargo.toml")) return "rust";
  if (safeExists(root, "pyproject.toml")) return "python";
  return null;
}

function workspaceGlobs(rootPkg: PackageJson | null, root: string): string[] {
  let globs: string[] = [];
  if (Array.isArray(rootPkg?.workspaces)) globs = rootPkg.workspaces.filter((w) => typeof w === "string");
  else if (Array.isArray(rootPkg?.workspaces?.packages)) globs = rootPkg.workspaces.packages.filter((w) => typeof w === "string");
  if (globs.length === 0 && safeExists(root, "pnpm-workspace.yaml")) {
    const raw = safeReadFile(root, "pnpm-workspace.yaml");
    if (raw) {
      globs = raw
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.startsWith("-"))
        .map((l) => l.replace(/^-\s*/, "").replace(/^['"]|['"]$/g, "").trim())
        .filter(Boolean);
    }
  }
  return globs;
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
): Array<{ path: string; kind: string }> {
  const out: Array<{ path: string; kind: string }> = [];
  const add = (path: string, kind: string) => {
    const normalized = posix.normalize(path.replace(/^\.\//, ""));
    if (normalized.startsWith("..") || normalized === ".") return;
    if (!allFilePaths.has(normalized) && !safeExists(root, normalized)) return;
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

function metadataFromScan(file: ScannedFile): Pick<IndexedFile, "mtimeNs" | "ctimeNs" | "ino" | "dev"> {
  return {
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

function indexConfigHash(config: ReturnType<typeof loadConfig>): string {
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

export function readIndex(root: string): ProjectIndex | null {
  try {
    const raw = safeReadFile(root, INDEX_PATH);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as ProjectIndex;
    if (parsed.version !== INDEX_VERSION) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeIndex(root: string, index: ProjectIndex): boolean {
  return writeGenerated(root, INDEX_PATH, JSON.stringify(index));
}

export function buildIndex(root: string, opts: BuildIndexOptions = {}): ProjectIndex {
  const started = Date.now();
  const config = loadConfig(root);
  const configHash = indexConfigHash(config);
  let previous = opts.force ? null : (opts.previous ?? readIndex(root));
  if (previous && (previous.version !== INDEX_VERSION || previous.configHash !== configHash)) {
    previous = null;
  }
  const scanned = scanRepoFiles(root, { exclude: config.exclude });
  const allPaths = new Set(scanned.map((f) => f.path));
  const gitState = getGitChangeSet(
    root,
    previous ? (previous.gitRevision ?? null) : undefined,
  );
  const gitTrusted = previous !== null && gitState.available && gitState.reliable;
  const metadataCacheTrusted =
    previous !== null && (!gitState.available || gitState.reliable);
  const gitWorkingTreePaths = new Set(gitState.available ? gitState.workingTreePaths : []);
  const gitRevisionPaths = new Set(gitTrusted ? gitState.revisionPaths : []);

  const oldFiles = previous?.files ?? {};
  const reusedByHash = new Map<string, IndexedFile>();
  for (const [p, entry] of Object.entries(oldFiles)) {
    if (!reusedByHash.has(entry.hash)) reusedByHash.set(entry.hash, { ...entry, path: p });
  }
  const usedHashes = new Set<string>();

  const files: Record<string, IndexedFile> = {};
  let parsedFiles = 0;
  let reusedFiles = 0;
  let filesRead = 0;
  let filesHashed = 0;
  let metadataCacheHits = 0;
  let metadataCacheMisses = 0;
  let skippedAnalysisFiles = 0;
  const maxAnalysisBytes = config.indexing.maxAnalysisBytes;

  for (const scannedFile of scanned) {
    const relPath = scannedFile.path;
    if (!isIndexable(relPath)) continue;
    const oldSame = oldFiles[relPath];
    const analyzerVersion = analyzerVersionForPath(relPath);
    const metadata = metadataFromScan(scannedFile);
    const gitDirty = gitState.available ? gitWorkingTreePaths.has(relPath) : undefined;
    const changedByGit =
      gitTrusted &&
      (gitRevisionPaths.has(relPath) ||
        (oldSame !== undefined && oldSame.gitDirty !== gitDirty));

    // Trusted Git change detection skips unchanged tracked files; otherwise a
    // validated filesystem metadata cache is the fast path. Changed or
    // uncertain files always verify their content hash below.
    if (
      metadataCacheTrusted &&
      oldSame &&
      metadataMatches(oldSame, scannedFile) &&
      oldSame.analyzerVersion === analyzerVersion &&
      !changedByGit
    ) {
      files[relPath] = {
        ...oldSame,
        path: relPath,
        test: isTestPath(relPath),
        gitDirty,
        ...metadata,
      };
      usedHashes.add(oldSame.hash);
      reusedFiles++;
      metadataCacheHits++;
      continue;
    }
    metadataCacheMisses++;

    const tooLarge = scannedFile.size > maxAnalysisBytes;
    let hash: string;
    let byteSize: number;
    let content: string | null = null;
    if (tooLarge) {
      const hashed = safeHashFile(root, relPath);
      if (!hashed.ok) continue;
      filesRead++;
      filesHashed++;
      hash = hashed.hash;
      byteSize = hashed.size;
    } else {
      content = safeReadFile(root, relPath);
      if (content === null) continue;
      filesRead++;
      if (content.includes("\0")) continue;
      hash = sha256(content);
      filesHashed++;
      byteSize = Buffer.byteLength(content, "utf-8");
    }

    if (oldSame && oldSame.hash === hash && oldSame.analyzerVersion === analyzerVersion) {
      files[relPath] = {
        ...oldSame,
        path: relPath,
        size: byteSize,
        test: isTestPath(relPath),
        gitDirty,
        ...metadata,
      };
      usedHashes.add(hash);
      reusedFiles++;
      continue;
    }
    const reusedRename =
      !oldSame && !usedHashes.has(hash) ? reusedByHash.get(hash) : undefined;
    if (reusedRename && reusedRename.analyzerVersion === analyzerVersion) {
      files[relPath] = {
        ...reusedRename,
        path: relPath,
        hash,
        size: byteSize,
        test: isTestPath(relPath),
        analyzerVersion,
        gitDirty,
        ...metadata,
      };
      usedHashes.add(hash);
      reusedFiles++;
      continue;
    }

    const analysis = tooLarge
      ? emptyAnalysisFor(relPath)
      : analyzeFile(relPath, content!);
    if (tooLarge) skippedAnalysisFiles++;
    else parsedFiles++;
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
    usedHashes.add(hash);
  }

  // Validate cached entries still match safe readable files (defensive).
  for (const p of Object.keys(files)) {
    if (!allPaths.has(p)) delete files[p];
  }

  // Packages / workspace discovery
  const packageFiles: Record<string, PackageJson> = {};
  for (const p of allPaths) {
    if (posix.basename(p) === "package.json") {
      const pkg = readPackageJsonAt(root, p);
      if (pkg) packageFiles[p] = pkg;
    }
  }
  const rootPkg = packageFiles["package.json"] ?? readPackageJsonAt(root, "package.json");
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
    runtime: detectRuntime(root, rootPkg ?? null, languages.map((l) => l.name)),
    packageManager: detectPackageManager(root),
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

  const entryPoints = detectEntryPoints(root, allPaths, allPackagesLast);
  const importantSet = new Set<string>();
  for (const e of entryPoints) importantSet.add(e.path);
  for (const p of ["README.md", "AGENTS.md", "docs/OVERVIEW.md", "package.json"]) {
    if (allPaths.has(p) || safeExists(root, p)) importantSet.add(p);
  }
  for (const c of configFiles) importantSet.add(c);
  const importantFiles = [...importantSet].slice(0, 50);

  const symbolCount = Object.values(files).reduce((n, f) => n + f.symbols.length, 0);
  const testFiles = Object.values(files).filter((f) => f.test).length;
  const sourceFiles = Object.values(files).filter(
    (f) => !f.test && !NON_LANGUAGE_NAMES.has(f.language) && !isConfigPath(f.path),
  ).length;

  const index: ProjectIndex = {
    version: INDEX_VERSION,
    generatedAt: new Date().toISOString(),
    gitRevision: gitState.revision,
    configHash,
    project: {
      name: rootPkg?.name ?? null,
      version: rootPkg?.version ?? null,
      description: rootPkg?.description ?? null,
      workspaces: workspaceGlobs(rootPkg ?? null, root),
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
    stats: {
      files: Object.keys(files).length,
      sourceFiles,
      testFiles,
      symbols: symbolCount,
      parsedFiles,
      reusedFiles,
      filesRead,
      filesHashed,
      metadataCacheHits,
      metadataCacheMisses,
      skippedAnalysisFiles,
      durationMs: Date.now() - started,
    },
  };

  if (opts.write !== false && !writeIndex(root, index)) {
    throw new Error(
      "Failed to persist Docgraph index (.docgraph/index.json). Check repository write permissions.",
    );
  }
  return index;
}

