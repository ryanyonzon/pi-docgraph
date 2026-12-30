import type { RouteInfo, SymbolInfo } from "../types.js";

export interface FileAnalysis {
  language: string;
  symbols: SymbolInfo[];
  imports: string[];
  exports: string[];
  routes: RouteInfo[];
  envVars: string[];
  models: string[];
}

export interface LanguageAdapter {
  id: string;
  /** Bump when analysis behavior changes to invalidate cached AST results. */
  version?: string;
  extensions: string[];
  /**
   * Analyzer output may depend on `relPath` (extension, directory, routes,
   * model classification) in addition to `content`. Callers cache results by
   * source path and do not reuse them across paths by content hash alone.
   */
  analyze(relPath: string, content: string): FileAnalysis;
}

export function emptyAnalysis(language: string): FileAnalysis {
  return {
    language,
    symbols: [],
    imports: [],
    exports: [],
    routes: [],
    envVars: [],
    models: [],
  };
}
