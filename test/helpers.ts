/**
 * Shared test helpers: temp repos, capturing ExtensionAPI mock, minimal
 * ExtensionContext, tool execution and rendering helpers, and a realistic
 * TypeScript fixture repository.
 */
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIContext,
  SessionEntry,
  Theme,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";

export type MockedTool = ToolDefinition<any, any, any>;
export type ToolResult = AgentToolResult<any>;

export function makeTempRepo(): string {
  return mkdtempSync(join(tmpdir(), "docgraph-test-"));
}

export function cleanupTemp(cwd: string): void {
  rmSync(cwd, { recursive: true, force: true });
}

export function writeFiles(cwd: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(cwd, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf-8");
  }
}

export function readRepoFile(cwd: string, rel: string): string | null {
  try {
    return readFileSync(join(cwd, rel), "utf-8");
  } catch {
    return null;
  }
}

// ── Mock ExtensionAPI ─────────────────────────────────────────────────

export interface CapturedCommand {
  name: string;
  description: string;
  handler: (args: string, ctx: ExtensionContext) => Promise<void> | void;
}

export interface CapturedEvent {
  event: string;
  handler: (event: Record<string, unknown>, ctx: ExtensionContext) => Promise<unknown> | unknown;
}

export interface MockPiResult {
  pi: ExtensionAPI;
  tools: MockedTool[];
  commands: CapturedCommand[];
  events: CapturedEvent[];
}

export function mockPi(): MockPiResult {
  const tools: MockedTool[] = [];
  const commands: CapturedCommand[] = [];
  const events: CapturedEvent[] = [];
  const pi = {
    registerTool: (tool: MockedTool) => {
      tools.push(tool);
    },
    registerCommand: (
      name: string,
      options: Pick<CapturedCommand, "description" | "handler">,
    ) => {
      commands.push({ name, description: options.description, handler: options.handler });
    },
    on: (event: string, handler: CapturedEvent["handler"]) => {
      events.push({ event, handler });
    },
  } as unknown as ExtensionAPI;
  return { pi, tools, commands, events };
}

export function captureTool(registerFn: (pi: ExtensionAPI) => void): MockedTool {
  const { pi, tools } = mockPi();
  registerFn(pi);
  assert.equal(tools.length, 1, "expected exactly one tool registration");
  return tools[0]!;
}

// ── Mock ExtensionContext ─────────────────────────────────────────────

export interface MakeCtxOptions {
  cwd: string;
  entries?: SessionEntry[];
}

export interface MockCtxResult {
  ctx: ExtensionContext;
  notifyCalls: Array<{ message: string; type: string | undefined }>;
  statusCalls: Array<{ key: string; text: string | undefined }>;
}

export function makeCtx(opts: MakeCtxOptions): MockCtxResult {
  const notifyCalls: Array<{ message: string; type: string | undefined }> = [];
  const statusCalls: Array<{ key: string; text: string | undefined }> = [];

  const ui = {
    notify: (message: string, type?: "info" | "warning" | "error") => {
      notifyCalls.push({ message, type });
    },
    setStatus: (key: string, text: string | undefined) => {
      statusCalls.push({ key, text });
    },
  } as unknown as ExtensionUIContext;

  const sessionManager = {
    getBranch: () => opts.entries ?? [],
  } as unknown as { getBranch: () => SessionEntry[] };

  const ctx = { cwd: opts.cwd, ui, sessionManager } as unknown as ExtensionContext;
  return { ctx, notifyCalls, statusCalls };
}

// ── Tool execution helpers ────────────────────────────────────────────

export function runTool(
  tool: MockedTool,
  params: Record<string, unknown>,
  ctx: ExtensionContext,
): Promise<ToolResult> {
  return tool.execute("test-call-id", params, undefined, undefined, ctx);
}

export function toolText(result: ToolResult): string {
  const item = result.content?.[0];
  return item?.type === "text" ? (item as { type: "text"; text: string }).text : "";
}

export function componentText(component: unknown): string {
  const lines = (component as { render: (width: number) => string[] }).render.call(component, 200);
  return lines.map((line) => line.trim()).join("\n").trim();
}

export function stubTheme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    italic: (text: string) => text,
    underline: (text: string) => text,
  } as unknown as Theme;
}

export function renderCall(tool: MockedTool, args: Record<string, unknown>): unknown {
  return tool.renderCall!(args as never, stubTheme(), undefined as never);
}

export function renderResult(
  tool: MockedTool,
  result: ToolResult,
  options: unknown = {},
): unknown {
  return tool.renderResult!(result, options as never, stubTheme(), undefined as never);
}

// ── Fixture repository ────────────────────────────────────────────────

