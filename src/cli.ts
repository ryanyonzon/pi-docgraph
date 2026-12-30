#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { formatStatusReport, formatSyncReport } from "./health.js";
import { initService, summarizeInit } from "./init.js";
import { indexService, reviewService, statusService, syncService } from "./sync.js";

export interface CliIO {
  cwd?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

const HELP = `pi-docgraph — AI-native codebase intelligence and documentation

Usage:
  pi-docgraph init [--project-name <name>] [--force] [--json]
  pi-docgraph index [--force] [--json]
  pi-docgraph sync [--dry-run] [--path <doc>] [--review <doc>]... [--json]
  pi-docgraph status [--json]

Options:
  --cwd <dir>      Repository root (default: current directory)
  --json           Machine-readable JSON output
  --help           Show help
  --version        Show version`;

function packageVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
    return (JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function isMainModule(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    const invoked = realpathSync(resolve(arg));
    const self = realpathSync(fileURLToPath(import.meta.url));
    return invoked === self;
  } catch {
    try {
      return resolve(arg) === resolve(fileURLToPath(import.meta.url));
    } catch {
      return false;
    }
  }
}

export function runCli(argv: string[], io: CliIO = {}): number {
  const out = io.stdout ?? ((s: string) => process.stdout.write(s + "\n"));
  const err = io.stderr ?? ((s: string) => process.stderr.write(s + "\n"));
  let cwd = io.cwd ?? process.cwd();
  let json = false;
  let force = false;
  let dryRun = false;
  let projectName: string | undefined;
  let path: string | undefined;
  const reviews: string[] = [];
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      out(HELP);
      return 0;
    }
    if (arg === "--version" || arg === "-v") {
      out(packageVersion());
      return 0;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--force") {
      force = true;
      continue;
    }
    if (arg === "--dry-run" || arg === "--dryRun") {
      dryRun = true;
      continue;
    }
    if (arg === "--cwd") {
      cwd = argv[++i] ?? cwd;
      continue;
    }
    if (arg === "--project-name" || arg === "--name") {
      projectName = argv[++i];
      continue;
    }
    if (arg === "--path") {
      path = argv[++i];
      continue;
    }
    if (arg === "--review") {
      const value = argv[++i];
      if (value) reviews.push(...value.split(",").map((s) => s.trim()).filter(Boolean));
      continue;
    }
    if (arg.startsWith("-")) {
      err(`Unknown option: ${arg}`);
      return 2;
    }
    positionals.push(arg);
  }

  const command = positionals[0];
  if (!command) {
    err(HELP);
    return 1;
  }

  const root = resolve(cwd);
  try {
    switch (command) {
      case "init": {
        const result = initService(root, { projectName, force });
        if (json) {
          out(
            JSON.stringify({
              action: "init",
              files: result.index.stats.files,
              documents: result.docsCount,
              created: result.created,
              skipped: result.skipped,
              index: {
                files: result.index.stats.files,
                symbols: result.index.stats.symbols,
                routes: result.index.routes.length,
              },
            }),
          );
        } else {
          out(summarizeInit(result));
        }
        return 0;
      }
      case "index": {
        const snapshot = indexService(root, { force });
        if (json) out(JSON.stringify({ action: "index", ...snapshot.report }));
        else out(formatSyncReport(snapshot.report, "index"));
        return 0;
      }
      case "sync": {
        if (reviews.length > 0 && dryRun) {
          err("--review cannot be combined with --dry-run; no metadata was written.");
          return 2;
        }
        if (reviews.length > 0) {
          const result = reviewService(root, reviews);
          if (json) {
            out(
              JSON.stringify({
                action: "review",
                reviewed: result.reviewed,
                missing: result.missing,
                report: result.report,
              }),
            );
          } else {
            const lines: string[] = [];
            for (const r of result.reviewed) lines.push(`Reviewed ${r.path} [${r.state}]`);
            for (const m of result.missing) lines.push(`Not tracked: ${m}`);
            if (lines.length === 0) lines.push("No documents reviewed.");
            out(lines.join("\n"));
          }
          return 0;
        }
        const snapshot = syncService(root, { dryRun, path });
        if (json) out(JSON.stringify({ action: "sync", ...snapshot.report }));
        else {
          out(
            formatSyncReport(snapshot.report, "sync") +
              (dryRun ? "\n\n(dry run — no metadata written)" : ""),
          );
        }
        return 0;
      }
      case "status": {
        const snapshot = statusService(root);
        if (json) out(JSON.stringify({ action: "status", ...snapshot.report }));
        else out(formatStatusReport(snapshot.report));
        return 0;
      }
      default:
        err(`Unknown command: ${command}`);
        err(HELP);
        return 2;
    }
  } catch (e) {
    err(`Error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

if (isMainModule()) {
  process.exitCode = runCli(process.argv.slice(2));
}
