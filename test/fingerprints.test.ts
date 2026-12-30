import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { initService } from "../src/init.ts";
import { computeVerificationState, loadManifest } from "../src/documents.ts";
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

test("verification stays invalid for unresolved refs even with a stale validity flag", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "src/index.ts": "export const app = 1;\n",
      "docs/NONE.md": `# None\n\n${metadataSources("None")}\n`,
      "docs/MISSING.md": `# Missing\n\n${metadataSources("missing/file.sql")}\n`,
    });
    initService(cwd);
    const index = readIndex(cwd)!;
    const manifest = loadManifest(cwd)!;

    const none = manifest.documents["docs/NONE.md"]!;
    assert.equal(none.verification.state, "unverified");
    assert.equal(reviewService(cwd, ["docs/NONE.md"]).reviewed[0]!.state, "verified");

    const missing = manifest.documents["docs/MISSING.md"]!;
    assert.equal(missing.verification.state, "invalid");
    const staleValidity = {
      ...missing,
      structural: { ...missing.structural, valid: true },
    };
    assert.equal(computeVerificationState(staleValidity, index), "invalid");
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

test("symlinked directory references are unfingerprintable and never verified", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "symlink-fixture" }),
      "src/index.ts": "export const app = 1;\n",
      "packages/authentication/auth.service.ts": "export class AuthService {}\n",
      "notes/guide.txt": "plain guide v1\n",
      "docs/AUTH.md": `# Auth\n\n${metadataSources("vendor/authentication/")}\n`,
      "docs/NOTES.md": `# Notes\n\n${metadataSources("linked-notes/")}\n`,
    });
    mkdirSync(join(cwd, "vendor"), { recursive: true });
    symlinkSync("../packages/authentication", join(cwd, "vendor", "authentication"), "dir");
    symlinkSync("notes", join(cwd, "linked-notes"), "dir");
    initService(cwd);

    const cases = [
      ["docs/AUTH.md", "vendor/authentication"],
      ["docs/NOTES.md", "linked-notes"],
    ] as const;
    for (const [docPath, ref] of cases) {
      let doc = loadManifest(cwd)!.documents[docPath]!;
      assert.equal(doc.structural.valid, false, docPath);
      assert.ok(doc.refs.some((r) => r.path === ref), docPath);
      assert.equal(doc.sources.length, 0, `${docPath} must not expand symlinked directory`);
      assert.equal(doc.sourceFingerprints[ref], undefined);
      assert.ok(
        doc.structural.issues.some(
          (i) =>
            i.kind === "unfingerprintable-source" &&
            i.target === ref &&
            /symlink/i.test(i.message),
        ),
        docPath,
      );
      assert.equal(doc.verification.state, "invalid");

      const reviewed = reviewService(cwd, [docPath]);
      assert.equal(reviewed.reviewed[0]!.state, "invalid");
      doc = loadManifest(cwd)!.documents[docPath]!;
      assert.notEqual(doc.verification.state, "verified");

      const snapshot = syncService(cwd);
      const attention = snapshot.report.needsAttention.find((d) => d.path === docPath);
      assert.ok(attention, docPath);
      assert.ok(attention!.issues.some((issue) => issue.includes(ref)));
      assert.ok(attention!.reasons.some((reason) => reason.includes(ref)));
    }
  } finally {
    cleanupTemp(cwd);
  }
});

