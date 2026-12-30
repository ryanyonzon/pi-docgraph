import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

import { buildContext } from "../src/context.ts";
import { loadConfig, resolveBudgetMode } from "../src/config.ts";
import { initService } from "../src/init.ts";
import { readDocument } from "../src/read.ts";
import { estimateTokens, TOKEN_ESTIMATOR } from "../src/tokens.ts";
import {
  cleanupTemp,
  makeTempRepo,
  writeAuthFixture,
  writeFiles,
} from "./helpers.ts";

function setup() {
  const cwd = makeTempRepo();
  writeAuthFixture(cwd);
  initService(cwd);
  return cwd;
}

test("budget metadata reports soft/hard mode, estimates and recoverability", () => {
  const cwd = setup();
  try {
    const soft = readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "summary", budget: 500 });
    assert.equal(soft.budgetMode, "soft");
    assert.equal(soft.budget, 500);
    assert.equal(soft.estimatedTokens, estimateTokens(soft.text));
    assert.equal(soft.budgetReport.requestedBudget, 500);
    assert.equal(soft.budgetReport.estimatedTokens, soft.estimatedTokens);
    assert.equal(soft.budgetReport.estimator, TOKEN_ESTIMATOR);
    assert.match(soft.budgetReport.estimator, /estimate/i);
    assert.equal(soft.budgetReport.overBudget, soft.estimatedTokens > 500);
    assert.equal(soft.budgetReport.contentPreserved, soft.contentPreserved);
    assert.equal("actualTokens" in soft.budgetReport, false);

    const hard = readDocument(cwd, {
      path: "docs/OVERVIEW.md",
      mode: "summary",
      budget: 500,
      budgetMode: "hard",
    });
    assert.equal(hard.budgetMode, "hard");
    assert.equal(hard.budgetReport.budgetMode, "hard");
    assert.ok(hard.estimatedTokens <= 500);
  } finally {
    cleanupTemp(cwd);
  }
});

test("config chooses default budget mode and invalid modes fall back to soft", () => {
  const cwd = setup();
  try {
    assert.equal(loadConfig(cwd).context.budgetMode, "soft");
    assert.equal(resolveBudgetMode(loadConfig(cwd)), "soft");
    assert.equal(resolveBudgetMode(loadConfig(cwd), "hard"), "hard");
    assert.equal(resolveBudgetMode(loadConfig(cwd), "other"), "soft");

    writeFiles(cwd, {
      ".docgraph/config.json": JSON.stringify({
        version: 1,
        context: { defaultBudget: 1200, maximumBudget: 4000, budgetMode: "hard" },
        exclude: [],
        indexing: { maxAnalysisBytes: 512_000 },
      }),
    });
    const config = loadConfig(cwd);
    assert.equal(config.context.budgetMode, "hard");
    const result = buildContext(cwd, { query: "authentication", budget: 120 });
    assert.equal(result.budgetMode, "hard");
    assert.ok(result.estimatedTokens <= 120);
  } finally {
    cleanupTemp(cwd);
  }
});

test("soft sections and full reads preserve complete technical content over target budget", () => {
  const cwd = setup();
  try {
    const longDoc = `# Long\n\n## Section\n\n${"line of exact detail\n".repeat(200)}`;
    writeFiles(cwd, { "docs/LONG.md": longDoc });
    initService(cwd);

    const section = readDocument(cwd, {
      path: "docs/LONG.md",
      mode: "section",
      section: "Section",
      budget: 50,
      budgetMode: "soft",
    });
    assert.match(section.text, /line of exact detail/);
    assert.match(section.text, /budgetMode=soft/);
    assert.equal(section.contentPreserved, true);
    assert.equal(section.overBudget, true);
    assert.equal(section.truncated, false);
    assert.equal(section.recoverable, true);

    const full = readDocument(cwd, {
      path: "docs/LONG.md",
      mode: "full",
      budget: 50,
      budgetMode: "soft",
    });
    assert.equal(full.text, longDoc);
    assert.equal(full.contentPreserved, true);
    assert.equal(full.overBudget, true);
    assert.equal(full.truncated, false);
  } finally {
    cleanupTemp(cwd);
  }
});

