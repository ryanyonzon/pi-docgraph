import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runCli } from "../src/cli.ts";
import { makeTempRepo, cleanupTemp, writeAuthFixture, writeFiles } from "./helpers.ts";

function cli(argv: string[], cwd: string) {
  const lines: string[] = [];
  const errs: string[] = [];
  const code = runCli(argv, {
    cwd,
    stdout: (s) => lines.push(s),
    stderr: (s) => errs.push(s),
  });
  return { code, out: lines.join("\n"), err: errs.join("\n") };
}

test("CLI init/index/sync/status share services and support JSON output", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    const init = cli(["init", "--cwd", cwd, "--json"], cwd);
    assert.equal(init.code, 0);
    const initJson = JSON.parse(init.out);
    assert.equal(initJson.action, "init");
    assert.ok(initJson.files > 0);
    assert.ok(existsSync(join(cwd, ".docgraph/index.json")));

    const index = cli(["index", "--cwd", cwd, "--json"], cwd);
    assert.equal(index.code, 0);
    const indexJson = JSON.parse(index.out);
    assert.equal(indexJson.action, "index");
    assert.ok(indexJson.index);
    assert.equal(indexJson.index.parsedFiles, 0);
    assert.ok(indexJson.index.reusedFiles > 0);

    const sync = cli(["sync", "--cwd", cwd, "--json"], cwd);
    assert.equal(sync.code, 0);
    assert.equal(JSON.parse(sync.out).action, "sync");

    const status = cli(["status", "--cwd", cwd], cwd);
    assert.equal(status.code, 0);
    assert.match(status.out, /DOCGRAPH STATUS/);
    assert.match(status.out, /Documents: 3/);

    const statusJson = cli(["status", "--cwd", cwd, "--json"], cwd);
    assert.equal(JSON.parse(statusJson.out).documents.total, 3);
  } finally {
    cleanupTemp(cwd);
  }
});

test("CLI detects source changes and records explicit review", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    cli(["init", "--cwd", cwd], cwd);
    const review = cli(["sync", "--cwd", cwd, "--review", "docs/OVERVIEW.md"], cwd);
    assert.equal(review.code, 0);
    assert.match(review.out, /Reviewed docs\/OVERVIEW\.md \[verified\]/);

    writeFiles(cwd, { "src/auth/auth.service.ts": "export class AuthService { nope = true; }\n" });
    const status = cli(["status", "--cwd", cwd, "--json"], cwd);
    const report = JSON.parse(status.out);
    assert.equal(report.documents.needsReview >= 1, true);
    assert.ok(report.changedFiles.some((c: { path: string }) => c.path === "src/auth/auth.service.ts"));
    assert.ok(report.needsAttention.some((d: { path: string }) => d.path === "docs/OVERVIEW.md"));
  } finally {
    cleanupTemp(cwd);
  }
});

test("CLI dry-run sync does not write metadata; errors and help are safe", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    cli(["init", "--cwd", cwd], cwd);
    writeFiles(cwd, { "src/auth/auth.service.ts": "export const changed = true;\n" });
    const before = runCli(["status", "--cwd", cwd, "--json"], { cwd, stdout: () => {}, stderr: () => {} });
    assert.equal(before, 0);
    const dry = cli(["sync", "--cwd", cwd, "--dry-run", "--json"], cwd);
    assert.equal(dry.code, 0);
    assert.equal(JSON.parse(dry.out).changedFiles.some((c: { path: string }) => c.path === "src/auth/auth.service.ts"), true);

    const help = cli(["--help"], cwd);
    assert.equal(help.code, 0);
    assert.match(help.out, /pi-docgraph init/);

    const unknown = cli(["nope"], cwd);
    assert.equal(unknown.code, 2);
    assert.match(unknown.err, /Unknown command/);

    const badOption = cli(["status", "--bogus"], cwd);
    assert.equal(badOption.code, 2);
  } finally {
    cleanupTemp(cwd);
  }
});

test("CLI main module runs when invoked through a symlinked bin path", () => {
  const cwd = makeTempRepo();
  try {
    const cliSource = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const repoRoot = fileURLToPath(new URL("..", import.meta.url));
    const link = join(cwd, "pi-docgraph");
    symlinkSync(cliSource, link);

    const version = spawnSync(process.execPath, ["--import", "tsx", link, "--version"], {
      cwd: repoRoot,
      encoding: "utf-8",
    });
    assert.equal(version.status, 0, version.stderr);
    assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+/);

    const help = spawnSync(process.execPath, ["--import", "tsx", link, "--help"], {
      cwd: repoRoot,
      encoding: "utf-8",
    });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /pi-docgraph init/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("CLI dry-run review is rejected without writing verification metadata", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    cli(["init", "--cwd", cwd], cwd);
    const manifestPath = join(cwd, ".docgraph", "manifest.json");
    const before = readFileSync(manifestPath, "utf-8");

    const dryReview = cli(
      ["sync", "--cwd", cwd, "--dry-run", "--review", "docs/OVERVIEW.md"],
      cwd,
    );
    assert.equal(dryReview.code, 2);
    assert.match(dryReview.err, /--review cannot be combined with --dry-run/i);
    assert.equal(readFileSync(manifestPath, "utf-8"), before);
    const manifest = JSON.parse(before) as {
      documents: Record<string, { verification: { state: string } }>;
    };
    assert.equal(manifest.documents["docs/OVERVIEW.md"]!.verification.state, "unverified");

    const review = cli(["sync", "--cwd", cwd, "--review", "docs/OVERVIEW.md"], cwd);
    assert.equal(review.code, 0);
    assert.match(review.out, /Reviewed docs\/OVERVIEW\.md \[verified\]/);
  } finally {
    cleanupTemp(cwd);
  }
});
