import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";

import { buildIndex } from "./indexer.js";
import type { IndexingStats, ProjectIndex } from "./types.js";

export interface TimingSummary {
  iterations: number;
  warmupIterations: number;
  minMs: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
  samplesMs: number[];
}

export function summarizeTiming(
  samplesMs: number[],
  warmupIterations = 0,
): TimingSummary {
  if (samplesMs.length === 0) {
    throw new Error("Timing summary requires at least one measured sample");
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const percentile = (p: number) => {
    const index = (sorted.length - 1) * p;
    const low = Math.floor(index);
    const high = Math.ceil(index);
    const lowValue = sorted[low]!;
    const highValue = sorted[high]!;
    return lowValue + (highValue - lowValue) * (index - low);
  };
  return {
    iterations: samplesMs.length,
    warmupIterations,
    minMs: sorted[0]!,
    medianMs: percentile(0.5),
    p95Ms: percentile(0.95),
    maxMs: sorted[sorted.length - 1]!,
    samplesMs: [...samplesMs],
  };
}

export interface IndexBenchmarkOperations {
  filesDiscovered: number;
  filesIndexed: number;
  filesRead: number;
  bytesRead: number;
  filesHashed: number;
  astParses: number;
  parsedFiles: number;
  metadataCacheHits: number;
  metadataCacheMisses: number;
  packageMetadataReads: number;
  packageMetadataCacheHits: number;
  packageMetadataCacheMisses: number;
  workspaceConfigReads: number;
  workspaceConfigCacheHits: number;
  workspaceConfigCacheMisses: number;
  configReads: number;
  configCacheHits: number;
  configCacheMisses: number;
  indexCacheReads: number;
  ancillaryContentReads: number;
  ancillaryBytesRead: number;
  fingerprintReads: number;
  filesystemStatOperations: number;
  directoryEntriesRead: number;
  skippedAnalysisFiles: number;
  searchFilesDiscovered: number;
  searchFilesIndexed: number;
  searchFilesReused: number;
  searchFilesRemoved: number;
  searchFilesSkipped: number;
  searchBytesProcessed: number;
  searchCacheHits: number;
  searchCacheMisses: number;
  searchIndexReads: number;
}

function operationsFromStats(stats: IndexingStats): IndexBenchmarkOperations {
  return {
    filesDiscovered: stats.discoveredFiles,
    filesIndexed: stats.files,
    filesRead: stats.filesRead,
    bytesRead: stats.bytesRead,
    filesHashed: stats.filesHashed,
    astParses: stats.astParses,
    parsedFiles: stats.parsedFiles,
    metadataCacheHits: stats.metadataCacheHits,
    metadataCacheMisses: stats.metadataCacheMisses,
    packageMetadataReads: stats.packageMetadataReads,
    packageMetadataCacheHits: stats.packageMetadataCacheHits,
    packageMetadataCacheMisses: stats.packageMetadataCacheMisses,
    workspaceConfigReads: stats.workspaceConfigReads,
    workspaceConfigCacheHits: stats.workspaceConfigCacheHits,
    workspaceConfigCacheMisses: stats.workspaceConfigCacheMisses,
    configReads: stats.configReads,
    configCacheHits: stats.configCacheHits,
    configCacheMisses: stats.configCacheMisses,
    indexCacheReads: stats.indexCacheReads,
    ancillaryContentReads: stats.ancillaryContentReads,
    ancillaryBytesRead: stats.ancillaryBytesRead,
    fingerprintReads: stats.fingerprintReads,
    filesystemStatOperations: stats.filesystemStatOperations,
    directoryEntriesRead: stats.directoryEntriesRead,
    skippedAnalysisFiles: stats.skippedAnalysisFiles,
    searchFilesDiscovered: stats.search.searchableFiles,
    searchFilesIndexed: stats.search.filesIndexed,
    searchFilesReused: stats.search.filesReused,
    searchFilesRemoved: stats.search.filesRemoved,
    searchFilesSkipped: stats.search.filesSkipped,
    searchBytesProcessed: stats.search.bytesProcessed,
    searchCacheHits: stats.search.cacheHits,
    searchCacheMisses: stats.search.cacheMisses,
    searchIndexReads: stats.search.indexReads,
  };
}

export interface IndexBenchmarkScenarioReport {
  name: string;
  description: string;
  timing: TimingSummary;
  /** Per-iteration counts from the last measured iteration. */
  operations: IndexBenchmarkOperations;
}

export interface IndexBenchmarkFixtureReport {
  note: string;
  fixture: {
    kind: "synthetic";
    targetFiles: number;
    filesOnDisk: number;
    gitRepository: boolean;
  };
  iterations: number;
  warmupIterations: number;
  scenarios: IndexBenchmarkScenarioReport[];
}

export interface IndexBenchmarkOptions {
  files?: number;
  iterations?: number;
  warmup?: number;
}

export interface IndexBenchmarkSuiteOptions {
  fileCounts?: number[];
  iterations?: number;
  warmup?: number;
}

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore", timeout: 120_000 });
}

