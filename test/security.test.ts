import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import {
  isSecretPath,
  resolveAccessibleRepoPath,
  resolveRepoPath,
  safeReadFile,
  safeWriteFile,
  writeGenerated,
  writeNewDoc,
} from "../src/security.ts";
import { fingerprintSourceFile } from "../src/documents.ts";
import { buildIndex } from "../src/indexer.ts";
import {
  makeTempRepo,
  cleanupTemp,
  writeFiles,
  readRepoFile,
} from "./helpers.ts";

test("resolveRepoPath rejects traversal and absolute paths", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, { "src/a.ts": "export const a = 1;\n" });
    assert.throws(() => resolveRepoPath(cwd, "../outside.txt"));
    assert.throws(() => resolveRepoPath(cwd, "src/../../outside.txt"));
    assert.throws(() => resolveRepoPath(cwd, "/etc/passwd"));
    assert.throws(() => resolveRepoPath(cwd, "a\0b"));
    assert.equal(resolveRepoPath(cwd, "src/a.ts"), join(cwd, "src/a.ts"));
  } finally {
    cleanupTemp(cwd);
  }
});

test("resolveRepoPath rejects symlinks escaping the repository", () => {
  const cwd = makeTempRepo();
  const outside = makeTempRepo();
  try {
    writeFileSync(join(outside, "secret.txt"), "outside\n");
    mkdirSync(join(cwd, "src"), { recursive: true });
    symlinkSync(join(outside, "secret.txt"), join(cwd, "src", "link.txt"));
    mkdirSync(join(cwd, "docs"), { recursive: true });
    symlinkSync(outside, join(cwd, "linked-dir"));
    symlinkSync(outside, join(cwd, "docs", "escaped"));

    assert.throws(() => resolveRepoPath(cwd, "src/link.txt"));
    assert.throws(() => resolveRepoPath(cwd, "linked-dir/secret.txt"));
    assert.throws(() => resolveRepoPath(cwd, "docs/escaped/secret.txt"));
    assert.equal(safeReadFile(cwd, "src/link.txt"), null);
    assert.equal(safeWriteFile(cwd, "docs/escaped/x.md", "x"), false);
    assert.equal(existsSync(join(outside, "x.md")), false);

    // Dangling symlinks must be rejected too (never create the outside target).
    symlinkSync(join(outside, "new-file.md"), join(cwd, "docs", "dangling.md"));
    assert.throws(() => resolveRepoPath(cwd, "docs/dangling.md"));
    assert.equal(safeWriteFile(cwd, "docs/dangling.md", "x"), false);
    assert.equal(existsSync(join(outside, "new-file.md")), false);
  } finally {
    cleanupTemp(cwd);
    cleanupTemp(outside);
  }
});

test("writes are restricted to generated metadata and documentation locations", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, { "src/app.ts": "export const app = 1;\n" });
    assert.equal(safeWriteFile(cwd, "src/app.ts", "hacked"), false);
    assert.equal(readRepoFile(cwd, "src/app.ts"), "export const app = 1;\n");

    assert.equal(writeGenerated(cwd, ".docgraph/index.json", "{}"), true);
    assert.equal(writeGenerated(cwd, "src/other.ts", "x"), false);
    assert.equal(existsSync(join(cwd, "src/other.ts")), false);

    assert.equal(writeNewDoc(cwd, "docs/NEW.md", "# New\n"), true);
    assert.equal(writeNewDoc(cwd, "docs/NEW.md", "# Overwrite\n"), false);
    assert.equal(readRepoFile(cwd, "docs/NEW.md"), "# New\n");
    assert.equal(writeNewDoc(cwd, "src/NEW.md", "# No\n"), false);
  } finally {
    cleanupTemp(cwd);
  }
});

test("secret paths are detected and excluded from indexing", () => {
  assert.equal(isSecretPath(".env"), true);
  assert.equal(isSecretPath(".env.local"), true);
  assert.equal(isSecretPath(".env.example"), false);
  assert.equal(isSecretPath("keys/server.key"), true);
  assert.equal(isSecretPath("config/credentials.json"), true);
  assert.equal(isSecretPath(".aws/credentials"), true);
  assert.equal(isSecretPath(".aws/config"), true);
  assert.equal(isSecretPath("secrets/token.txt"), true);
  assert.equal(isSecretPath("config/secrets/values.json"), true);
  assert.equal(isSecretPath("private-key.pem"), true);
  assert.equal(isSecretPath("id_ed25519"), true);
  assert.equal(isSecretPath("src/auth/auth.service.ts"), false);
  assert.equal(isSecretPath("src/token.ts"), false);
  assert.equal(isSecretPath("src/key-manager.ts"), false);
  assert.equal(isSecretPath("src/secret-service.ts"), false);

  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      ".env": "SECRET_VALUE=should-never-appear\n",
      ".env.example": "SECRET_VALUE=\n",
      "src/index.ts": "export const x = process.env.SECRET_VALUE;\n",
      "keys/private.pem": "-----BEGIN PRIVATE KEY-----\n",
    });
    const index = buildIndex(cwd, { write: false });
    const serialized = JSON.stringify(index);
    assert.doesNotMatch(serialized, /should-never-appear/);
    assert.doesNotMatch(serialized, /BEGIN PRIVATE KEY/);
    assert.ok(index.files["src/index.ts"]);
    assert.ok(index.envVars["SECRET_VALUE"]);
  } finally {
    cleanupTemp(cwd);
  }
});

