import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { buildIndex, readIndex, writeIndex } from "../src/indexer.ts";
import { initService } from "../src/init.ts";
import { makeTempRepo, cleanupTemp, writeAuthFixture, writeFiles } from "./helpers.ts";

function fixtureIndex() {
  const cwd = makeTempRepo();
  writeAuthFixture(cwd);
  const index = buildIndex(cwd, { write: false });
  return { cwd, index };
}

test("discovery finds project metadata, stack, commands, workspaces and entry points", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    writeFiles(cwd, {
      "packages/web/package.json": JSON.stringify({ name: "@fixture/web", version: "0.1.0", dependencies: { next: "14.0.0" } }),
      "packages/web/src/page.tsx": "export default function Page() { return <div />; }\n",
    });
    const index = buildIndex(cwd, { write: false });
    assert.equal(index.project.name, "auth-fixture");
    assert.equal(index.project.description, "Authentication service fixture");
    assert.deepEqual(index.project.packages.map((p) => p.path), ["packages/web"]);
    assert.ok(index.stack.languages.some((l) => l.name === "TypeScript"));
    assert.ok(index.stack.frameworks.includes("Express"));
    assert.ok(index.stack.frameworks.includes("React"));
    assert.ok(index.stack.frameworks.includes("Vitest"));
    assert.equal(index.stack.runtime?.startsWith("node"), true);
    assert.equal(index.stack.commands.test, "vitest");
    assert.ok(index.stack.configFiles.includes("package.json"));
    assert.ok(index.stack.configFiles.includes("tsconfig.json"));
    assert.ok(index.entryPoints.some((e) => e.path === "src/index.ts"));
  } finally {
    cleanupTemp(cwd);
  }
});

test("discovery extracts symbols, imports, routes, models, env names and tests", () => {
  const { cwd, index } = fixtureIndex();
  try {
    const service = index.files["src/auth/auth.service.ts"]!;
    assert.ok(service.symbols.some((s) => s.name === "AuthService" && s.kind === "class" && s.exported));
    assert.ok(service.symbols.some((s) => s.name === "hashPassword" && s.kind === "function"));
    assert.ok(service.envVars.includes("JWT_SECRET"));

    const routes = index.files["src/auth/routes.ts"]!;
    assert.ok(routes.symbols.some((s) => s.name === "SESSION_SECRET"));
    assert.ok(index.routes.some((r) => r.method === "POST" && r.path === "/auth/login"));
    assert.ok(index.models.some((m) => m.name === "User" && m.file === "src/models/user.ts"));
    assert.ok(index.models.some((m) => m.name === "UserSchema" && m.file === "src/models/user.ts"));
    assert.equal(index.envVars.JWT_SECRET?.[0], "src/auth/auth.service.ts");
    assert.equal(index.envVars.SESSION_SECRET?.[0], "src/auth/routes.ts");
    assert.ok(index.tests.some((t) => t.file === "src/auth/auth.service.test.ts" && t.target === "src/auth/auth.service.ts"));
    assert.ok(index.dependencies.internal.some((d) => d.from === "src/index.ts" && d.to === "src/auth/routes.ts"));
    assert.equal(JSON.stringify(index).includes("super-secret-value"), false);
  } finally {
    cleanupTemp(cwd);
  }
});

test("discovery respects .gitignore, exclusions, binaries and symlink escapes", () => {
  const cwd = makeTempRepo();
  const outside = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    writeFileSync(join(outside, "hidden.ts"), "export const hidden = 1;\n");
    mkdirSync(join(cwd, "src", "linked"), { recursive: true });
    symlinkSync(outside, join(cwd, "src", "linked", "outside"));
    writeFiles(cwd, {
      "binary.bin": "abc\0def",
      "image.png": "not-real-image",
      "node_modules/pkg/index.js": "export const dep = 1;\n",
      "dist/bundle.js": "export const built = 1;\n",
      "docs/guide.md": "# Guide\n",
    });
    const index = buildIndex(cwd, { write: false });
    assert.equal(index.files["ignored/secret-plan.ts"], undefined);
    assert.equal(index.files["node_modules/pkg/index.js"], undefined);
    assert.equal(index.files["dist/bundle.js"], undefined);
    assert.equal(index.files["binary.bin"], undefined);
    assert.equal(index.files["image.png"], undefined);
    assert.equal(index.files["src/linked/outside/hidden.ts"], undefined);
  } finally {
    cleanupTemp(cwd);
    cleanupTemp(outside);
  }
});

test("unsupported languages get file-level discovery without misleading symbols", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "main.py": "def hello():\n    return 1\n",
      "README.md": "# X\n",
    });
    const index = buildIndex(cwd, { write: false });
    const py = index.files["main.py"]!;
    assert.equal(py.language, "Python");
    assert.deepEqual(py.symbols, []);
    assert.ok(index.stack.languages.some((l) => l.name === "Python"));
  } finally {
    cleanupTemp(cwd);
  }
});

test("indexing is incremental and reuses unchanged files", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    const first = buildIndex(cwd, { write: true });
    assert.ok(first.stats.parsedFiles > 0);
    assert.equal(first.stats.reusedFiles, 0);
    assert.ok(readIndex(cwd));

    const second = buildIndex(cwd, { write: true });
    assert.equal(second.stats.parsedFiles, 0);
    assert.equal(second.stats.reusedFiles, first.stats.files);
    assert.deepEqual(
      Object.keys(second.files).sort(),
      Object.keys(first.files).sort(),
    );

    writeFiles(cwd, { "src/auth/auth.service.ts": "export class AuthService { changed = true; }\n" });
    const third = buildIndex(cwd, { write: true });
    assert.equal(third.stats.parsedFiles, 1);
    assert.ok(third.stats.reusedFiles > 0);
    assert.notEqual(
      third.files["src/auth/auth.service.ts"]!.hash,
      first.files["src/auth/auth.service.ts"]!.hash,
    );
  } finally {
    cleanupTemp(cwd);
  }
});

test("initService writes index and manifest idempotently", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    const first = initService(cwd);
    assert.ok(first.created.length === 0);
    assert.ok(first.index.stats.files > 0);
    assert.ok(first.docsCount >= 3);
    const second = initService(cwd);
    assert.equal(second.created.length, 0);
    assert.equal(second.index.stats.files, first.index.stats.files);
  } finally {
    cleanupTemp(cwd);
  }
});

test("writeIndex/readIndex round-trip versioned index", () => {
  const cwd = makeTempRepo();
  try {
    writeAuthFixture(cwd);
    const index = buildIndex(cwd, { write: false });
    assert.equal(writeIndex(cwd, index), true);
    const loaded = readIndex(cwd);
    assert.ok(loaded);
    assert.equal(loaded!.version, index.version);
    assert.deepEqual(Object.keys(loaded!.files), Object.keys(index.files));
  } finally {
    cleanupTemp(cwd);
  }
});