test("hard sections and full reads stay within budget and expose recovery", () => {
  const cwd = setup();
  try {
    const longDoc = `# Long\n\n## Section\n\n${"line of exact detail\n".repeat(200)}`;
    writeFiles(cwd, { "docs/LONG.md": longDoc });
    initService(cwd);

    const hardSection = readDocument(cwd, {
      path: "docs/LONG.md",
      mode: "section",
      section: "Section",
      budget: 80,
      budgetMode: "hard",
    });
    assert.equal(hardSection.budgetMode, "hard");
    assert.ok(hardSection.estimatedTokens <= 80);
    assert.equal(hardSection.truncated, true);
    assert.equal(hardSection.contentPreserved, false);
    assert.equal(hardSection.recoverable, true);
    assert.ok(hardSection.omittedChars > 0);
    assert.match(hardSection.text, /omitted/i);
    assert.match(hardSection.text, /mode="section"/);
    assert.match(hardSection.text, /budgetMode="soft"/);
    assert.equal(hardSection.budgetReport.overBudget, false);

    const hardFull = readDocument(cwd, {
      path: "docs/LONG.md",
      mode: "full",
      budget: 60,
      budgetMode: "hard",
    });
    assert.ok(hardFull.estimatedTokens <= 60);
    assert.equal(hardFull.truncated, true);
    assert.notEqual(hardFull.text, longDoc);
    assert.equal(hardFull.contentPreserved, false);
    assert.equal(hardFull.recoverable, true);
    assert.match(hardFull.text, /mode="full"/);
    assert.match(hardFull.text, /budgetMode="soft"/);

    // Full recovery remains exact and complete with soft/default semantics.
    const recovered = readDocument(cwd, {
      path: "docs/LONG.md",
      mode: "full",
      budget: 60,
      budgetMode: "soft",
    });
    assert.equal(recovered.text, readFileSync(`${cwd}/docs/LONG.md`, "utf-8"));
  } finally {
    cleanupTemp(cwd);
  }
});

test("hard headings, summary and relevant modes account for headers and omission notices", () => {
  const cwd = setup();
  try {
    for (const budget of [40, 80, 120]) {
      const headings = readDocument(cwd, {
        path: "docs/OVERVIEW.md",
        mode: "headings",
        budget,
        budgetMode: "hard",
      });
      assert.ok(headings.estimatedTokens <= budget, `headings ${budget}`);
      const summary = readDocument(cwd, {
        path: "docs/OVERVIEW.md",
        mode: "summary",
        budget,
        budgetMode: "hard",
      });
      assert.ok(summary.estimatedTokens <= budget, `summary ${budget}`);
      const relevant = readDocument(cwd, {
        path: "docs/OVERVIEW.md",
        mode: "relevant",
        query: "authentication models",
        budget,
        budgetMode: "hard",
      });
      assert.ok(relevant.estimatedTokens <= budget, `relevant ${budget}`);
      assert.equal(relevant.recoverable, true);
      assert.equal(relevant.budgetReport.estimatedTokens, relevant.estimatedTokens);
    }
  } finally {
    cleanupTemp(cwd);
  }
});

test("context hard budget is a strict maximum with omitted-content and recovery reporting", () => {
  const cwd = setup();
  try {
    const full = buildContext(cwd, { query: "authentication", budget: 4000, budgetMode: "soft" });
    assert.equal(full.budgetMode, "soft");
    assert.equal(full.contentPreserved, full.omitted === 0 && full.omittedChars === 0 && !full.truncated);
    assert.equal(full.budgetReport.overBudget, full.estimatedTokens > 4000);

    for (const budget of [60, 120, 180]) {
      const hard = buildContext(cwd, {
        query: "authentication",
        budget,
        budgetMode: "hard",
      });
      assert.ok(hard.estimatedTokens <= budget, `hard context ${budget}`);
      assert.equal(hard.budgetMode, "hard");
      assert.equal(hard.budgetReport.overBudget, false);
      assert.equal(hard.budgetReport.estimatedTokens, hard.estimatedTokens);
      assert.equal(hard.recoverable, true);
      if (hard.omitted > 0) assert.match(hard.text, /Omitted \d+ lower-ranked item/);
    }

    const empty = buildContext(cwd, { query: "zzzznonexistent", budget: 100, budgetMode: "hard" });
    assert.ok(empty.estimatedTokens <= 100);
    assert.equal(empty.budgetMode, "hard");
    assert.equal(empty.budgetReport.requestedBudget, 100);
    assert.equal(empty.omitted, 0);
  } finally {
    cleanupTemp(cwd);
  }
});