test("writeGenerated enforces canonical .docgraph containment and rejects bypasses", () => {
  const cwd = makeTempRepo();
  const outside = makeTempRepo();
  try {
    writeFiles(cwd, {
      "README.md": "# Original README\n",
      "AGENTS.md": "# Original Agents\n",
      "docs/MAINTAINED.md": "# Maintained Guide\n",
    });

    const attempts = [
      ".docgraph/../README.md",
      ".docgraph/../../outside.txt",
      ".docgraph/nested/../../README.md",
      ".docgraph\\..\\README.md",
      ".docgraph\\..\\..\\outside.txt",
      join(cwd, ".docgraph", "index.json"),
      "/etc/docgraph-evil.json",
      "C:\\temp\\evil.json",
      "C:/temp/evil.json",
      "\\\\server\\share\\evil.json",
    ];
    for (const attempt of attempts) {
      assert.equal(writeGenerated(cwd, attempt, "unexpected"), false, attempt);
    }

    assert.equal(writeGenerated(cwd, ".docgraph/../README.md", "hacked"), false);
    assert.equal(writeGenerated(cwd, ".docgraph/../AGENTS.md", "hacked"), false);
    assert.equal(writeGenerated(cwd, ".docgraph/../docs/MAINTAINED.md", "hacked"), false);
    assert.equal(readRepoFile(cwd, "README.md"), "# Original README\n");
    assert.equal(readRepoFile(cwd, "AGENTS.md"), "# Original Agents\n");
    assert.equal(readRepoFile(cwd, "docs/MAINTAINED.md"), "# Maintained Guide\n");
    assert.equal(existsSync(join(outside, "outside.txt")), false);

    // Legitimate nested destinations, including alternate path separators.
    assert.equal(
      writeGenerated(cwd, ".docgraph/nested/deep/fingerprint.json", '{"ok":true}'),
      true,
    );
    assert.equal(
      readRepoFile(cwd, ".docgraph/nested/deep/fingerprint.json"),
      '{"ok":true}',
    );
    assert.equal(writeGenerated(cwd, ".docgraph\\windows\\nested.json", "{}"), true);
    assert.equal(readRepoFile(cwd, ".docgraph/windows/nested.json"), "{}");

    // Symlink escapes inside .docgraph are rejected for directories and files.
    symlinkSync(outside, join(cwd, ".docgraph", "escape"));
    assert.equal(writeGenerated(cwd, ".docgraph/escape/evil.json", "bad"), false);
    assert.equal(existsSync(join(outside, "evil.json")), false);
    symlinkSync(join(outside, "dangling.json"), join(cwd, ".docgraph", "dangling.json"));
    assert.equal(writeGenerated(cwd, ".docgraph/dangling.json", "bad"), false);
    assert.equal(existsSync(join(outside, "dangling.json")), false);

    assert.equal(
      safeWriteFile(cwd, ".docgraph/../README.md", "hacked", { generatedOnly: true }),
      false,
    );
    assert.equal(readRepoFile(cwd, "README.md"), "# Original README\n");
  } finally {
    cleanupTemp(cwd);
    cleanupTemp(outside);
  }
});

test("writeGenerated rejects a .docgraph directory symlink escape", () => {
  const cwd = makeTempRepo();
  const outside = makeTempRepo();
  try {
    symlinkSync(outside, join(cwd, ".docgraph"));
    assert.equal(writeGenerated(cwd, ".docgraph/index.json", "{}"), false);
    assert.equal(existsSync(join(outside, "index.json")), false);
  } finally {
    cleanupTemp(cwd);
    cleanupTemp(outside);
  }
});