/** Write a small TypeScript auth fixture with docs, tests, routes and env refs. */
export function writeAuthFixture(cwd: string): void {
  writeFiles(cwd, {
    "package.json": JSON.stringify(
      {
        name: "auth-fixture",
        version: "1.0.0",
        description: "Authentication service fixture",
        scripts: {
          test: "vitest",
          dev: "tsx src/index.ts",
          build: "tsc",
        },
        dependencies: { express: "^4.0.0", zod: "^3.0.0", react: "^18.0.0" },
        devDependencies: { typescript: "^5.0.0", vitest: "^1.0.0" },
      },
      null,
      2,
    ),
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }, null, 2),
    "src/index.ts": `import express from "express";
import { authRouter } from "./auth/routes.js";

export function createApp() {
  const app = express();
  app.use("/auth", authRouter);
  return app;
}

export const PORT = process.env.PORT;
`,
    "src/auth/routes.ts": `import express from "express";
import { AuthService } from "./auth.service.js";

export const authRouter = express.Router();
const service = new AuthService();

authRouter.post("/auth/login", (req, res) => {
  res.json(service.login(req.body));
});

export const SESSION_SECRET = process.env.SESSION_SECRET;
export default authRouter;
`,
    "src/auth/auth.service.ts": `import { createHash } from "node:crypto";

export class AuthService {
  login(input: { email: string }) {
    return { token: this.sign(input.email) };
  }
  sign(value: string) {
    return createHash("sha256").update(value + process.env.JWT_SECRET).digest("hex");
  }
}

export function hashPassword(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
`,
    "src/auth/auth.controller.ts": `import { AuthService } from "./auth.service.js";
import type { Request, Response } from "express";

export class AuthController {
  constructor(private service: AuthService) {}
  async login(req: Request, res: Response) {
    res.json(this.service.login(req.body));
  }
}
`,
    "src/auth/auth.service.test.ts": `import { hashPassword } from "./auth.service.js";

export function testHashPassword() {
  return hashPassword("x").length === 64;
}
`,
    "src/models/user.ts": `import { z } from "zod";

export interface User {
  id: string;
  email: string;
}

export const UserSchema = z.object({
  id: z.string(),
  email: z.string().email(),
});
`,
    ".env": "JWT_SECRET=super-secret-value-do-not-index\nSESSION_SECRET=another-secret\n",
    ".gitignore": "dist/\nignored/\n",
    "ignored/secret-plan.ts": `export const ignoredThing = process.env.IGNORED_VAR;\n`,
    "README.md": `# Auth Fixture

> **Purpose:** Human entry point.
>
> **Audience:** Human
>
> **Source of Truth:** Codebase (implementation is authoritative)
>
> **Last Updated:** 2026-01-01
>
> **Depends On:** None
>
> **Referenced By:** [AGENTS.md](AGENTS.md)

Human onboarding for auth fixture.
`,
    "AGENTS.md": `# AGENTS.md

> **Purpose:** AI entry point.
>
> **Audience:** AI
>
> **Source of Truth:** Codebase (implementation is authoritative)
>
> **Last Updated:** 2026-01-01
>
> **Depends On:** None
>
> **Referenced By:** [README.md](README.md)

AI entry point. See [overview](docs/OVERVIEW.md).
`,
    "docs/OVERVIEW.md": `# Auth Overview

> **Purpose:** Explain authentication implementation.
>
> **Audience:** Both
>
> **Source of Truth:** Codebase (implementation is authoritative)
>
> **Last Updated:** 2026-01-01
>
> **Depends On:** [AGENTS.md](../AGENTS.md)
>
> **Referenced By:** [README.md](../README.md)
>
> **Sources:** src/auth/, src/models/user.ts, src/auth/auth.service.ts#AuthService

## Authentication

Authentication routes live in \`src/auth/routes.ts\` and delegate to the AuthService.

- POST /auth/login
- Token signing uses JWT_SECRET from environment

## Data Models

User records are defined in \`src/models/user.ts\`.

## Related Documentation

- [AGENTS.md](../AGENTS.md)
- [README.md](../README.md)
`,
  });
}

/** Write a small fixture whose implementation is discoverable through source content. */
export function writeSearchFixture(cwd: string): void {
  writeFiles(cwd, {
    "package.json": JSON.stringify(
      {
        name: "search-fixture",
        version: "1.0.0",
        scripts: { test: "vitest" },
      },
      null,
      2,
    ),
    ".gitignore": "ignored/\n",
    "src/ledger/engine.ts": [
      "export class LedgerEngine {",
      "  run(amount: number) {",
      "    // Retry a failed payment when the gateway times out.",
      "    let attempts = 0;",
      "    while (attempts < 3) {",
      "      attempts += 1;",
      "    }",
      '    throw new Error("payment retry exhausted");',
      "  }",
      "}",
      "",
    ].join("\n"),
    "src/reports/summary.ts": `export function summary() {\n  return "payment report";\n}\n`,
    "src/storage/client.ts": `export class StoreClient {\n  execute() {\n    // rollback transaction on database failure\n    return "rollback";\n  }\n}\n`,
    "src/workers/mailer.ts": `export function send() {\n  // failed email notification is queued for recovery\n  return "notification";\n}\n`,
    "src/lexical/phrase.ts": `export function runPhrase() {\n  return "alpha beta gamma";\n}\n`,
    "src/lexical/fragments.ts": `export function runFragments() {\n  return "alpha delta beta gamma";\n}\n`,
    "db/migrations/001_sessions.sql": `-- session expiration cleanup: expire stale session records\nUPDATE sessions SET expired = true WHERE last_seen < now();\n`,
    "config/limits.yaml": `rate_limiting:\n  max_requests: 5\n  window_seconds: 60\n`,
    ".env": "PAYMENT_SECRET=so-secret-never-index\n",
    "secrets/token.ts": `export const tokenValue = "never-index-this";\n`,
    "ignored/generated.ts": `export const ignoredValue = "ignored-never-index";\n`,
  });
}
