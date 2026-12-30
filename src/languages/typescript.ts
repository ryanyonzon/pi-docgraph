import ts from "typescript";

import type { RouteInfo, SymbolInfo } from "../types.js";
import type { FileAnalysis, LanguageAdapter } from "./types.js";

const ROUTE_METHODS = ["get", "post", "put", "patch", "delete", "options", "head", "all"];
const ROUTE_RECEIVER_RE = /(app|router|server|api|route|routes|fastify|hono)$/i;
const MODEL_PATH_RE = /(^|\/)(models?|schemas?|migrations?|entities|prisma)(\/|\.|$)|\.(schema|model)\./i;

function scriptKindFor(relPath: string): ts.ScriptKind {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function stringArg(node: ts.Node | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

function hasExportModifier(node: ts.Node): boolean {
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return !!modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

function hasDefaultModifier(node: ts.Node): boolean {
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return !!modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
}

function decoratorsOf(node: ts.Node): readonly ts.Decorator[] {
  if (!ts.canHaveDecorators(node)) return [];
  return ts.getDecorators(node) ?? [];
}

function decoratorCallName(dec: ts.Decorator): { name: string; arg: string } | null {
  const expr = dec.expression;
  if (ts.isCallExpression(expr)) {
    const callee = expr.expression;
    const name = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : null;
    if (!name) return null;
    return { name, arg: stringArg(expr.arguments[0]) ?? "" };
  }
  if (ts.isIdentifier(expr)) return { name: expr.text, arg: "" };
  return null;
}

function isUppercaseComponent(name: string): boolean {
  return /^[A-Z][A-Za-z0-9]*$/.test(name);
}

function isZodObjectInitializer(expr: ts.Expression): boolean {
  if (ts.isCallExpression(expr)) {
    const callee = expr.expression;
    if (ts.isPropertyAccessExpression(callee)) {
      const obj = callee.expression;
      const objName = ts.isIdentifier(obj) ? obj.text : "";
      return (
        (objName === "z" || objName === "zod") &&
        (callee.name.text === "object" || callee.name.text === "strictObject")
      );
    }
  }
  return false;
}

function nextRouteFromPath(relPath: string, exportedNames: Set<string>): RouteInfo[] {
  const normalized = relPath.replace(/\\/g, "/");
  const methods = [...exportedNames]
    .filter((n) => ROUTE_METHODS.includes(n.toLowerCase()) && n === n.toUpperCase())
    .map((n) => n.toUpperCase());

  const appMatch = normalized.match(/(?:^|\/)(?:src\/)?app\/(.*)\/route\.(?:ts|tsx|js|jsx)$/);
  if (appMatch) {
    const routePath =
      "/" +
      appMatch[1]!
        .split("/")
        .filter((seg) => seg && !/^\(.*\)$/.test(seg) && !seg.startsWith("@"))
        .map((seg) => seg.replace(/^\[\[?\.\.\.(.+?)\]\]?$/, "*$1").replace(/^\[(.+?)\]$/, ":$1"))
        .join("/");
    const ms = methods.length > 0 ? methods : ["GET"];
    return ms.map((method) => ({ method, path: routePath, framework: "next" }));
  }

  const pagesMatch = normalized.match(/(?:^|\/)(?:src\/)?pages\/api\/(.+)\.(?:ts|tsx|js|jsx)$/);
  if (pagesMatch) {
    const raw = pagesMatch[1]!.replace(/\/index$/, "");
    const routePath =
      "/api/" +
      raw
        .split("/")
        .map((seg) => seg.replace(/^\[\.\.\.(.+?)\]$/, "*$1").replace(/^\[(.+?)\]$/, ":$1"))
        .join("/");
    const ms = methods.length > 0 ? methods : ["GET"];
    return ms.map((method) => ({ method, path: routePath, framework: "next" }));
  }
  return [];
}

export const typescriptAdapter: LanguageAdapter = {
  id: "typescript",
  version: "2",
  extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
  analyze(relPath: string, content: string): FileAnalysis {
    const sourceFile = ts.createSourceFile(
      relPath,
      content,
      ts.ScriptTarget.Latest,
      true,
      scriptKindFor(relPath),
    );

    const symbols: SymbolInfo[] = [];
    const imports: string[] = [];
    const exports: string[] = [];
    const routes: RouteInfo[] = [];
    const envVars = new Set<string>();
    const models = new Set<string>();
    const exportedNames = new Set<string>();
    const isModelFile = MODEL_PATH_RE.test(relPath);
    const jsxLike = /\.(tsx|jsx)$/i.test(relPath);

    const lineOf = (node: ts.Node) =>
      sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    const endLineOf = (node: ts.Node) =>
      sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1;

    const addSymbol = (name: string, kind: SymbolInfo["kind"], node: ts.Node, exported: boolean) => {
      if (!name) return;
      symbols.push({
        name,
        kind,
        line: lineOf(node),
        endLine: endLineOf(node),
        exported,
      });
      if (exported) exportedNames.add(name);
    };

    const visit = (node: ts.Node) => {
      // Imports
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        imports.push(node.moduleSpecifier.text);
      } else if (ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          imports.push(node.moduleSpecifier.text);
        }
        if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const el of node.exportClause.elements) {
            exports.push(el.name.text);
            exportedNames.add(el.name.text);
          }
        }
      } else if (ts.isExportAssignment(node)) {
        exports.push("default");
      }

      // Declarations
      const exported = hasExportModifier(node);
      if (ts.isFunctionDeclaration(node) && node.name) {
        const name = node.name.text;
        const isDefault = hasDefaultModifier(node);
        addSymbol(name, "function", node, exported || isDefault);
        if (isDefault && !exports.includes("default")) exports.push("default");
      } else if (ts.isClassDeclaration(node) && node.name) {
        const name = node.name.text;
        addSymbol(name, "class", node, exported || hasDefaultModifier(node));
        if (isModelFile) models.add(name);

        const classDec = decoratorsOf(node)
          .map(decoratorCallName)
          .find((d) => d?.name === "Controller");
        const prefix = classDec?.arg ?? "";
        for (const member of node.members) {
          if (!ts.isMethodDeclaration(member) || !member.name) continue;
          const methodName = ts.isIdentifier(member.name)
            ? member.name.text
            : ts.isStringLiteral(member.name)
              ? member.name.text
              : null;
          if (!methodName) continue;
          addSymbol(`${name}.${methodName}`, "method", member, false);

          for (const dec of decoratorsOf(member)) {
            const info = decoratorCallName(dec);
            if (!info) continue;
            const lower = info.name.toLowerCase();
            if (["get", "post", "put", "patch", "delete", "options", "head"].includes(lower)) {
              const sub = info.arg ?? "";
              const path = "/" + [prefix, sub].join("/").replace(/^\/+|\/+$/g, "");
              routes.push({
                method: lower.toUpperCase(),
                path: path === "/" ? "/" : path,
                line: lineOf(member),
                framework: "nest",
              });
            }
          }
        }
      } else if (ts.isInterfaceDeclaration(node)) {
        addSymbol(node.name.text, "interface", node, exported);
        if (isModelFile) models.add(node.name.text);
      } else if (ts.isTypeAliasDeclaration(node)) {
        addSymbol(node.name.text, "type", node, exported);
        if (isModelFile) models.add(node.name.text);
      } else if (ts.isEnumDeclaration(node)) {
        addSymbol(node.name.text, "enum", node, exported);
        if (isModelFile) models.add(node.name.text);
      } else if (ts.isVariableStatement(node)) {
        const varExported = exported;
        for (const decl of node.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name)) continue;
          const name = decl.name.text;
          const init = decl.initializer;
          const isFn =
            !!init &&
            (ts.isArrowFunction(init) ||
              ts.isFunctionExpression(init) ||
              (ts.isCallExpression(init) &&
                ts.isIdentifier(init.expression) &&
                /^(memo|forwardRef)$/.test(init.expression.text)));
          const kind: SymbolInfo["kind"] = isFn
            ? jsxLike && isUppercaseComponent(name)
              ? "component"
              : "function"
            : "const";
          addSymbol(name, kind, decl, varExported);
          if (init && isZodObjectInitializer(init)) models.add(name);
          if (
            init &&
            ts.isNewExpression(init) &&
            ts.isIdentifier(init.expression) &&
            init.expression.text === "Schema"
          ) {
            models.add(name);
          }
        }
      }

      // Environment variable names (never values)
      if (ts.isPropertyAccessExpression(node)) {
        const full = node.getText(sourceFile);
        if (
          full.startsWith("process.env.") ||
          full.startsWith("import.meta.env.")
        ) {
          envVars.add(node.name.text);
        }
      }
      if (
        ts.isElementAccessExpression(node) &&
        ts.isStringLiteral(node.argumentExpression)
      ) {
        const full = node.expression.getText(sourceFile);
        if (full === "process.env" || full === "import.meta.env") {
          envVars.add(node.argumentExpression.text);
        }
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "get" &&
        node.expression.expression.getText(sourceFile) === "Deno.env"
      ) {
        const name = stringArg(node.arguments[0]);
        if (name) envVars.add(name);
      }

      // Express/Fastify/Hono-style route calls
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text.toLowerCase();
        const receiver = node.expression.expression.getText(sourceFile);
        const rootName = receiver.split(".").pop() ?? receiver;
        if (ROUTE_METHODS.includes(method) && ROUTE_RECEIVER_RE.test(rootName)) {
          const routePath = stringArg(node.arguments[0]);
          if (routePath && routePath.startsWith("/")) {
            routes.push({
              method: method === "all" ? "ALL" : method.toUpperCase(),
              path: routePath,
              line: lineOf(node),
              framework: "http",
            });
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sourceFile);

    // Next.js file-based routes
    const nextRoutes = nextRouteFromPath(relPath, exportedNames);
    routes.push(...nextRoutes);

    // De-duplicate symbols by name+kind+line
    const seenSymbols = new Set<string>();
    const uniqueSymbols = symbols.filter((s) => {
      const key = `${s.kind}:${s.name}:${s.line}`;
      if (seenSymbols.has(key)) return false;
      seenSymbols.add(key);
      return true;
    });
    const uniqueRoutes = routes.filter((r, idx, arr) =>
      arr.findIndex((x) => x.method === r.method && x.path === r.path && x.line === r.line) === idx,
    );

    return {
      language: /\.(ts|tsx)$/i.test(relPath) ? "TypeScript" : "JavaScript",
      symbols: uniqueSymbols,
      imports: [...new Set(imports)],
      exports: [...new Set(exports)],
      routes: uniqueRoutes,
      envVars: [...envVars].sort(),
      models: [...models].sort(),
    };
  },
};