test("documentation writes reject symlinked ancestry and stay inside approved docs", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      "src/a.ts": "export const a = 1;\n",
      "secrets/token.txt": "secret\n",
      ".ssh/known": "x\n",
    });

    // docs -> src: must not create files inside src.
    symlinkSync("src", join(cwd, "docs"));
    assert.equal(writeNewDoc(cwd, "docs/OVERVIEW.md", "# Overview\n"), false);
    assert.equal(safeWriteFile(cwd, "docs/OVERVIEW.md", "# Overview\n"), false);
    assert.equal(existsSync(join(cwd, "src", "OVERVIEW.md")), false);
    rmSync(join(cwd, "docs"));

    // Nested directory symlink under docs -> src.
    mkdirSync(join(cwd, "docs"), { recursive: true });
    symlinkSync("../src", join(cwd, "docs", "sub"));
    assert.equal(writeNewDoc(cwd, "docs/sub/NEW.md", "# New\n"), false);
    assert.equal(existsSync(join(cwd, "src", "NEW.md")), false);
    rmSync(join(cwd, "docs", "sub"));

    // Symlink under docs -> secret directories.
    symlinkSync("../secrets", join(cwd, "docs", "sec"));
    assert.equal(writeNewDoc(cwd, "docs/sec/NEW.md", "# New\n"), false);
    assert.equal(existsSync(join(cwd, "secrets", "NEW.md")), false);
    rmSync(join(cwd, "docs", "sec"));

    symlinkSync("../.ssh", join(cwd, "docs", "ssh"));
    assert.equal(writeNewDoc(cwd, "docs/ssh/NEW.md", "# New\n"), false);
    assert.equal(existsSync(join(cwd, ".ssh", "NEW.md")), false);
    rmSync(join(cwd, "docs", "ssh"));

    // Dangling symlink directory under docs.
    symlinkSync("../missing-dir", join(cwd, "docs", "dangling"));
    assert.equal(writeNewDoc(cwd, "docs/dangling/NEW.md", "# New\n"), false);
    assert.equal(existsSync(join(cwd, "missing-dir", "NEW.md")), false);
    rmSync(join(cwd, "docs", "dangling"));

    // Legitimate nested docs still write.
    assert.equal(writeNewDoc(cwd, "docs/nested/deep/NEW.md", "# New\n"), true);
    assert.equal(readRepoFile(cwd, "docs/nested/deep/NEW.md"), "# New\n");
  } finally {
    cleanupTemp(cwd);
  }
});

test("secret aliases are blocked at read and fingerprint boundaries", () => {
  const cwd = makeTempRepo();
  try {
    writeFiles(cwd, {
      ".env": "TOP_SECRET=env-value\n",
      ".env.local": "LOCAL_SECRET=local-value\n",
      ".aws/credentials": "aws_secret_access_key=aws-value\n",
      ".aws/config": "region=us-east-1\n",
      "keys/private.pem": "-----BEGIN PRIVATE KEY-----\nkey-value\n",
      "secrets/token.txt": "secret-dir-value\n",
      "config/runtime.json": "{\"timeout\":1000}\n",
      "scripts/real.ts": "export const real = 1;\n",
      "assets/logo.png": "not-really-binary-but-binary-extension\n",
      "docs/keep.md": "# Keep\n",
    });
    symlinkSync("../.env", join(cwd, "docs", "runtime-config.txt"));
    symlinkSync("../.env.local", join(cwd, "docs", "local-config.txt"));
    symlinkSync("../.aws/credentials", join(cwd, "docs", "aws-creds.txt"));
    symlinkSync("../.aws/config", join(cwd, "docs", "aws-config.txt"));
    symlinkSync("../keys/private.pem", join(cwd, "docs", "key-alias.txt"));
    symlinkSync("../secrets/token.txt", join(cwd, "docs", "secret-dir-alias.txt"));
    symlinkSync("../.aws", join(cwd, "docs", "aws-dir"));
    symlinkSync("../config/runtime.json", join(cwd, "docs", "runtime-link.json"));
    symlinkSync("../scripts/real.ts", join(cwd, "docs", "real-link.ts"));
    symlinkSync("../assets/logo.png", join(cwd, "docs", "binary-alias.txt"));

    const blocked = [
      "docs/runtime-config.txt",
      "docs/local-config.txt",
      "docs/aws-creds.txt",
      "docs/aws-config.txt",
      "docs/key-alias.txt",
      "docs/secret-dir-alias.txt",
      "docs/aws-dir",
    ];
    for (const alias of blocked) {
      assert.equal(safeReadFile(cwd, alias), null, alias);
      const resolved = resolveAccessibleRepoPath(cwd, alias, { requireFile: false });
      assert.equal(resolved.ok, false, alias);
      if (!resolved.ok) {
        assert.ok(
          resolved.reason === "secret" || resolved.reason === "directory-symlink",
          `${alias}: ${resolved.reason}`,
        );
      }
      if (alias !== "docs/aws-dir") {
        const fp = fingerprintSourceFile(cwd, alias);
        assert.equal(fp.ok, false, alias);
        if (!fp.ok) {
          assert.match(fp.message ?? "", /security/i, alias);
          assert.doesNotMatch(fp.message ?? "", /env-value|local-value|aws-value|key-value|secret-dir-value/);
        }
      }
    }

    // Ordinary non-secret symlinks remain supported.
    assert.equal(safeReadFile(cwd, "docs/runtime-link.json"), "{\"timeout\":1000}\n");
    assert.equal(safeReadFile(cwd, "docs/real-link.ts"), "export const real = 1;\n");
    assert.equal(fingerprintSourceFile(cwd, "docs/runtime-link.json").ok, true);
    assert.equal(fingerprintSourceFile(cwd, "docs/real-link.ts").ok, true);

    // Binary restrictions apply to the canonical target too.
    assert.equal(safeReadFile(cwd, "docs/binary-alias.txt"), null);
    const binary = fingerprintSourceFile(cwd, "docs/binary-alias.txt");
    assert.equal(binary.ok, false);
    if (!binary.ok) assert.match(binary.message ?? "", /binary/i);
  } finally {
    cleanupTemp(cwd);
  }
});

