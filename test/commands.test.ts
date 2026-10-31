/**
 * Slash commands (/docgraph:init, /docgraph:sync, /docgraph:tickets, /docgraph:graph):
 * registration, initialization gating, and notification behavior for both
 * initialized and uninitialized repositories.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { registerAllCommands } from "../src/commands/index.ts";
import { writeTicket } from "../src/utils.ts";
import { mockPi, makeTempRepo, cleanupTemp, makeCtx, sampleTicket } from "./helpers.ts";

const COMMAND_NAMES = ["docgraph:tickets", "docgraph:init", "docgraph:sync", "docgraph:graph"];

function registeredCommands() {
  const { pi, commands } = mockPi();
  registerAllCommands(pi);
  return commands;
}

function findCommand(commands: ReturnType<typeof registeredCommands>, name: string) {
  const cmd = commands.find((c) => c.name === name);
  assert.ok(cmd, `command ${name} should be registered`);
  return cmd!;
}

test("registerAllCommands registers all four slash commands with descriptions", () => {
  const commands = registeredCommands();
  assert.deepEqual(
    commands.map((c) => c.name).sort(),
    [...COMMAND_NAMES].sort(),
  );
  for (const cmd of commands) {
    assert.ok(cmd.description && cmd.description.length > 0, `${cmd.name} needs a description`);
    assert.equal(typeof cmd.handler, "function", `${cmd.name} needs a handler`);
  }
});

test("/docgraph:tickets warns when docgraph is not initialized", async () => {
  const cwd = makeTempRepo();
  try {
    const { ctx, notifyCalls } = makeCtx({ cwd });
    await findCommand(registeredCommands(), "docgraph:tickets").handler({}, ctx);
    assert.equal(notifyCalls.length, 1);
    assert.equal(notifyCalls[0]!.type, "warning");
    assert.match(notifyCalls[0]!.message, /not initialized/i);
  } finally {
    cleanupTemp(cwd);
  }
});

test("/docgraph:tickets announces an empty board", async () => {
  const cwd = makeTempRepo();
  try {
    const { ctx, notifyCalls } = makeCtx({ cwd, state: { initialized: true, schemaVersion: 1 } });
    await findCommand(registeredCommands(), "docgraph:tickets").handler({}, ctx);
    assert.equal(notifyCalls.length, 1);
    assert.equal(notifyCalls[0]!.type, "info");
    assert.match(notifyCalls[0]!.message, /No tickets yet\. Ask the agent to create one!/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("/docgraph:tickets renders a grouped board when tickets exist", async () => {
  const cwd = makeTempRepo();
  try {
    writeTicket(sampleTicket({ id: "001", title: "Dark mode", status: "in-progress" }), cwd);
    writeTicket(sampleTicket({ id: "002", title: "Housekeeping", priority: "P3" }), cwd);

    const { ctx, notifyCalls } = makeCtx({ cwd, state: { initialized: true, schemaVersion: 1 } });
    await findCommand(registeredCommands(), "docgraph:tickets").handler({}, ctx);

    assert.equal(notifyCalls.length, 1);
    const message = notifyCalls[0]!.message;
    assert.match(message, /--- Ticket Board \(2 total\) ---/);
    // Empty sections are omitted entirely: no completed tickets here, so no
    // DONE section, and nothing awaits review, so no REVIEW section.
    assert.doesNotMatch(message, /\[DONE\]/);
    assert.match(message, /\[BACKLOG\]/);
    // Tickets that are not done or awaiting review belong under BACKLOG, with
    // their finer-grained status preserved on the line.
    assert.match(message, /T-001 P2 Dark mode \(in-progress\)/);
    assert.match(message, /T-002 P3 Housekeeping/);
    assert.doesNotMatch(message, /\[IN-PROGRESS\]/);
    assert.doesNotMatch(message, /\[REVIEW\]/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("/docgraph:tickets orders sections DONE, BACKLOG, REVIEW", async () => {
  const cwd = makeTempRepo();
  try {
    writeTicket(sampleTicket({ id: "001", title: "Shipped", status: "done" }), cwd);
    writeTicket(sampleTicket({ id: "002", title: "Queued" }), cwd);
    writeTicket(sampleTicket({ id: "003", title: "Needs eyes", status: "review" }), cwd);

    const { ctx, notifyCalls } = makeCtx({ cwd, state: { initialized: true, schemaVersion: 1 } });
    await findCommand(registeredCommands(), "docgraph:tickets").handler({}, ctx);

    const message = notifyCalls[0]!.message;
    const doneAt = message.indexOf("[DONE]");
    const backlogAt = message.indexOf("[BACKLOG]");
    const reviewAt = message.indexOf("[REVIEW]");
    assert.ok(doneAt >= 0, "DONE section should be rendered");
    assert.ok(backlogAt >= 0, "BACKLOG section should be rendered");
    assert.ok(reviewAt >= 0, "REVIEW section should be rendered");
    assert.ok(doneAt < backlogAt, "DONE must come before BACKLOG");
    assert.ok(backlogAt < reviewAt, "BACKLOG must come before REVIEW");
    assert.ok(message.indexOf("T-001 P2 Shipped") < backlogAt, "done ticket belongs in DONE");
    assert.ok(message.indexOf("T-002 P2 Queued") < reviewAt, "backlog ticket belongs in BACKLOG");
    assert.ok(message.indexOf("T-003 P2 Needs eyes") > backlogAt, "review ticket belongs in REVIEW");
  } finally {
    cleanupTemp(cwd);
  }
});

test("/docgraph:tickets keeps REVIEW last regardless of section sizes", async () => {
  const cwd = makeTempRepo();
  try {
    for (const [id, status] of [
      ["001", "review"],
      ["002", "done"],
      ["003", "done"],
      ["004", "done"],
      ["005", "backlog"],
    ] as const) {
      writeTicket(sampleTicket({ id, title: `Ticket ${id}`, status }), cwd);
    }

    const { ctx, notifyCalls } = makeCtx({ cwd, state: { initialized: true, schemaVersion: 1 } });
    await findCommand(registeredCommands(), "docgraph:tickets").handler({}, ctx);

    const message = notifyCalls[0]!.message;
    const sections = message.split("\n").filter((line) => /^\[[A-Z-]+\]$/.test(line));
    assert.deepEqual(sections, ["[DONE]", "[BACKLOG]", "[REVIEW]"]);
    // REVIEW tickets are never merged into DONE or BACKLOG.
    const reviewSection = message.slice(message.indexOf("[REVIEW]"));
    assert.match(reviewSection, /T-001 P2 Ticket 001/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("/docgraph:tickets omits the DONE section when nothing has been completed", async () => {
  const cwd = makeTempRepo();
  try {
    writeTicket(sampleTicket({ id: "001", title: "Queued" }), cwd);

    const { ctx, notifyCalls } = makeCtx({ cwd, state: { initialized: true, schemaVersion: 1 } });
    await findCommand(registeredCommands(), "docgraph:tickets").handler({}, ctx);

    const message = notifyCalls[0]!.message;
    assert.doesNotMatch(message, /\[DONE\]/);
    assert.match(message, /\[BACKLOG\]/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("/docgraph:tickets omits the BACKLOG section when no pending tickets exist", async () => {
  const cwd = makeTempRepo();
  try {
    writeTicket(sampleTicket({ id: "001", title: "Shipped", status: "done" }), cwd);

    const { ctx, notifyCalls } = makeCtx({ cwd, state: { initialized: true, schemaVersion: 1 } });
    await findCommand(registeredCommands(), "docgraph:tickets").handler({}, ctx);

    const message = notifyCalls[0]!.message;
    assert.match(message, /\[DONE\]/);
    // No BACKLOG header and no placeholder content for the omitted section.
    assert.doesNotMatch(message, /\[BACKLOG\]/);
    assert.doesNotMatch(message, /No tickets|None yet|empty/i);
  } finally {
    cleanupTemp(cwd);
  }
});

test("/docgraph:tickets renders only REVIEW when that is all that remains", async () => {
  const cwd = makeTempRepo();
  try {
    writeTicket(sampleTicket({ id: "001", title: "Needs eyes", status: "review" }), cwd);

    const { ctx, notifyCalls } = makeCtx({ cwd, state: { initialized: true, schemaVersion: 1 } });
    await findCommand(registeredCommands(), "docgraph:tickets").handler({}, ctx);

    const message = notifyCalls[0]!.message;
    const sections = message.split("\n").filter((line) => /^\[[A-Z-]+\]$/.test(line));
    assert.deepEqual(sections, ["[REVIEW]"]);
  } finally {
    cleanupTemp(cwd);
  }
});

test("/docgraph:tickets omits the REVIEW section when nothing awaits review", async () => {
  const cwd = makeTempRepo();
  try {
    writeTicket(sampleTicket({ id: "001", title: "Shipped", status: "done" }), cwd);
    writeTicket(sampleTicket({ id: "002", title: "Queued" }), cwd);

    const { ctx, notifyCalls } = makeCtx({ cwd, state: { initialized: true, schemaVersion: 1 } });
    await findCommand(registeredCommands(), "docgraph:tickets").handler({}, ctx);

    const message = notifyCalls[0]!.message;
    assert.ok(message.indexOf("[DONE]") < message.indexOf("[BACKLOG]"));
    assert.doesNotMatch(message, /\[REVIEW\]/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("/docgraph:init announces initialization state", async () => {
  const notInit = makeTempRepo();
  try {
    const { ctx, notifyCalls } = makeCtx({ cwd: notInit });
    await findCommand(registeredCommands(), "docgraph:init").handler({}, ctx);
    assert.equal(notifyCalls[0]!.type, "warning");
    assert.match(notifyCalls[0]!.message, /Docgraph not initialized\. Ask the agent to run the docgraph_init tool\./);
  } finally {
    cleanupTemp(notInit);
  }

  const init = makeTempRepo();
  try {
    const { ctx, notifyCalls } = makeCtx({ cwd: init, state: { initialized: true, schemaVersion: 1 } });
    await findCommand(registeredCommands(), "docgraph:init").handler({}, ctx);
    assert.equal(notifyCalls[0]!.type, "info");
    assert.match(notifyCalls[0]!.message, /Docgraph already initialized\. Use \/docgraph:sync/);
  } finally {
    cleanupTemp(init);
  }
});

test("/docgraph:sync warns when uninitialized and delegates when initialized", async () => {
  const notInit = makeTempRepo();
  try {
    const { ctx, notifyCalls } = makeCtx({ cwd: notInit });
    await findCommand(registeredCommands(), "docgraph:sync").handler({}, ctx);
    assert.equal(notifyCalls[0]!.type, "warning");
  } finally {
    cleanupTemp(notInit);
  }

  const init = makeTempRepo();
  try {
    const { ctx, notifyCalls } = makeCtx({ cwd: init, state: { initialized: true, schemaVersion: 1 } });
    await findCommand(registeredCommands(), "docgraph:sync").handler({}, ctx);
    assert.equal(notifyCalls[0]!.type, "info");
    assert.match(notifyCalls[0]!.message, /Ask the agent to run docgraph_sync/);
  } finally {
    cleanupTemp(init);
  }
});

test("/docgraph:graph is gated on initialization and renders the doc tree", async () => {
  const notInit = makeTempRepo();
  try {
    const { ctx, notifyCalls } = makeCtx({ cwd: notInit });
    await findCommand(registeredCommands(), "docgraph:graph").handler({}, ctx);
    assert.equal(notifyCalls[0]!.type, "warning");
    assert.match(notifyCalls[0]!.message, /not initialized/i);
  } finally {
    cleanupTemp(notInit);
  }

  const init = makeTempRepo();
  try {
    const { ctx, notifyCalls } = makeCtx({ cwd: init, state: { initialized: true, schemaVersion: 1 } });
    await findCommand(registeredCommands(), "docgraph:graph").handler({}, ctx);
    assert.equal(notifyCalls[0]!.type, "info");
    const message = notifyCalls[0]!.message;
    assert.match(message, /Documentation Graph:/);
    assert.match(message, /README\.md ─── Human entry point/);
    assert.match(message, /docs\/tickets\/ ─── Individual tickets/);
  } finally {
    cleanupTemp(init);
  }
});