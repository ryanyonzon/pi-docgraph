#!/usr/bin/env node
import { runIndexBenchmarkSuite } from "./index-benchmark.js";

let fileCounts: number[] | undefined;
let iterations = 5;
let warmup = 1;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]!;
  if (arg === "--files") {
    fileCounts = (argv[++i] ?? "")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
  } else if (arg === "--iterations") {
    iterations = Number(argv[++i]);
  } else if (arg === "--warmup") {
    warmup = Number(argv[++i]);
  } else if (arg === "--help" || arg === "-h") {
    console.log(
      "Usage: index-benchmark [--files 52,200,1000,10000] [--iterations 5] [--warmup 1]",
    );
    process.exit(0);
  }
}

try {
  const result = runIndexBenchmarkSuite({ fileCounts, iterations, warmup });
  console.log(JSON.stringify(result, null, 2));
} catch (e) {
  console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
}