test("nested symlink chains, dangling links, escapes and canonical normalization are contained", () => {
  const cwd = makeTempRepo();
  const outside = makeTempRepo();
  try {
    writeFiles(cwd, {
      ".env": "TOP_SECRET=chain-value\n",
      "config/runtime.json": "{\"ok\":true}\n",
      "docs/keep.md": "# Keep\n",
    });
    writeFileSync(join(outside, "secret.txt"), "outside-secret\n");

    symlinkSync("../.env", join(cwd, "docs", "secret-step1.txt"));
    symlinkSync("secret-step1.txt", join(cwd, "docs", "secret-chain.txt"));
    symlinkSync("../config/../.env", join(cwd, "docs", "normalized-alias.txt"));
    symlinkSync("../config/runtime.json", join(cwd, "docs", "valid-step1.json"));
    symlinkSync("valid-step1.json", join(cwd, "docs", "valid-chain.json"));
    symlinkSync("missing-target.txt", join(cwd, "docs", "dangling.txt"));
    symlinkSync(join(outside, "secret.txt"), join(cwd, "docs", "outside-link.txt"));
    symlinkSync("../config", join(cwd, "docs", "config-dir-link"), "dir");
    symlinkSync("config-dir-link", join(cwd, "docs", "config-dir-chain"), "dir");

    assert.equal(safeReadFile(cwd, "docs/secret-chain.txt"), null);
    assert.equal(safeReadFile(cwd, "docs/normalized-alias.txt"), null);
    assert.equal(fingerprintSourceFile(cwd, "docs/secret-chain.txt").ok, false);
    assert.equal(fingerprintSourceFile(cwd, "docs/normalized-alias.txt").ok, false);

    assert.equal(safeReadFile(cwd, "docs/valid-chain.json"), "{\"ok\":true}\n");
    const valid = resolveAccessibleRepoPath(cwd, "docs/valid-chain.json", { requireFile: true });
    assert.equal(valid.ok, true);
    if (valid.ok) {
      assert.equal(valid.path.canonicalPath, "config/runtime.json");
      assert.equal(valid.path.isSymlink, true);
    }

    assert.equal(safeReadFile(cwd, "docs/dangling.txt"), null);
    const dangling = resolveAccessibleRepoPath(cwd, "docs/dangling.txt", { requireFile: false });
    assert.equal(dangling.ok, false);
    if (!dangling.ok) assert.equal(dangling.reason, "dangling-symlink");

    assert.equal(safeReadFile(cwd, "docs/outside-link.txt"), null);
    const outsideResult = resolveAccessibleRepoPath(cwd, "docs/outside-link.txt", { requireFile: false });
    assert.equal(outsideResult.ok, false);
    if (!outsideResult.ok) assert.equal(outsideResult.reason, "outside-repository");

    assert.equal(safeReadFile(cwd, "docs/config-dir-link/runtime.json"), null);
    assert.equal(safeReadFile(cwd, "docs/config-dir-chain/runtime.json"), null);
    const dirLink = resolveAccessibleRepoPath(cwd, "docs/config-dir-link/runtime.json", {
      requireFile: true,
    });
    assert.equal(dirLink.ok, false);
    if (!dirLink.ok) assert.equal(dirLink.reason, "directory-symlink");
  } finally {
    cleanupTemp(cwd);
    cleanupTemp(outside);
  }
});