test("context hard mode keeps the most relevant complete result when only one fits", () => {
  const cwd = setup();
  try {
    const result = buildContext(cwd, {
      query: "AuthService",
      budget: 120,
      budgetMode: "hard",
    });
    assert.ok(result.estimatedTokens <= 120);
    if (result.matches.length > 0) {
      assert.equal(result.matches[0]!.file, "src/auth/auth.service.ts");
    } else {
      assert.equal(result.contentPreserved, false);
      assert.equal(result.recoverable, true);
    }
  } finally {
    cleanupTemp(cwd);
  }
});

// ── Hardening regression tests (PRIORITY 3) ───────────────────────────

import defaultExport from "../src/index.ts";
import { extractSectionBlocks, findSection } from "../src/markdown.ts";
import { fitTextToBudget } from "../src/tokens.ts";
import {
  makeCtx,
  mockPi,
  runTool,
  toolText,
} from "./helpers.ts";

test("fitTextToBudget never returns full text for zero or negative budgets", () => {
  const text = "line of content\n".repeat(50);
  for (const budget of [0, -1, -100]) {
    const fitted = fitTextToBudget(text, budget, "Use a larger budget.");
    assert.equal(fitted.text, "", `budget ${budget}`);
    assert.equal(fitted.estimatedTokens, 0, `budget ${budget}`);
    assert.equal(fitted.truncated, true, `budget ${budget}`);
    assert.equal(fitted.omittedChars, text.length, `budget ${budget}`);
  }
});

test("hard-mode read error and fallback responses respect the final budget", () => {
  const cwd = setup();
  try {
    const cases = [
      readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "section", budget: 5, budgetMode: "hard" }),
      readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "nope", budget: 5, budgetMode: "hard" }),
      readDocument(cwd, { path: `docs/${"x".repeat(400)}.md`, mode: "full", budget: 5, budgetMode: "hard" }),
      readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "relevant", query: "nope", budget: 5, budgetMode: "hard" }),
    ];
    for (const res of cases) {
      assert.ok(res.error, "expected an error response");
      assert.equal(res.estimatedTokens, estimateTokens(res.text));
      assert.ok(
        res.estimatedTokens <= res.requestedBudget,
        `${res.error}: ${res.estimatedTokens} > ${res.requestedBudget}`,
      );
      assert.equal(res.overBudget, false);
      assert.equal(res.budgetReport.overBudget, false);
      assert.equal(res.truncated, true);
      assert.equal(res.contentPreserved, false);
      assert.equal(res.recoverable, true);
      assert.equal(typeof res.budgetReport.recovery, "string");
    }
  } finally {
    cleanupTemp(cwd);
  }
});

