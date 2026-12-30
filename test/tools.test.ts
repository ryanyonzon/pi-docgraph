import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import defaultExport from "../src/index.ts";
import { registerEvents } from "../src/events/index.ts";
import { registerAllCommands } from "../src/commands/index.ts";
import { INITIALIZED_INJECTION } from "../src/events/injection.ts";
import { estimateTokens } from "../src/tokens.ts";
import {
  mockPi,
  makeCtx,
  makeTempRepo,
  cleanupTemp,
  writeAuthFixture,
  runTool,
  toolText,
  renderCall,
  renderResult,
  componentText,
} from "./helpers.ts";

test("default export registers four tools, four commands and two events", () => {
  const { pi, tools, commands, events } = mockPi();
  defaultExport(pi);
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ["docgraph_context", "docgraph_init", "docgraph_read", "docgraph_sync"],
  );
  for (const t of tools) {
    assert.ok(t.label);
    assert.ok(t.description.length > 20);
    assert.equal(typeof t.execute, "function");
    assert.equal(typeof t.renderCall, "function");
    assert.equal(typeof t.renderResult, "function");
  }
  assert.deepEqual(
    commands.map((c) => c.name).sort(),
    ["docgraph:index", "docgraph:init", "docgraph:status", "docgraph:sync"],
  );
  assert.deepEqual(events.map((e) => e.event).sort(), ["before_agent_start", "session_start"]);
});

test("tool schemas expose expected parameters and stay concise", () => {
  const { pi, tools } = mockPi();
  defaultExport(pi);
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const props = (name: string) =>
    Object.keys(
      (byName[name]!.parameters as unknown as { properties: Record<string, unknown> }).properties,
    ).sort();
  assert.deepEqual(props("docgraph_init"), ["force", "projectName"]);
  assert.deepEqual(props("docgraph_context"), ["budget", "budgetMode", "query"]);
  assert.deepEqual(props("docgraph_read"), ["budget", "budgetMode", "mode", "path", "query", "section"]);
  assert.deepEqual(props("docgraph_sync"), ["action", "documents", "dryRun", "json", "path"]);
  for (const t of tools) {
    assert.ok(estimateTokens(t.description) < 80, `${t.name} description should be short`);
  }
});