function initGit(cwd: string): void {
  git(cwd, ["init"]);
  git(cwd, ["config", "user.email", "benchmark@example.com"]);
  git(cwd, ["config", "user.name", "Docgraph Benchmark"]);
  git(cwd, ["add", "."]);
  git(cwd, ["commit", "-m", "baseline"]);
}

function resetToBaseline(cwd: string): void {
  const root = execFileSync("git", ["rev-list", "--max-parents=0", "HEAD"], {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
  })
    .trim()
    .split("\n")[0];
  if (root) git(cwd, ["reset", "--hard", root]);
  else git(cwd, ["checkout", "--", "."]);
  git(cwd, ["clean", "-fd"]);
}

function generateFixtureFiles(targetFiles: number): Record<string, string> {
  const files: Record<string, string> = {
    "package.json": JSON.stringify(
      {
        name: "synthetic-index-fixture",
        version: "1.0.0",
        scripts: { test: "vitest", build: "tsc" },
        dependencies: { express: "^4.0.0", zod: "^3.0.0" },
        devDependencies: { typescript: "^5.0.0", vitest: "^1.0.0" },
      },
      null,
      2,
    ),
    ".gitignore": "dist/\nnode_modules/\n",
    "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
    "packages/workspace/package.json": JSON.stringify(
      {
        name: "@synthetic/workspace",
        dependencies: { next: "14.0.0" },
      },
      null,
      2,
    ),
    "src/index.ts":
      "import { mod0 } from './modules/mod-0.js';\nexport const app = mod0;\n",
    "src/modules/delete-me.ts": "export const deleteMe = 1;\n",
    "src/modules/rename-from.ts": "export function GET() { return 1; }\n",
  };
  for (let i = 0; i < 5; i++) {
    files[`src/modules/mod-${i}.ts`] =
      `export function mod${i}() { return ${i}; }\n`;
  }

  let n = 0;
  while (Object.keys(files).length < targetFiles) {
    switch (n % 10) {
      case 0:
      case 1:
      case 2:
      case 3: {
        if (n > 0 && n % 40 === 0) {
          let body = "";
          for (let k = 0; k < 80; k++) {
            body += `export function generated${n}_${k}(value: number) { return value + ${k}; }\n`;
          }
          files[`src/generated/mod-${n}.ts`] = body;
        } else {
          files[`src/generated/mod-${n}.ts`] =
            `export function generated${n}(value: number) { return value + ${n}; }\n`;
        }
        break;
      }
      case 4:
      case 5:
        files[`src/legacy/legacy-${n}.js`] =
          `export function legacy${n}() { return ${n}; }\n`;
        break;
      case 6:
        files[`config/settings-${n}.config.json`] = JSON.stringify(
          { index: n, enabled: true },
          null,
          2,
        );
        break;
      case 7:
        files[`db/query-${n}.sql`] =
          `SELECT id, name FROM table_${n} WHERE active = true;\n`;
        break;
      case 8:
        files[`notes/note-${n}.txt`] = `Synthetic fixture note ${n}.\n`;
        break;
      case 9:
        files[`src/generated/extra-${n}.ts`] = `export const extra${n} = ${n};\n`;
        break;
    }
    n++;
  }
  return files;
}