test("context empty queries and empty retrieval report accurate budget metadata", () => {
  const cwd = setup();
  try {
    const softEmpty = buildContext(cwd, {
      query: "zzzznonexistent",
      budget: 1000,
      budgetMode: "soft",
    });
    assert.equal(softEmpty.omitted, 0);
    assert.equal(softEmpty.omittedChars, 0);
    assert.equal(softEmpty.truncated, false);
    assert.equal(softEmpty.contentPreserved, true);
    assert.equal(softEmpty.overBudget, false);
    assert.equal(softEmpty.recoverable, false);

    const softOver = buildContext(cwd, {
      query: "zzzznonexistent",
      budget: 10,
      budgetMode: "soft",
    });
    assert.equal(softOver.omitted, 0);
    assert.equal(softOver.truncated, false);
    assert.equal(softOver.contentPreserved, true);
    assert.equal(softOver.overBudget, true);
    assert.equal(softOver.recoverable, true);
    assert.equal(typeof softOver.budgetReport.recovery, "string");

    const hardEmpty = buildContext(cwd, {
      query: "zzzznonexistent",
      budget: 10,
      budgetMode: "hard",
    });
    assert.ok(hardEmpty.estimatedTokens <= 10);
    assert.equal(hardEmpty.omitted, 0);
    assert.equal(hardEmpty.omittedChars, 0);
    assert.equal(hardEmpty.truncated, true);
    assert.equal(hardEmpty.contentPreserved, false);
    assert.equal(hardEmpty.recoverable, true);
    assert.equal(typeof hardEmpty.budgetReport.recovery, "string");

    const softEmptyQuery = buildContext(cwd, {
      query: "   ",
      budget: 10,
      budgetMode: "soft",
    });
    assert.equal(softEmptyQuery.overBudget, true);
    assert.equal(softEmptyQuery.recoverable, true);
    assert.equal(typeof softEmptyQuery.budgetReport.recovery, "string");

    const hardEmptyQuery = buildContext(cwd, {
      query: "   ",
      budget: 10,
      budgetMode: "hard",
    });
    assert.ok(hardEmptyQuery.estimatedTokens <= 10);
    assert.equal(hardEmptyQuery.truncated, true);
    assert.equal(hardEmptyQuery.contentPreserved, false);
    assert.equal(hardEmptyQuery.recoverable, true);
    assert.equal(hardEmptyQuery.omittedChars, 0);
  } finally {
    cleanupTemp(cwd);
  }
});

test("context omission counts equal actual missing candidates at full and tight budgets", () => {
  const cwd = makeTempRepo();
  try {
    const suffix = "x".repeat(200);
    writeFiles(cwd, {
      "README.md": "# Test\n\nSimple docs.\n",
      "AGENTS.md": "# Agents\n\nSimple docs.\n",
      "docs/OVERVIEW.md": "# Overview\n\nSimple docs.\n",
      [`src/widget-${suffix}-a.ts`]: "export default 1;\n",
      [`src/widget-${suffix}-b.ts`]: "export default 2;\n",
      [`src/widget-${suffix}-c.ts`]: "export default 3;\n",
    });
    initService(cwd);

    const full = buildContext(cwd, { query: "widget", budget: 4000, budgetMode: "soft" });
    assert.equal(full.matches.length, 3);
    assert.equal(full.omitted, 0);
    assert.equal(full.truncated, false);
    assert.equal(full.contentPreserved, true);

    let sawTwo = false;
    let sawOne = false;
    for (let budget = 1; budget <= 200; budget += 2) {
      const hard = buildContext(cwd, { query: "widget", budget, budgetMode: "hard" });
      assert.ok(hard.estimatedTokens <= budget, `budget ${budget}`);
      const shown = hard.matches.length;
      // Only file match candidates exist in this fixture.
      assert.equal(hard.omitted, 3 - shown, `budget ${budget}, shown ${shown}`);
      if (shown === 2) sawTwo = true;
      if (shown === 1) sawOne = true;
    }
    assert.ok(sawTwo, "expected a hard budget that keeps two of three matches");
    assert.ok(sawOne, "expected a hard budget that keeps one of three matches");
  } finally {
    cleanupTemp(cwd);
  }
});

