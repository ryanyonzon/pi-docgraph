#!/usr/bin/env node
import { resolve } from "node:path";

import { benchmarkRepository } from "./benchmark.js";

let cwd = process.cwd();
let queries: string[] | undefined;
let budget: number | undefined;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]!;
  if (arg === "--cwd") cwd = argv[++i] ?? cwd;
  else if (arg === "--queries") {
    queries = (argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  } else if (arg === "--budget") budget = Number(argv[++i]);
  else if (arg === "--help" || arg === "-h") {
    console.log("Usage: benchmark [--cwd <dir>] [--queries a,b] [--budget n]");
    process.exit(0);
  }
}

try {
  const result = benchmarkRepository(resolve(cwd), { queries, budget });
  console.log(JSON.stringify(result, null, 2));
} catch (e) {
  console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
}
