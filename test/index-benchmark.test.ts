import { test } from "node:test";
import assert from "node:assert/strict";

import {
  benchmarkSyntheticIndexing,
  summarizeTiming,
} from "../src/index-benchmark.ts";

test("timing summary reports min, median, p95 and max deterministically", () => {
  const summary = summarizeTiming([5, 1, 4, 2, 3], 1);
  assert.equal(summary.iterations, 5);
  assert.equal(summary.warmupIterations, 1);
  assert.equal(summary.minMs, 1);
  assert.equal(summary.medianMs, 3);
  assert.equal(summary.p95Ms, 4.8);
  assert.equal(summary.maxMs, 5);
  assert.deepEqual(summary.samplesMs, [5, 1, 4, 2, 3]);
});

test("synthetic indexing benchmark reports accurate operations for all scenarios", () => {
  const report = benchmarkSyntheticIndexing({
    files: 24,
    iterations: 2,
    warmup: 0,
  });
  assert.equal(report.fixture.kind, "synthetic");
  assert.equal(report.fixture.gitRepository, true);
  assert.equal(report.fixture.targetFiles, 24);
  assert.equal(report.fixture.filesOnDisk, 24);
  assert.deepEqual(
    report.scenarios.map((s) => s.name),
    [
      "initial",
      "unchanged",
      "single-file-modification",
      "multiple-file-modification",
      "dirty-working-tree-first-index",
      "repeated-dirty-working-tree",
      "commit-transition",
      "post-commit-unchanged",
      "deletion",
      "rename",
      "large-file",
    ],
  );
  const byName = new Map(report.scenarios.map((s) => [s.name, s]));
  for (const scenario of report.scenarios) {
    assert.equal(scenario.timing.iterations, 2);
    assert.equal(scenario.timing.warmupIterations, 0);
    assert.equal(scenario.timing.samplesMs.length, 2);
    assert.ok(scenario.timing.minMs <= scenario.timing.medianMs);
    assert.ok(scenario.timing.medianMs <= scenario.timing.p95Ms);
    assert.ok(scenario.timing.p95Ms <= scenario.timing.maxMs);
  }

  const initial = byName.get("initial")!;
  assert.ok(initial.operations.filesIndexed > 0);
  assert.equal(initial.operations.filesRead, initial.operations.filesIndexed);
  assert.equal(initial.operations.filesHashed, initial.operations.filesIndexed);
  assert.equal(initial.operations.parsedFiles, initial.operations.filesIndexed);
  assert.ok(initial.operations.astParses > 0);
  assert.ok(initial.operations.bytesRead > 0);
  assert.equal(initial.operations.packageMetadataCacheMisses, 2);
  assert.equal(initial.operations.packageMetadataReads, 0);
  assert.equal(initial.operations.workspaceConfigReads, 1);
  assert.equal(initial.operations.configReads, 1);
  assert.ok(initial.operations.filesystemStatOperations > 0);
  assert.ok(initial.operations.directoryEntriesRead > 0);

  const unchanged = byName.get("unchanged")!;
  assert.equal(unchanged.operations.filesRead, 0);
  assert.equal(unchanged.operations.filesHashed, 0);
  assert.equal(unchanged.operations.parsedFiles, 0);
  assert.equal(unchanged.operations.astParses, 0);
  assert.equal(unchanged.operations.fingerprintReads, 0);
  assert.equal(unchanged.operations.metadataCacheHits, unchanged.operations.filesIndexed);
  assert.equal(unchanged.operations.packageMetadataReads, 0);
  assert.equal(unchanged.operations.workspaceConfigReads, 0);
  assert.equal(unchanged.operations.configReads, 0);
  assert.equal(unchanged.operations.ancillaryContentReads, 0);
  assert.equal(unchanged.operations.indexCacheReads, 1);
  assert.ok(unchanged.operations.filesystemStatOperations > 0);
  assert.ok(unchanged.operations.directoryEntriesRead > 0);

  const single = byName.get("single-file-modification")!;
  assert.equal(single.operations.filesRead, 1);
  assert.equal(single.operations.filesHashed, 1);
  assert.equal(single.operations.parsedFiles, 1);
  assert.equal(single.operations.astParses, 1);
  assert.equal(single.operations.metadataCacheHits, single.operations.filesIndexed - 1);

  const multiple = byName.get("multiple-file-modification")!;
  assert.equal(multiple.operations.filesRead, 5);
  assert.equal(multiple.operations.filesHashed, 5);
  assert.equal(multiple.operations.parsedFiles, 5);
  assert.equal(multiple.operations.astParses, 5);

  const firstDirty = byName.get("dirty-working-tree-first-index")!;
  assert.equal(firstDirty.operations.filesRead, 1);
  assert.equal(firstDirty.operations.filesHashed, 1);
  assert.equal(firstDirty.operations.parsedFiles, 1);
  assert.equal(firstDirty.operations.astParses, 1);
  assert.equal(
    firstDirty.operations.metadataCacheHits,
    firstDirty.operations.filesIndexed - 1,
  );
  assert.equal(firstDirty.operations.metadataCacheMisses, 1);

  const repeatedDirty = byName.get("repeated-dirty-working-tree")!;
  assert.equal(repeatedDirty.operations.filesRead, 0);
  assert.equal(repeatedDirty.operations.filesHashed, 0);
  assert.equal(repeatedDirty.operations.parsedFiles, 0);
  assert.equal(repeatedDirty.operations.astParses, 0);
  assert.equal(repeatedDirty.operations.metadataCacheMisses, 0);
  assert.equal(
    repeatedDirty.operations.metadataCacheHits,
    repeatedDirty.operations.filesIndexed,
  );

  const commitTransition = byName.get("commit-transition")!;
  assert.equal(commitTransition.operations.filesRead, 1);
  assert.equal(commitTransition.operations.filesHashed, 1);
  assert.equal(commitTransition.operations.parsedFiles, 0);
  assert.equal(commitTransition.operations.astParses, 0);
  assert.equal(
    commitTransition.operations.metadataCacheHits,
    commitTransition.operations.filesIndexed - 1,
  );
  assert.equal(commitTransition.operations.metadataCacheMisses, 1);

  const postCommitUnchanged = byName.get("post-commit-unchanged")!;
  assert.equal(postCommitUnchanged.operations.filesRead, 0);
  assert.equal(postCommitUnchanged.operations.filesHashed, 0);
  assert.equal(postCommitUnchanged.operations.parsedFiles, 0);
  assert.equal(postCommitUnchanged.operations.astParses, 0);
  assert.equal(postCommitUnchanged.operations.metadataCacheMisses, 0);
  assert.equal(
    postCommitUnchanged.operations.metadataCacheHits,
    postCommitUnchanged.operations.filesIndexed,
  );

  const deletion = byName.get("deletion")!;
  assert.equal(deletion.operations.filesRead, 0);
  assert.equal(deletion.operations.filesHashed, 0);
  assert.equal(deletion.operations.parsedFiles, 0);
  assert.equal(deletion.operations.filesIndexed, initial.operations.filesIndexed - 1);

  const rename = byName.get("rename")!;
  assert.equal(rename.operations.filesRead, 1);
  assert.equal(rename.operations.filesHashed, 1);
  assert.equal(rename.operations.parsedFiles, 1);
  assert.equal(rename.operations.astParses, 1);
  assert.equal(rename.operations.filesIndexed, initial.operations.filesIndexed);

  const large = byName.get("large-file")!;
  assert.equal(large.operations.filesRead, 1);
  assert.equal(large.operations.fingerprintReads, 1);
  assert.equal(large.operations.filesHashed, 1);
  assert.equal(large.operations.skippedAnalysisFiles, 1);
  assert.equal(large.operations.parsedFiles, 0);
  assert.equal(large.operations.astParses, 0);
  assert.equal(large.operations.filesIndexed, initial.operations.filesIndexed + 1);
  assert.ok(large.operations.bytesRead > 500_000);
});
