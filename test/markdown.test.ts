import { test } from "node:test";
import assert from "node:assert/strict";

import {
  canonicalDocPath,
  extractBody,
  findSection,
  parseHeadings,
  parseMarkdownLinks,
  parseMetadata,
  relativeLink,
  renderMetadata,
  validateLinks,
} from "../src/markdown.ts";
import { makeTempRepo, cleanupTemp, writeFiles } from "./helpers.ts";

test("relativeLink and canonicalDocPath resolve file-relative paths", () => {
  assert.equal(relativeLink("docs/OVERVIEW.md", "AGENTS.md"), "../AGENTS.md");
  assert.equal(relativeLink("README.md", "docs/OVERVIEW.md"), "docs/OVERVIEW.md");
  assert.equal(canonicalDocPath("docs/OVERVIEW.md", "../AGENTS.md"), "AGENTS.md");
});

test("parseMetadata parses metadata block including Sources", () => {
  const raw = `# Title

> **Purpose:** Explain auth
>
> **Audience:** Both
>
> **Source of Truth:** Codebase (implementation is authoritative)
>
> **Last Updated:** 2026-01-01
>
> **Depends On:** [AGENTS](../AGENTS.md)
>
> **Referenced By:** [README](../README.md)
>
> **Sources:** src/auth/, src/auth/auth.service.ts#AuthService

Body text
`;
  const meta = parseMetadata(raw, "docs/OVERVIEW.md");
  assert.equal(meta.purpose, "Explain auth");
  assert.equal(meta.audience, "Both");
  assert.deepEqual(meta.dependsOn, ["AGENTS.md"]);
  assert.deepEqual(meta.referencedBy, ["README.md"]);
  assert.deepEqual(meta.sources, ["src/auth/", "src/auth/auth.service.ts#AuthService"]);
  assert.equal(extractBody(raw), "Body text");
});

test("renderMetadata round-trips Sources", () => {
  const raw = renderMetadata(
    {
      purpose: "p",
      audience: "AI",
      sourceOfTruth: "Codebase (implementation is authoritative)",
      lastUpdated: "2026-01-01",
      dependsOn: [],
      referencedBy: [],
      sources: ["src/auth/"],
    },
    "docs/OVERVIEW.md",
  );
  assert.match(raw, /> \*\*Sources:\*\* src\/auth\//);
  assert.deepEqual(parseMetadata(raw, "docs/OVERVIEW.md").sources, ["src/auth/"]);
});

test("parseHeadings ignores fenced code and deduplicates slugs", () => {
  const raw = [
    "# Title",
    "## Auth Flow",
    "```md",
    "# Not a heading",
    "```",
    "## Auth Flow",
  ].join("\n");
  const headings = parseHeadings(raw);
  assert.deepEqual(
    headings.map((h) => [h.level, h.text, h.slug]),
    [
      [1, "Title", "title"],
      [2, "Auth Flow", "auth-flow"],
      [2, "Auth Flow", "auth-flow-1"],
    ],
  );
});

test("findSection returns exact section content including subsections", () => {
  const raw = `# Doc

## Authentication

Auth body.

### Tokens

Token body.

## Other

Other body.
`;
  const section = findSection(raw, "authentication");
  assert.ok(section);
  assert.match(section!.content, /^## Authentication/);
  assert.match(section!.content, /### Tokens/);
  assert.match(section!.content, /Token body\./);
  assert.doesNotMatch(section!.content, /Other body/);
});

test("validateLinks detects broken links and missing anchors, skips code fences", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "README.md": "# Root\n",
      "docs/A.md": `# A

## Existing Heading

[ok](../README.md)
[ok anchor](../README.md#root)
[broken](MISSING.md)
[bad anchor](../README.md#missing-anchor)

\`\`\`md
[ignored](NOT-REAL.md)
\`\`\`
`,
    });
    const res = validateLinks(
      `# A\n\n[broken](MISSING.md)\n[bad anchor](../README.md#nope)\n\`\`\`\n[ignored](X.md)\n\`\`\`\n`,
      "docs/A.md",
      cwd,
    );
    assert.equal(res.valid, false);
    assert.deepEqual(res.broken.sort(), ["MISSING.md", "../README.md#nope"].sort());

    const links = parseMarkdownLinks("[x](https://example.com)\n[y](../README.md#root)", "docs/A.md");
    assert.equal(links.length, 2);
    assert.equal(links[0]!.external, true);
    assert.equal(links[1]!.target, "README.md");
    assert.equal(links[1]!.anchor, "root");
  } finally {
    cleanupTemp(cwd);
  }
});