function writeSyntheticFixture(root: string, targetFiles: number): string[] {
  const files = generateFixtureFiles(targetFiles);
  const createdDirs = new Set<string>();
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(root, relPath);
    const dir = dirname(full);
    if (!createdDirs.has(dir)) {
      mkdirSync(dir, { recursive: true });
      createdDirs.add(dir);
    }
    writeFileSync(full, content, "utf-8");
  }
  return Object.keys(files).sort();
}

interface ScenarioDefinition {
  name: string;
  description: string;
  setup?: (root: string) => void;
  beforeIteration?: (root: string, step: number) => void;
  run: (root: string, step: number) => ProjectIndex;
}

function buildScenarios(): ScenarioDefinition[] {
  const mod0 = "src/modules/mod-0.ts";
  const deleteTarget = "src/modules/delete-me.ts";
  const renameFrom = "src/modules/rename-from.ts";
  const renameTo = "src/modules/renamed/rename-from.ts";
  const largeContent =
    "export const largeValue = 1;\n" +
    "// synthetic large file filler line\n".repeat(20_000);

  const writeModifiedModule = (root: string, index: number, step: number) => {
    writeFileSync(
      join(root, `src/modules/mod-${index}.ts`),
      `export function mod${index}() { return 1000 + ${step}; }\n`,
    );
  };

  return [
    {
      name: "initial",
      description: "First index generation on a clean synthetic fixture.",
      beforeIteration(root) {
        resetToBaseline(root);
      },
      run(root) {
        return buildIndex(root, { write: true });
      },
    },
    {
      name: "unchanged",
      description: "Repeated indexing with no content changes.",
      setup(root) {
        resetToBaseline(root);
        buildIndex(root, { write: true });
      },
      run(root) {
        return buildIndex(root, { write: true });
      },
    },
    {
      name: "single-file-modification",
      description: "One indexed source file changes.",
      setup(root) {
        resetToBaseline(root);
        buildIndex(root, { write: true });
      },
      run(root, step) {
        writeModifiedModule(root, 0, step);
        return buildIndex(root, { write: true });
      },
    },
    {
      name: "multiple-file-modification",
      description: "Five indexed source files change.",
      setup(root) {
        resetToBaseline(root);
        buildIndex(root, { write: true });
      },
      run(root, step) {
        for (let i = 0; i < 5; i++) writeModifiedModule(root, i, step);
        return buildIndex(root, { write: true });
      },
    },
    {
      name: "dirty-working-tree-first-index",
      description: "First index after introducing an uncommitted modification.",
      beforeIteration(root) {
        resetToBaseline(root);
        buildIndex(root, { write: true });
      },
      run(root) {
        writeFileSync(
          join(root, mod0),
          "export function mod0() { return 9999; }\n",
        );
        return buildIndex(root, { write: true });
      },
    },
    {
      name: "repeated-dirty-working-tree",
      description: "Unchanged uncommitted modifications in a Git working tree.",
      setup(root) {
        resetToBaseline(root);
        buildIndex(root, { write: true });
        writeFileSync(
          join(root, mod0),
          "export function mod0() { return 9999; }\n",
        );
        buildIndex(root, { write: true });
      },
      run(root) {
        return buildIndex(root, { write: true });
      },
    },
    {
      name: "commit-transition",
      description: "Indexing after committing previously indexed dirty content.",
      beforeIteration(root) {
        resetToBaseline(root);
        buildIndex(root, { write: true });
        writeFileSync(
          join(root, mod0),
          "export function mod0() { return 9999; }\n",
        );
        buildIndex(root, { write: true });
        git(root, ["add", mod0]);
        git(root, ["commit", "-m", "commit indexed dirty content"]);
      },
      run(root) {
        return buildIndex(root, { write: true });
      },
    },
    {
      name: "post-commit-unchanged",
      description: "Unchanged working tree after committing indexed dirty content.",
      setup(root) {
        resetToBaseline(root);
        buildIndex(root, { write: true });
        writeFileSync(
          join(root, mod0),
          "export function mod0() { return 9999; }\n",
        );
        buildIndex(root, { write: true });
        git(root, ["add", mod0]);
        git(root, ["commit", "-m", "commit indexed dirty content"]);
        buildIndex(root, { write: true });
      },
      run(root) {
        return buildIndex(root, { write: true });
      },
    },
    {
      name: "deletion",
      description: "A tracked source file is removed.",
      beforeIteration(root) {
        resetToBaseline(root);
        buildIndex(root, { write: true });
        unlinkSync(join(root, deleteTarget));
      },
      run(root) {
        return buildIndex(root, { write: true });
      },
    },
    {
      name: "rename",
      description: "A tracked source file is renamed with identical content.",
      beforeIteration(root) {
        resetToBaseline(root);
        buildIndex(root, { write: true });
        mkdirSync(dirname(join(root, renameTo)), { recursive: true });
        renameSync(join(root, renameFrom), join(root, renameTo));
      },
      run(root) {
        return buildIndex(root, { write: true });
      },
    },
    {
      name: "large-file",
      description:
        "A large file is fingerprinted with streaming hashing and no AST parse.",
      beforeIteration(root) {
        resetToBaseline(root);
        buildIndex(root, { write: true });
        mkdirSync(join(root, "src", "generated"), { recursive: true });
        writeFileSync(join(root, "src/generated/large.ts"), largeContent);
      },
      run(root) {
        return buildIndex(root, { write: true });
      },
    },
  ];
}