test("omittedChars counts omitted source content, not generated framing", () => {
  const cwd = setup();
  try {
    const sectionBody = `## Section\n\n${"line of exact detail\n".repeat(200)}`;
    const longDoc = `# Long\n\n${sectionBody}\n`;
    writeFiles(cwd, { "docs/LONG.md": longDoc });
    initService(cwd);

    const block = findSection(longDoc, "Section");
    assert.ok(block);
    const tiny = readDocument(cwd, {
      path: "docs/LONG.md",
      mode: "section",
      section: "Section",
      budget: 5,
      budgetMode: "hard",
    });
    assert.ok(tiny.estimatedTokens <= 5);
    assert.equal(tiny.truncated, true);
    assert.equal(tiny.omittedChars, block.content.length);

    const mid = readDocument(cwd, {
      path: "docs/LONG.md",
      mode: "section",
      section: "Section",
      budget: 120,
      budgetMode: "hard",
    });
    assert.ok(mid.estimatedTokens <= 120);
    assert.equal(mid.truncated, true);
    const marker = mid.text.match(/(\d+) chars omitted/);
    assert.ok(marker, "expected an omission marker with a character count");
    assert.equal(Number(marker[1]), mid.omittedChars);
    assert.ok(mid.omittedChars <= block.content.length);

    // Relevant mode: multiple omitted sections must report their omitted source chars.
    const relevantDoc = [
      "## Alpha",
      "",
      `alpha word ${"a".repeat(120)}`,
      "",
      "## Beta",
      "",
      `beta word ${"b".repeat(500)}`,
      "",
      "## Gamma",
      "",
      `gamma word ${"c".repeat(500)}`,
      "",
    ].join("\n");
    writeFiles(cwd, { "docs/RELEVANT.md": relevantDoc });
    initService(cwd);
    const blocks = extractSectionBlocks(relevantDoc);
    const relevant = readDocument(cwd, {
      path: "docs/RELEVANT.md",
      mode: "relevant",
      query: "word",
      budget: 160,
      budgetMode: "hard",
    });
    assert.ok(relevant.estimatedTokens <= 160);
    assert.match(relevant.text, /## Alpha/);
    assert.doesNotMatch(relevant.text, /## Beta/);
    assert.equal(relevant.omitted, 2);
    assert.equal(relevant.omittedChars, blocks[1]!.content.length + blocks[2]!.content.length);
    assert.equal(relevant.truncated, true);
    assert.equal(relevant.contentPreserved, false);

    // Headings mode: omitted heading source chars are counted.
    const manyHeadings = `# H\n\n${Array.from({ length: 60 }, (_, i) => `## Heading ${i} ${"x".repeat(20)}\n\nbody ${i}`).join("\n\n")}\n`;
    writeFiles(cwd, { "docs/HEADINGS.md": manyHeadings });
    initService(cwd);
    const headings = readDocument(cwd, {
      path: "docs/HEADINGS.md",
      mode: "headings",
      budget: 60,
      budgetMode: "hard",
    });
    assert.ok(headings.estimatedTokens <= 60);
    assert.ok(headings.omitted > 0);
    assert.ok(headings.omittedChars > 0);
    assert.equal(headings.contentPreserved, false);
  } finally {
    cleanupTemp(cwd);
  }
});

test("hard-mode final response accounting holds across all modes and budgets", () => {
  const cwd = setup();
  try {
    for (const budget of [1, 2, 3, 5, 10, 20, 40, 80, 120, 250]) {
      const responses = [
        readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "headings", budget, budgetMode: "hard" }),
        readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "summary", budget, budgetMode: "hard" }),
        readDocument(cwd, {
          path: "docs/OVERVIEW.md",
          mode: "section",
          section: "Authentication",
          budget,
          budgetMode: "hard",
        }),
        readDocument(cwd, {
          path: "docs/OVERVIEW.md",
          mode: "relevant",
          query: "authentication models",
          budget,
          budgetMode: "hard",
        }),
        readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "full", budget, budgetMode: "hard" }),
        buildContext(cwd, { query: "authentication", budget, budgetMode: "hard" }),
      ];
      for (const res of responses) {
        assert.equal(res.estimatedTokens, estimateTokens(res.text), `budget ${budget}`);
        assert.ok(res.estimatedTokens <= budget, `budget ${budget}: ${res.estimatedTokens}`);
        assert.equal(res.overBudget, false, `budget ${budget}`);
        assert.equal(res.budgetReport.requestedBudget, budget);
        assert.equal(res.budgetReport.estimatedTokens, res.estimatedTokens);
        assert.equal(res.budgetReport.overBudget, false);
        assert.equal(res.budgetReport.estimator, TOKEN_ESTIMATOR);
        if (res.truncated) assert.equal(res.contentPreserved, false);
        if (res.omitted > 0 || res.omittedChars > 0) assert.equal(res.contentPreserved, false);
        if (res.recoverable) {
          assert.equal(typeof res.budgetReport.recovery, "string", `budget ${budget}`);
        }
      }
    }
  } finally {
    cleanupTemp(cwd);
  }
});

