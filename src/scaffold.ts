import { basename } from "node:path";

import { renderMetadata } from "./markdown.js";
import { safeExists, writeNewDoc } from "./security.js";
import type { ProjectIndex } from "./types.js";

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function topLevelDirs(index: ProjectIndex): string[] {
  const set = new Set<string>();
  for (const d of index.directories) {
    const first = d.path.split("/")[0]!;
    if (first) set.add(first);
  }
  return [...set].sort();
}

function sourceTokens(index: ProjectIndex): string[] {
  const tokens = new Set<string>(topLevelDirs(index));
  for (const e of index.entryPoints) tokens.add(e.path);
  if (index.files["package.json"] || index.stack.configFiles.includes("package.json")) {
    tokens.add("package.json");
  }
  return [...tokens].filter(Boolean);
}

function docSources(index: ProjectIndex, root: string): string[] {
  return sourceTokens(index).filter((t) => safeExists(root, t));
}

function displayName(index: ProjectIndex, root: string, projectName?: string): string {
  return projectName ?? index.project.name ?? basename(root) ?? "Project";
}

function scriptLines(index: ProjectIndex): string[] {
  const entries = Object.entries(index.stack.commands);
  if (entries.length === 0) return [];
  const pm = index.stack.packageManager ?? "npm";
  return entries.slice(0, 12).map(([name, cmd]) => {
    const invocation = pm === "npm" ? `npm run ${name}` : `${pm} run ${name}`;
    return `- \`${invocation}\` — ${cmd.replace(/\|/g, "\\|")}`;
  });
}

export function renderReadme(
  root: string,
  index: ProjectIndex,
  projectName?: string,
  overviewExists?: boolean,
): string {
  const name = displayName(index, root, projectName);
  const hasOverview = overviewExists ?? safeExists(root, "docs/OVERVIEW.md");
  const meta = renderMetadata(
    {
      purpose: "Human-facing project introduction and getting started guide.",
      audience: "Human",
      sourceOfTruth: "Codebase (implementation is authoritative)",
      lastUpdated: today(),
      dependsOn: [],
      referencedBy: ["AGENTS.md"],
      sources: docSources(index, root),
    },
    "README.md",
  );
  const lines: string[] = [`# ${name}`, "", meta, ""];
  if (index.project.description) lines.push(index.project.description, "");
  else {
    const langs = index.stack.languages.map((l) => l.name).join(", ");
    lines.push(
      `${name}${langs ? ` — ${langs}` : ""}. ${index.stats.sourceFiles} source file(s) indexed.`,
      "",
    );
  }

  const scripts = scriptLines(index);
  if (scripts.length > 0) {
    lines.push("## Getting Started", "", scripts.join("\n"), "");
  }

  if (index.stack.languages.length > 0 || index.stack.frameworks.length > 0) {
    lines.push("## Stack", "");
    if (index.stack.languages.length > 0) {
      lines.push(
        `- Languages: ${index.stack.languages.map((l) => `${l.name} (${l.files})`).join(", ")}`,
      );
    }
    if (index.stack.frameworks.length > 0) {
      lines.push(`- Frameworks: ${index.stack.frameworks.join(", ")}`);
    }
    if (index.stack.runtime) lines.push(`- Runtime: ${index.stack.runtime}`);
    if (index.stack.packageManager) lines.push(`- Package manager: ${index.stack.packageManager}`);
    lines.push("");
  }

  lines.push("## Documentation", "", "- [AGENTS.md](AGENTS.md) — AI coding agent entry point");
  if (hasOverview) lines.push("- [docs/OVERVIEW.md](docs/OVERVIEW.md) — code-grounded project overview");
  lines.push("");
  return lines.join("\n");
}

export function renderAgents(
  root: string,
  index: ProjectIndex,
  projectName?: string,
  overviewExists?: boolean,
): string {
  const name = displayName(index, root, projectName);
  const hasOverview = overviewExists ?? safeExists(root, "docs/OVERVIEW.md");
  const meta = renderMetadata(
    {
      purpose: "AI coding agent entry point and Docgraph usage router.",
      audience: "AI",
      sourceOfTruth: "Codebase (implementation is authoritative)",
      lastUpdated: today(),
      dependsOn: [],
      referencedBy: ["README.md"],
      sources: docSources(index, root),
    },
    "AGENTS.md",
  );
  const lines: string[] = [
    "# AGENTS.md",
    "",
    meta,
    "",
    "## Project",
    "",
    `\`${name}\`${index.project.description ? ` — ${index.project.description}` : ""}`,
  ];
  for (const entry of index.entryPoints.slice(0, 8)) {
    lines.push(`- Entry point: \`${entry.path}\` (${entry.kind})`);
  }
  lines.push(
    "",
    "## Source of Truth",
    "",
    "Code is authoritative. Documentation explains and navigates implementation; it never overrides code.",
    "",
    "## Docgraph",
    "",
    "- Use `docgraph_context` to retrieve relevant project context.",
    "- Use `docgraph_read` for exact documentation (summary, headings, section, relevant, full).",
    "- Use `docgraph_sync` after implementation changes to detect stale documentation.",
    "- Record semantic review only after comparing docs with code: `docgraph_sync` with `action: \"review\"` and `documents`.",
    "- Never treat `Last Updated` or a passing sync as proof of semantic accuracy.",
    "",
  );
  const scripts = scriptLines(index);
  if (scripts.length > 0) {
    lines.push("## Commands", "", scripts.join("\n"), "");
  }
  lines.push("## Documentation", "", "- [README.md](README.md) — human entry point");
  if (hasOverview) {
    lines.push("- [docs/OVERVIEW.md](docs/OVERVIEW.md) — code-grounded project overview");
  }
  lines.push("");
  return lines.join("\n");
}

