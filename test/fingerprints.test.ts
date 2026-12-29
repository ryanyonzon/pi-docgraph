import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { initService } from "../src/init.ts";
import { loadManifest } from "../src/documents.ts";
import { readIndex } from "../src/indexer.ts";
import { reviewService, syncService } from "../src/sync.ts";
import { makeTempRepo, cleanupTemp, writeFiles, readRepoFile } from "./helpers.ts";

const SQL_PATH = "database/migrations/001_create_users.sql";
const JSON_PATH = "config/runtime.json";
const YAML_PATH = "config/deploy.yaml";
const OTHER_PATH = "scripts/seed.xyz";

function metadataSources(sources: string): string {
  return `> **Purpose:** Data pipeline.
>
> **Audience:** Both
>
> **Source of Truth:** Codebase (implementation is authoritative)
>
> **Last Updated:** 2026-01-01
>
> **Depends On:** None
>
> **Referenced By:** Unknown
>
> **Sources:** ${sources}`;
}

function setupNonAstRepo(): string {
  const cwd = makeTempRepo();
  writeFiles(cwd, {
    "package.json": JSON.stringify({ name: "fingerprint-fixture" }),
    "src/index.ts": "export const app = 1;\n",
    [SQL_PATH]: "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT);\n",
    [JSON_PATH]: "{\"timeout\":1000}\n",
    [YAML_PATH]: "replicas: 2\n",
    [OTHER_PATH]: "seed data v1\n",
    "assets/logo.png": "not-a-real-png-but-binary-extension\n",
    ".env": "TOP_SECRET=do-not-leak\n",
    "docs/DATA.md": `# Data

${metadataSources(`${SQL_PATH}, ${JSON_PATH}, ${YAML_PATH}, ${OTHER_PATH}`)}

## Details

Migration lives in \`${SQL_PATH}\`.
`,
  });
  initService(cwd);
  return cwd;
}

test("non-AST source references are fingerprinted and require explicit review", () => {
  const cwd = setupNonAstRepo();
  try {
    const index = readIndex(cwd)!;
    for (const path of [SQL_PATH, JSON_PATH, YAML_PATH, OTHER_PATH]) {
      assert.equal(index.files[path], undefined, `${path} should not be AST-indexed`);
    }

    let doc = loadManifest(cwd)!.documents["docs/DATA.md"]!;
    assert.equal(doc.verification.state, "unverified");
    assert.equal(doc.structural.valid, true);
    for (const path of [SQL_PATH, JSON_PATH, YAML_PATH, OTHER_PATH]) {
      assert.ok(doc.sources.includes(path), `${path} should be a source`);
      assert.match(doc.sourceFingerprints[path] ?? "", /^[a-f0-9]{64}$/);
    }

    const reviewed = reviewService(cwd, ["docs/DATA.md"]);
    assert.equal(reviewed.reviewed[0]!.state, "verified");
    doc = loadManifest(cwd)!.documents["docs/DATA.md"]!;
    assert.equal(doc.verification.state, "verified");
    for (const path of [SQL_PATH, JSON_PATH, YAML_PATH, OTHER_PATH]) {
      assert.equal(
        doc.verification.reviewedSources?.[path],
        doc.sourceFingerprints[path],
      );
    }

    writeFileSync(join(cwd, SQL_PATH), "ALTER TABLE users ADD COLUMN name TEXT;\n");
    let snapshot = syncService(cwd);
    doc = snapshot.manifest.documents["docs/DATA.md"]!;
    assert.equal(doc.verification.state, "needs-review");
    assert.ok(
      snapshot.report.needsAttention
        .find((d) => d.path === "docs/DATA.md")!
        .reasons.some((r) => r.includes(`${SQL_PATH} changed`)),
    );
    assert.ok(
      snapshot.changedFiles.some(
        (c) => c.path === SQL_PATH && c.status === "modified",
      ),
    );

    reviewService(cwd, ["docs/DATA.md"]);
    writeFileSync(join(cwd, JSON_PATH), "{\"timeout\":2000}\n");
    snapshot = syncService(cwd);
    doc = snapshot.manifest.documents["docs/DATA.md"]!;
    assert.equal(doc.verification.state, "needs-review");
    assert.ok(
      snapshot.report.needsAttention
        .find((d) => d.path === "docs/DATA.md")!
        .reasons.some((r) => r.includes(`${JSON_PATH} changed`)),
    );
  } finally {
    cleanupTemp(cwd);
  }
});

test("inline mentions of non-AST files are discovered as sources", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "src/index.ts": "export const app = 1;\n",
      [SQL_PATH]: "CREATE TABLE users (id INTEGER PRIMARY KEY);\n",
      "docs/INLINE.md": `# Inline

${metadataSources("None")}

## Migration

The migration is \`${SQL_PATH}\`.
`,
    });
    initService(cwd);
    const doc = loadManifest(cwd)!.documents["docs/INLINE.md"]!;
    assert.ok(doc.sources.includes(SQL_PATH));
    assert.equal(doc.structural.valid, true);
    assert.match(doc.sourceFingerprints[SQL_PATH] ?? "", /^[a-f0-9]{64}$/);
  } finally {
    cleanupTemp(cwd);
  }
});