test("tool fallback responses and tool details satisfy hard budgets", async () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    const { pi, tools } = mockPi();
    defaultExport(pi);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    const { ctx } = makeCtx({ cwd });

    // Uninitialized fallback under a tiny hard budget.
    for (const name of ["docgraph_context", "docgraph_read"]) {
      const params = name === "docgraph_context"
        ? { query: "authentication", budget: 2, budgetMode: "hard" }
        : { path: "docs/OVERVIEW.md", mode: "full", budget: 2, budgetMode: "hard" };
      const res = await runTool(byName[name]!, params, ctx);
      const text = toolText(res);
      assert.ok(estimateTokens(text) <= 2, `${name} uninitialized overflow: ${estimateTokens(text)}`);
      const details = res.details as {
        estimatedTokens: number;
        requestedBudget: number;
        overBudget: boolean;
        budgetMode: string;
      };
      assert.equal(details.estimatedTokens, estimateTokens(text));
      assert.equal(details.requestedBudget, 2);
      assert.equal(details.overBudget, false);
      assert.equal(details.budgetMode, "hard");
    }

    await runTool(byName["docgraph_init"]!, {}, ctx);
    for (const name of ["docgraph_context", "docgraph_read"]) {
      const params = name === "docgraph_context"
        ? { query: "authentication", budget: 25, budgetMode: "hard" }
        : { path: "docs/OVERVIEW.md", mode: "full", budget: 25, budgetMode: "hard" };
      const res = await runTool(byName[name]!, params, ctx);
      const text = toolText(res);
      const details = res.details as {
        estimatedTokens: number;
        requestedBudget: number;
        overBudget: boolean;
        budgetReport: { estimatedTokens: number };
      };
      assert.equal(details.estimatedTokens, estimateTokens(text));
      assert.ok(estimateTokens(text) <= 25, `${name} overflow: ${estimateTokens(text)}`);
      assert.equal(details.overBudget, false);
      assert.equal(details.budgetReport.estimatedTokens, estimateTokens(text));
    }
  } finally {
    cleanupTemp(cwd);
  }
});

test("budget configuration fallback, override precedence and malformed values are safe", () => {
  const cwd = setup();
  try {
    // Request-level mode overrides configured mode.
    writeFiles(cwd, {
      ".docgraph/config.json": JSON.stringify({
        version: 1,
        context: { defaultBudget: 300, maximumBudget: 600, budgetMode: "hard" },
        exclude: [],
        indexing: { maxAnalysisBytes: 512_000 },
      }),
    });
    const fromConfigHard = readDocument(cwd, { path: "docs/OVERVIEW.md", mode: "full" });
    assert.equal(fromConfigHard.budgetMode, "hard");
    assert.equal(fromConfigHard.requestedBudget, 300);
    const requestedSoft = readDocument(cwd, {
      path: "docs/OVERVIEW.md",
      mode: "full",
      budgetMode: "soft",
      budget: 300,
    });
    assert.equal(requestedSoft.budgetMode, "soft");
    const requestedHard = buildContext(cwd, {
      query: "authentication",
      budgetMode: "hard",
      budget: 999999,
    });
    assert.equal(requestedHard.budgetMode, "hard");
    assert.equal(requestedHard.requestedBudget, 600);
    assert.ok(requestedHard.estimatedTokens <= 600);

    // Non-positive, non-finite, fractional and invalid-typed budgets are normalized.
    for (const badBudget of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, "abc" as unknown as number]) {
      const res = readDocument(cwd, {
        path: "docs/OVERVIEW.md",
        mode: "summary",
        budget: badBudget,
        budgetMode: "hard",
      });
      assert.equal(res.requestedBudget, 300, `budget ${String(badBudget)}`);
      assert.ok(res.estimatedTokens <= 300);
    }
    const fraction = readDocument(cwd, {
      path: "docs/OVERVIEW.md",
      mode: "summary",
      budget: 0.5,
      budgetMode: "hard",
    });
    assert.equal(fraction.requestedBudget, 1);
    assert.ok(fraction.estimatedTokens <= 1);

    // Invalid configured values fall back safely and malformed config uses defaults.
    writeFiles(cwd, {
      ".docgraph/config.json": JSON.stringify({
        version: 1,
        context: { defaultBudget: -10, maximumBudget: 0, budgetMode: "strict" },
        exclude: [],
        indexing: { maxAnalysisBytes: -1 },
      }),
    });
    const invalid = loadConfig(cwd);
    assert.equal(invalid.context.defaultBudget, 1200);
    assert.equal(invalid.context.maximumBudget, 4000);
    assert.equal(invalid.context.budgetMode, "soft");
    assert.equal(invalid.indexing.maxAnalysisBytes, 512_000);

    writeFiles(cwd, { ".docgraph/config.json": "{not json" });
    const malformed = loadConfig(cwd);
    assert.equal(malformed.context.budgetMode, "soft");
    assert.equal(malformed.context.defaultBudget, 1200);
  } finally {
    cleanupTemp(cwd);
  }
});