function runScenario(
  root: string,
  scenario: ScenarioDefinition,
  iterations: number,
  warmup: number,
): IndexBenchmarkScenarioReport {
  scenario.setup?.(root);
  const samplesMs: number[] = [];
  let lastIndex: ProjectIndex | null = null;
  let step = 0;

  for (let i = 0; i < warmup; i++) {
    const currentStep = step++;
    scenario.beforeIteration?.(root, currentStep);
    scenario.run(root, currentStep);
  }
  for (let i = 0; i < iterations; i++) {
    const currentStep = step++;
    scenario.beforeIteration?.(root, currentStep);
    const start = performance.now();
    const index = scenario.run(root, currentStep);
    samplesMs.push(performance.now() - start);
    lastIndex = index;
  }
  if (!lastIndex) {
    throw new Error(`Scenario ${scenario.name} produced no measured iterations`);
  }
  return {
    name: scenario.name,
    description: scenario.description,
    timing: summarizeTiming(samplesMs, warmup),
    operations: operationsFromStats(lastIndex.stats),
  };
}

export function benchmarkSyntheticIndexing(
  opts: IndexBenchmarkOptions = {},
): IndexBenchmarkFixtureReport {
  const targetFiles = opts.files ?? 52;
  const iterations = Math.max(1, opts.iterations ?? 5);
  const warmup = Math.max(0, opts.warmup ?? 1);
  const root = mkdtempSync(join(tmpdir(), `docgraph-index-bench-${targetFiles}-`));
  try {
    const written = writeSyntheticFixture(root, targetFiles);
    initGit(root);
    const scenarios = buildScenarios().map((scenario) =>
      runScenario(root, scenario, iterations, warmup),
    );
    return {
      note:
        "Synthetic fixture benchmark (not a real repository). Timing is single-machine wall-clock; operation counts are per iteration from the last measured run.",
      fixture: {
        kind: "synthetic",
        targetFiles,
        filesOnDisk: written.length,
        gitRepository: true,
      },
      iterations,
      warmupIterations: warmup,
      scenarios,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function runIndexBenchmarkSuite(
  opts: IndexBenchmarkSuiteOptions = {},
) {
  const fileCounts = opts.fileCounts ?? [52, 200];
  const iterations = Math.max(1, opts.iterations ?? 5);
  const warmup = Math.max(0, opts.warmup ?? 1);
  return {
    note:
      "Indexing benchmark suite over synthetic fixtures only. Results are not a claim about arbitrary repositories.",
    generatedAt: new Date().toISOString(),
    iterations,
    warmupIterations: warmup,
    results: fileCounts.map((files) =>
      benchmarkSyntheticIndexing({ files, iterations, warmup }),
    ),
  };
}