test("tools execute through init/context/read/sync and handle uninitialized errors", async () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    const { pi, tools } = mockPi();
    defaultExport(pi);
    const tool = (name: string) => tools.find((t) => t.name === name)!;
    const { ctx, statusCalls } = makeCtx({ cwd });

    const uninit = await runTool(tool("docgraph_context"), { query: "auth" }, ctx);
    assert.match(toolText(uninit), /Not initialized/);
    assert.equal((uninit.details as { error: string }).error, "not_initialized");

    const init = await runTool(tool("docgraph_init"), {}, ctx);
    assert.match(toolText(init), /Initialized: \d+ file\(s\) indexed/);
    assert.ok(statusCalls.some((s) => s.text === "Docgraph: ready"));

    const context = await runTool(tool("docgraph_context"), { query: "authentication", budget: 500 }, ctx);
    assert.match(toolText(context), /AUTHENTICATION/);
    assert.equal((context.details as { estimatedTokens: number }).estimatedTokens > 0, true);

    const read = await runTool(tool("docgraph_read"), { path: "docs/OVERVIEW.md", mode: "summary" }, ctx);
    assert.match(toolText(read), /docs\/OVERVIEW\.md — summary/);
    assert.equal((read.details as { verificationState: string }).verificationState, "unverified");

    const sync = await runTool(tool("docgraph_sync"), {}, ctx);
    assert.match(toolText(sync), /SYNCED/);

    const review = await runTool(
      tool("docgraph_sync"),
      { action: "review", documents: ["docs/OVERVIEW.md"] },
      ctx,
    );
    assert.match(toolText(review), /Reviewed docs\/OVERVIEW\.md \[verified\]/);

    const status = await runTool(tool("docgraph_sync"), { action: "status" }, ctx);
    assert.match(toolText(status), /DOCGRAPH STATUS/);
    assert.match(toolText(status), /Verified: 1/);

    const jsonStatus = await runTool(tool("docgraph_sync"), { action: "status", json: true }, ctx);
    const parsed = JSON.parse(toolText(jsonStatus));
    assert.equal(parsed.documents.verified, 1);

    const dry = await runTool(tool("docgraph_sync"), { dryRun: true }, ctx);
    assert.match(toolText(dry), /dry run/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("docgraph_sync rejects dryRun with review without writing metadata", async () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    const { pi, tools } = mockPi();
    defaultExport(pi);
    const tool = (name: string) => tools.find((t) => t.name === name)!;
    const { ctx } = makeCtx({ cwd });
    await runTool(tool("docgraph_init"), {}, ctx);
    const manifestPath = `${cwd}/.docgraph/manifest.json`;
    const before = readFileSync(manifestPath, "utf-8");

    const dryReview = await runTool(
      tool("docgraph_sync"),
      { action: "review", documents: ["docs/OVERVIEW.md"], dryRun: true },
      ctx,
    );
    assert.match(toolText(dryReview), /dryRun/i);
    assert.match(toolText(dryReview), /no metadata was written/i);
    assert.equal((dryReview.details as { error: string }).error, "dry_run_review_unsupported");
    assert.equal(readFileSync(manifestPath, "utf-8"), before);
    const manifest = JSON.parse(before) as {
      documents: Record<string, { verification: { state: string } }>;
    };
    assert.equal(manifest.documents["docs/OVERVIEW.md"]!.verification.state, "unverified");

    const review = await runTool(
      tool("docgraph_sync"),
      { action: "review", documents: ["docs/OVERVIEW.md"] },
      ctx,
    );
    assert.match(toolText(review), /Reviewed docs\/OVERVIEW\.md \[verified\]/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("tool render helpers produce concise output without throwing", async () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    const { pi, tools } = mockPi();
    defaultExport(pi);
    const initTool = tools.find((t) => t.name === "docgraph_init")!;
    const { ctx } = makeCtx({ cwd });
    const result = await runTool(initTool, {}, ctx);
    assert.match(componentText(renderCall(initTool, { projectName: "X" })), /docgraph_init/);
    assert.match(componentText(renderResult(initTool, result)), /Initialized/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("before_agent_start injects minimal context only", async () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    const { pi, events } = mockPi();
    registerEvents(pi);
    const handler = events.find((e) => e.event === "before_agent_start")!.handler;
    const { ctx } = makeCtx({ cwd });

    const uninit = (await handler({ systemPrompt: "BASE" }, ctx)) as { systemPrompt: string };
    assert.ok(uninit.systemPrompt.startsWith("BASE"));
    assert.match(uninit.systemPrompt, /Run docgraph_init/);
    assert.doesNotMatch(uninit.systemPrompt, /## Docgraph/);

    // Initialize then re-run injection.
    const all = mockPi();
    defaultExport(all.pi);
    await runTool(all.tools.find((t) => t.name === "docgraph_init")!, {}, ctx);
    const initialized = (await handler({ systemPrompt: "BASE" }, ctx)) as { systemPrompt: string };
    assert.ok(initialized.systemPrompt.includes(INITIALIZED_INJECTION));
    assert.ok(estimateTokens(INITIALIZED_INJECTION) < 60);
    assert.match(initialized.systemPrompt, /Never trust documentation over source code/);
    assert.doesNotMatch(initialized.systemPrompt, /ticket|kanban|roadmap/i);
  } finally {
    cleanupTemp(cwd);
  }
});

test("session_start and slash commands report status concisely", async () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    const { pi, events } = mockPi();
    registerEvents(pi);
    const sessionHandler = events.find((e) => e.event === "session_start")!.handler;
    const { ctx, statusCalls } = makeCtx({ cwd });
    await sessionHandler({}, ctx);
    assert.deepEqual(statusCalls[0], { key: "docgraph", text: "Docgraph: not initialized" });

    const cmdPi = mockPi();
    registerAllCommands(cmdPi.pi);
    const cmd = (name: string) => cmdPi.commands.find((c) => c.name === name)!;
    const initCtx = makeCtx({ cwd });
    await cmd("docgraph:init").handler("", initCtx.ctx);
    assert.match(initCtx.notifyCalls.at(-1)!.message, /Initialized/);
    await cmd("docgraph:status").handler("", initCtx.ctx);
    assert.match(initCtx.notifyCalls.at(-1)!.message, /DOCGRAPH STATUS/);
    await cmd("docgraph:index").handler("", initCtx.ctx);
    assert.match(initCtx.notifyCalls.at(-1)!.message, /INDEXED/);
    await cmd("docgraph:sync").handler("", initCtx.ctx);
    assert.match(initCtx.notifyCalls.at(-1)!.message, /SYNCED/);
  } finally {
    cleanupTemp(cwd);
  }
});