test("context tie-breaking is deterministic and keeps the higher-ranked path", () => {
  const cwd = makeTempRepo();
  try {
    const suffix = "y".repeat(200);
    const aPath = `src/a-widget-${suffix}.ts`;
    const bPath = `src/b-widget-${suffix}.ts`;
    writeFiles(cwd, {
      "README.md": "# Test\n\nSimple docs.\n",
      "AGENTS.md": "# Agents\n\nSimple docs.\n",
      "docs/OVERVIEW.md": "# Overview\n\nSimple docs.\n",
      [aPath]: "export default 1;\n",
      [bPath]: "export default 2;\n",
    });
    initService(cwd);

    let sawOne = false;
    for (let budget = 1; budget <= 200; budget += 2) {
      const first = buildContext(cwd, { query: "widget", budget, budgetMode: "hard" });
      const second = buildContext(cwd, { query: "widget", budget, budgetMode: "hard" });
      assert.equal(first.text, second.text);
      assert.deepEqual(first.matches, second.matches);
      if (first.matches.length === 1) {
        sawOne = true;
        assert.equal(first.matches[0]!.file, aPath);
        assert.equal(first.omitted, 1);
      }
    }
    assert.ok(sawOne, "expected a budget retaining exactly one tied match");
  } finally {
    cleanupTemp(cwd);
  }
});