export function renderOverview(root: string, index: ProjectIndex): string {
  const name = displayName(index, root);
  const sources = docSources(index, root);
  const meta = renderMetadata(
    {
      purpose: "Code-grounded project overview: stack, structure, entry points, and indexed interfaces.",
      audience: "Both",
      sourceOfTruth: "Codebase (implementation is authoritative)",
      lastUpdated: today(),
      dependsOn: ["AGENTS.md"],
      referencedBy: ["README.md", "AGENTS.md"],
      sources,
    },
    "docs/OVERVIEW.md",
  );
  const lines: string[] = ["# Project Overview", "", meta, "", "## Overview", ""];
  lines.push(
    `\`${name}\`${index.project.description ? ` — ${index.project.description}` : ""}. ${index.stats.sourceFiles} source file(s), ${index.stats.testFiles} test file(s), ${index.stats.symbols} indexed symbol(s).`,
    "",
  );

  if (index.stack.languages.length > 0 || index.stack.frameworks.length > 0) {
    lines.push("## Stack", "");
    if (index.stack.languages.length > 0) {
      lines.push(
        `- Languages: ${index.stack.languages.map((l) => `${l.name} (${l.files})`).join(", ")}`,
      );
    }
    if (index.stack.frameworks.length > 0) lines.push(`- Frameworks: ${index.stack.frameworks.join(", ")}`);
    if (index.stack.runtime) lines.push(`- Runtime: ${index.stack.runtime}`);
    if (index.stack.packageManager) lines.push(`- Package manager: ${index.stack.packageManager}`);
    lines.push("");
  }

  if (index.directories.length > 0) {
    lines.push("## Structure", "");
    for (const dir of index.directories.slice(0, 25)) {
      lines.push(`- \`${dir.path}/\` — ${dir.files} indexed file(s)`);
    }
    if (index.directories.length > 25) {
      lines.push(`- ... ${index.directories.length - 25} more directory(ies)`);
    }
    lines.push("");
  }

  if (index.entryPoints.length > 0) {
    lines.push("## Entry Points", "");
    for (const entry of index.entryPoints.slice(0, 20)) {
      lines.push(`- \`${entry.path}\` (${entry.kind})`);
    }
    lines.push("");
  }

  if (index.routes.length > 0) {
    lines.push("## Routes", "");
    for (const route of index.routes.slice(0, 30)) {
      lines.push(
        `- \`${route.method} ${route.path}\` — \`${route.file}\`${route.line ? `:${route.line}` : ""}`,
      );
    }
    if (index.routes.length > 30) lines.push(`- ... ${index.routes.length - 30} more route(s)`);
    lines.push("");
  }

  if (index.models.length > 0) {
    lines.push("## Data Models", "");
    for (const model of index.models.slice(0, 30)) {
      lines.push(`- \`${model.name}\` — \`${model.file}\``);
    }
    if (index.models.length > 30) lines.push(`- ... ${index.models.length - 30} more model(s)`);
    lines.push("");
  }

  const envNames = Object.keys(index.envVars);
  if (envNames.length > 0) {
    lines.push("## Configuration", "");
    for (const nameKey of envNames.slice(0, 30)) {
      lines.push(`- \`${nameKey}\` — ${index.envVars[nameKey]!.slice(0, 3).map((f) => `\`${f}\``).join(", ")}`);
    }
    if (envNames.length > 30) lines.push(`- ... ${envNames.length - 30} more variable(s)`);
    lines.push("");
  }

  if (index.tests.length > 0) {
    lines.push("## Testing", "");
    for (const test of index.tests.slice(0, 25)) {
      lines.push(
        `- \`${test.file}\`${test.target ? ` → \`${test.target}\`` : ""}`,
      );
    }
    if (index.tests.length > 25) lines.push(`- ... ${index.tests.length - 25} more test(s)`);
    lines.push("");
  }

  lines.push(
    "## Related Documentation",
    "",
    "- [AGENTS.md](../AGENTS.md) — AI coding agent entry point",
    "- [README.md](../README.md) — human entry point",
    "",
  );
  return lines.join("\n");
}

export interface ScaffoldResult {
  created: string[];
  skipped: string[];
}

/** Create only minimal, non-speculative docs. Never overwrites user docs. */
export function scaffoldDocs(
  root: string,
  index: ProjectIndex,
  opts: { projectName?: string } = {},
): ScaffoldResult {
  const created: string[] = [];
  const skipped: string[] = [];

  const writeIfMissing = (path: string, content: string) => {
    if (safeExists(root, path)) {
      skipped.push(path);
      return;
    }
    if (writeNewDoc(root, path, content)) created.push(path);
  };

  const hasExistingOverview = safeExists(root, "docs/OVERVIEW.md");
  const willHaveOverview = hasExistingOverview || index.stats.sourceFiles > 0;

  writeIfMissing("README.md", renderReadme(root, index, opts.projectName, willHaveOverview));
  writeIfMissing("AGENTS.md", renderAgents(root, index, opts.projectName, willHaveOverview));

  if (!hasExistingOverview && index.stats.sourceFiles > 0) {
    writeIfMissing("docs/OVERVIEW.md", renderOverview(root, index));
  } else if (hasExistingOverview) {
    skipped.push("docs/OVERVIEW.md");
  }

  return { created, skipped };
}