test("directory references detect newly added and deleted referenced sources", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "src/index.ts": "export const app = 1;\n",
      [SQL_PATH]: "CREATE TABLE users (id INTEGER PRIMARY KEY);\n",
      "docs/MIGRATIONS.md": `# Migrations

${metadataSources("database/migrations/")}
`,
    });
    initService(cwd);
    let doc = loadManifest(cwd)!.documents["docs/MIGRATIONS.md"]!;
    assert.ok(doc.sources.includes(SQL_PATH));
    reviewService(cwd, ["docs/MIGRATIONS.md"]);
    assert.equal(
      loadManifest(cwd)!.documents["docs/MIGRATIONS.md"]!.verification.state,
      "verified",
    );

    const addedPath = "database/migrations/002_add_index.sql";
    writeFiles(cwd, { [addedPath]: "CREATE INDEX idx_users_email ON users(email);\n" });
    let snapshot = syncService(cwd);
    doc = snapshot.manifest.documents["docs/MIGRATIONS.md"]!;
    assert.ok(doc.sources.includes(addedPath));
    assert.equal(doc.verification.state, "needs-review");
    assert.ok(
      snapshot.report.needsAttention
        .find((d) => d.path === "docs/MIGRATIONS.md")!
        .reasons.some((r) => r.includes(`${addedPath} added to references`)),
    );

    reviewService(cwd, ["docs/MIGRATIONS.md"]);
    rmSync(join(cwd, addedPath));
    snapshot = syncService(cwd);
    doc = snapshot.manifest.documents["docs/MIGRATIONS.md"]!;
    assert.equal(doc.verification.state, "needs-review");
    assert.ok(
      snapshot.report.needsAttention
        .find((d) => d.path === "docs/MIGRATIONS.md")!
        .reasons.some((r) => r.includes(`${addedPath} removed`)),
    );
  } finally {
    cleanupTemp(cwd);
  }
});

test("deleted explicit sources are reported and make the document invalid", () => {
  const cwd = setupNonAstRepo();
  try {
    reviewService(cwd, ["docs/DATA.md"]);
    rmSync(join(cwd, SQL_PATH));
    const snapshot = syncService(cwd);
    const doc = snapshot.manifest.documents["docs/DATA.md"]!;
    assert.equal(doc.verification.state, "invalid");
    assert.ok(
      doc.structural.issues.some(
        (i) => i.kind === "missing-file" && i.target === SQL_PATH,
      ),
    );
    assert.ok(snapshot.changedFiles.some((c) => c.path === SQL_PATH && c.status === "deleted"));
  } finally {
    cleanupTemp(cwd);
  }
});

test("unfingerprintable and missing sources are reported and never verified", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "src/index.ts": "export const app = 1;\n",
      "assets/logo.png": "not-a-real-png-but-binary-extension\n",
      ".env": "TOP_SECRET=do-not-leak\n",
      "docs/BAD.md": `# Bad Sources

${metadataSources("assets/logo.png, .env, missing/file.sql")}
`,
    });
    initService(cwd);
    let doc = loadManifest(cwd)!.documents["docs/BAD.md"]!;
    assert.equal(doc.verification.state, "invalid");
    assert.equal(doc.structural.valid, false);
    for (const path of ["assets/logo.png", ".env"]) {
      assert.ok(
        doc.structural.issues.some(
          (i) => i.kind === "unfingerprintable-source" && i.target === path,
        ),
        `${path} should be reported as unfingerprintable`,
      );
      assert.equal(doc.sourceFingerprints[path], undefined);
    }
    assert.ok(
      doc.structural.issues.some(
        (i) => i.kind === "missing-file" && i.target === "missing/file.sql",
      ),
    );
    assert.equal(readRepoFile(cwd, ".docgraph/manifest.json")!.includes("do-not-leak"), false);

    const reviewed = reviewService(cwd, ["docs/BAD.md"]);
    assert.equal(reviewed.reviewed[0]!.state, "invalid");
    doc = loadManifest(cwd)!.documents["docs/BAD.md"]!;
    assert.equal(doc.verification.state, "invalid");
  } finally {
    cleanupTemp(cwd);
  }
});

test("inline mentions of generated metadata and ignored outputs are not source refs", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "src/index.ts": "export const app = 1;\n",
      ".gitignore": "dist/\n",
      "dist/cli.js": "console.log('built');\n",
      "docs/META.md": `# Meta

${metadataSources("None")}

## Generated files

Metadata lives in \`.docgraph/index.json\` and build output in \`dist/cli.js\`.
`,
    });
    initService(cwd);
    const doc = loadManifest(cwd)!.documents["docs/META.md"]!;
    assert.equal(doc.sources.includes(".docgraph/index.json"), false);
    assert.equal(doc.sources.includes("dist/cli.js"), false);
    assert.equal(doc.structural.valid, true);
    const reviewed = reviewService(cwd, ["docs/META.md"]);
    assert.equal(reviewed.reviewed[0]!.state, "verified");
    assert.equal(
      syncService(cwd).manifest.documents["docs/META.md"]!.verification.state,
      "verified",
    );
  } finally {
    cleanupTemp(cwd);
  }
});