test("recovery instructions work with existing progressive read modes", () => {
  const cwd = setup();
  try {
    const longDoc = `# Long\n\n## Section\n\n${"line of exact detail\n".repeat(120)}`;
    writeFiles(cwd, { "docs/LONG.md": longDoc });
    initService(cwd);

    const hardFull = readDocument(cwd, {
      path: "docs/LONG.md",
      mode: "full",
      budget: 40,
      budgetMode: "hard",
    });
    assert.equal(hardFull.contentPreserved, false);
    assert.equal(hardFull.recoverable, true);
    assert.match(hardFull.budgetReport.recovery ?? "", /mode="full"/);
    assert.match(hardFull.budgetReport.recovery ?? "", /budgetMode="soft"/);
    const recoveredFull = readDocument(cwd, {
      path: "docs/LONG.md",
      mode: "full",
      budget: 40,
      budgetMode: "soft",
    });
    assert.equal(recoveredFull.text, longDoc);

    const headings = readDocument(cwd, {
      path: "docs/LONG.md",
      mode: "headings",
      budget: 100,
      budgetMode: "hard",
    });
    const slug = headings.text.match(/slug: ([a-z0-9-]+)/)?.[1];
    assert.ok(slug);
    const recoveredSection = readDocument(cwd, {
      path: "docs/LONG.md",
      mode: "section",
      section: slug,
      budget: 40,
      budgetMode: "soft",
    });
    assert.equal(recoveredSection.contentPreserved, true);
    assert.match(recoveredSection.text, /line of exact detail/);

    const relevant = readDocument(cwd, {
      path: "docs/LONG.md",
      mode: "relevant",
      query: "detail",
      budget: 40,
      budgetMode: "hard",
    });
    assert.equal(relevant.truncated, true);
    assert.equal(relevant.recoverable, true);
    assert.match(relevant.budgetReport.recovery ?? "", /mode="section"|mode="full"/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("estimator and hard mode handle unicode, CJK, long lines and surrogate pairs", () => {
  const cwd = setup();
  try {
    assert.equal(estimateTokens(""), 0);
    assert.equal(estimateTokens("abcd"), 1);
    assert.equal(estimateTokens("abcde"), 2);
    assert.equal(estimateTokens("你好世界"), 1);
    assert.equal(estimateTokens("😀".repeat(10)), 5);

    const emojiLine = `# Emoji\n\n${"😀你好世界".repeat(200)}\n`;
    writeFiles(cwd, { "docs/UNICODE.md": emojiLine });
    initService(cwd);

    for (const budget of [1, 5, 11, 40, 120]) {
      const full = readDocument(cwd, {
        path: "docs/UNICODE.md",
        mode: "full",
        budget,
        budgetMode: "hard",
      });
      assert.ok(full.estimatedTokens <= budget, `unicode budget ${budget}`);
      assert.equal(full.estimatedTokens, estimateTokens(full.text));
      // No lone surrogate halves in the returned response.
      assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(full.text), false);
    }

    const singleLine = `# One\n\n${"dense_symbol->value;".repeat(1000)}`;
    writeFiles(cwd, { "docs/LINE.md": singleLine });
    initService(cwd);
    const longLine = readDocument(cwd, {
      path: "docs/LINE.md",
      mode: "full",
      budget: 80,
      budgetMode: "hard",
    });
    assert.ok(longLine.estimatedTokens <= 80);
    assert.equal(longLine.truncated, true);
    assert.equal(longLine.contentPreserved, false);
    assert.ok(longLine.omittedChars > 0);
    assert.match(longLine.text, /omitted/i);
  } finally {
    cleanupTemp(cwd);
  }
});

test("large metadata and long paths stay bounded in summary and section hard modes", () => {
  const cwd = setup();
  try {
    const longPath = `docs/${"deep-".repeat(30)}LARGE.md`;
    const hugePurpose = "purpose detail ".repeat(300);
    const doc = `# Large\n\n> **Purpose:** ${hugePurpose}\n>\n> **Audience:** AI\n>\n> **Source of Truth:** Codebase\n>\n> **Last Updated:** 2026-12-30\n\n## Section\n\n${"section body text\n".repeat(100)}`;
    writeFiles(cwd, { [longPath]: doc });
    initService(cwd);

    const summary = readDocument(cwd, {
      path: longPath,
      mode: "summary",
      budget: 60,
      budgetMode: "hard",
    });
    assert.ok(summary.estimatedTokens <= 60);
    assert.equal(summary.truncated, true);
    assert.equal(summary.contentPreserved, false);
    assert.equal(summary.overBudget, false);

    const section = readDocument(cwd, {
      path: longPath,
      mode: "section",
      section: "Section",
      budget: 60,
      budgetMode: "hard",
    });
    assert.ok(section.estimatedTokens <= 60);
    assert.equal(section.truncated, true);
    assert.equal(section.contentPreserved, false);
    const block = findSection(doc, "Section")!;
    assert.ok(section.omittedChars <= block.content.length);

    const missing = readDocument(cwd, {
      path: `docs/${"missing-".repeat(35)}NOPE.md`,
      mode: "full",
      budget: 8,
      budgetMode: "hard",
    });
    assert.equal(missing.error, "not_found");
    assert.ok(missing.estimatedTokens <= 8);
    assert.equal(missing.contentPreserved, false);
  } finally {
    cleanupTemp(cwd);
  }
});

test("soft relevant mode truncates oversized first section within target and reports it", () => {
  const cwd = setup();
  try {
    const doc = `## Section\n\n${"detail word line\n".repeat(150)}`;
    writeFiles(cwd, { "docs/SOFT.md": doc });
    initService(cwd);
    const soft = readDocument(cwd, {
      path: "docs/SOFT.md",
      mode: "relevant",
      query: "detail",
      budget: 60,
      budgetMode: "soft",
    });
    assert.ok(soft.estimatedTokens <= 60);
    assert.equal(soft.budgetMode, "soft");
    assert.equal(soft.overBudget, false);
    assert.equal(soft.truncated, true);
    assert.equal(soft.contentPreserved, false);
    assert.equal(soft.recoverable, true);
    assert.match(soft.text, /omitted/i);
  } finally {
    cleanupTemp(cwd);
  }
});