test("valid file symlinks are fingerprinted and target changes require review", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "src/index.ts": "export const app = 1;\n",
      "scripts/runtime.ts": "export const runtime = 'v1';\n",
      "config/runtime.json": "{\"timeout\":1000}\n",
      "notes/plain.txt": "plain v1\n",
      "docs/keep.md": "# Keep\n",
      "docs/LINKS.md": `# Links\n\n${metadataSources(
        "docs/ts-link.ts, docs/config-link.json, docs/text-link.txt",
      )}\n`,
    });
    symlinkSync("../scripts/runtime.ts", join(cwd, "docs", "ts-link.ts"));
    symlinkSync("../config/runtime.json", join(cwd, "docs", "config-link.json"));
    symlinkSync("../notes/plain.txt", join(cwd, "docs", "text-link.txt"));
    initService(cwd);

    let doc = loadManifest(cwd)!.documents["docs/LINKS.md"]!;
    assert.equal(doc.structural.valid, true);
    for (const path of ["docs/ts-link.ts", "docs/config-link.json", "docs/text-link.txt"]) {
      assert.ok(doc.sources.includes(path), path);
      assert.match(doc.sourceFingerprints[path] ?? "", /^[a-f0-9]{64}$/, path);
    }
    assert.equal(reviewService(cwd, ["docs/LINKS.md"]).reviewed[0]!.state, "verified");

    writeFileSync(join(cwd, "config/runtime.json"), "{\"timeout\":2000}\n");
    let snapshot = syncService(cwd);
    doc = snapshot.manifest.documents["docs/LINKS.md"]!;
    assert.equal(doc.verification.state, "needs-review");
    assert.ok(
      snapshot.report.needsAttention
        .find((d) => d.path === "docs/LINKS.md")!
        .reasons.some((reason) => reason.includes("docs/config-link.json changed")),
    );

    reviewService(cwd, ["docs/LINKS.md"]);
    writeFileSync(join(cwd, "notes/plain.txt"), "plain v2\n");
    snapshot = syncService(cwd);
    doc = snapshot.manifest.documents["docs/LINKS.md"]!;
    assert.equal(doc.verification.state, "needs-review");
    assert.ok(
      snapshot.report.needsAttention
        .find((d) => d.path === "docs/LINKS.md")!
        .reasons.some((reason) => reason.includes("docs/text-link.txt changed")),
    );
  } finally {
    cleanupTemp(cwd);
  }
});

test("secret aliases are unfingerprintable and never leak into manifests", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "src/index.ts": "export const app = 1;\n",
      ".env": "TOP_SECRET=env-secret-value\n",
      ".env.local": "LOCAL_SECRET=local-secret-value\n",
      ".aws/credentials": "aws_secret_access_key=aws-secret-value\n",
      "keys/private.pem": "-----BEGIN PRIVATE KEY-----\nprivate-key-value\n",
      "secrets/token.txt": "secret-dir-value\n",
      "docs/keep.md": "# Keep\n",
      "docs/LEAK.md": `# Secrets\n\n${metadataSources(
        "docs/env-alias.txt, docs/local-alias.txt, docs/aws-alias.txt, docs/key-alias.txt, docs/secret-dir-alias.txt, docs/aws-dir",
      )}\n`,
    });
    symlinkSync("../.env", join(cwd, "docs", "env-alias.txt"));
    symlinkSync("../.env.local", join(cwd, "docs", "local-alias.txt"));
    symlinkSync("../.aws/credentials", join(cwd, "docs", "aws-alias.txt"));
    symlinkSync("../keys/private.pem", join(cwd, "docs", "key-alias.txt"));
    symlinkSync("../secrets/token.txt", join(cwd, "docs", "secret-dir-alias.txt"));
    symlinkSync("../.aws", join(cwd, "docs", "aws-dir"), "dir");
    initService(cwd);

    const aliases = [
      "docs/env-alias.txt",
      "docs/local-alias.txt",
      "docs/aws-alias.txt",
      "docs/key-alias.txt",
      "docs/secret-dir-alias.txt",
      "docs/aws-dir",
    ];
    let doc = loadManifest(cwd)!.documents["docs/LEAK.md"]!;
    assert.equal(doc.structural.valid, false);
    assert.equal(doc.verification.state, "invalid");
    for (const alias of aliases) {
      assert.equal(doc.sources.includes(alias), false, alias);
      assert.equal(doc.sourceFingerprints[alias], undefined, alias);
      assert.ok(
        doc.structural.issues.some(
          (issue) =>
            issue.kind === "unfingerprintable-source" &&
            issue.target === alias &&
            /security/i.test(issue.message),
        ),
        alias,
      );
    }

    const secretValues = [
      "env-secret-value",
      "local-secret-value",
      "aws-secret-value",
      "private-key-value",
      "secret-dir-value",
    ];
    const manifestRaw = readRepoFile(cwd, ".docgraph/manifest.json")!;
    for (const secretValue of secretValues) {
      assert.equal(manifestRaw.includes(secretValue), false, secretValue);
    }

    const reviewed = reviewService(cwd, ["docs/LEAK.md"]);
    assert.equal(reviewed.reviewed[0]!.state, "invalid");
    doc = loadManifest(cwd)!.documents["docs/LEAK.md"]!;
    assert.notEqual(doc.verification.state, "verified");
    assert.equal(
      readRepoFile(cwd, ".docgraph/manifest.json")!.includes("env-secret-value"),
      false,
    );
  } finally {
    cleanupTemp(cwd);
  }
});
