import type { LanguageAdapter } from "./types.js";
import { emptyAnalysis } from "./types.js";
import { typescriptAdapter } from "./typescript.js";

const adapters: LanguageAdapter[] = [typescriptAdapter];

/** Bump when the analysis/extraction format changes for all adapters. */
export const INDEX_ANALYSIS_VERSION = 2;

/**
 * Analysis is cached per source path: adapters receive `relPath` and may derive
 * path-, extension-, directory-, or configuration-dependent metadata. Cached
 * analysis must not be reused across different paths solely by content hash.
 */
export function analyzerVersionForPath(relPath: string): string {
  const adapter = getLanguageAdapter(relPath);
  const implementation = adapter
    ? `${adapter.id}@${adapter.version ?? "1"}`
    : "file";
  return `${INDEX_ANALYSIS_VERSION}:${implementation}`;
}

export function registerLanguageAdapter(adapter: LanguageAdapter): void {
  if (!adapters.some((a) => a.id === adapter.id)) adapters.push(adapter);
}

export function getLanguageAdapter(relPath: string): LanguageAdapter | null {
  const lower = relPath.toLowerCase();
  return adapters.find((a) => a.extensions.some((ext) => lower.endsWith(ext))) ?? null;
}

const LANGUAGE_BY_EXT: Record<string, string> = {
  ".ts": "TypeScript",
  ".tsx": "TypeScript",
  ".js": "JavaScript",
  ".jsx": "JavaScript",
  ".mjs": "JavaScript",
  ".cjs": "JavaScript",
  ".py": "Python",
  ".go": "Go",
  ".rs": "Rust",
  ".rb": "Ruby",
  ".java": "Java",
  ".cs": "C#",
  ".php": "PHP",
  ".swift": "Swift",
  ".kt": "Kotlin",
  ".css": "CSS",
  ".scss": "CSS",
  ".html": "HTML",
  ".vue": "Vue",
  ".svelte": "Svelte",
  ".prisma": "Prisma",
  ".json": "JSON",
  ".yaml": "YAML",
  ".yml": "YAML",
  ".toml": "TOML",
  ".sh": "Shell",
};

export function languageForPath(relPath: string): string {
  const lower = relPath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return "Unknown";
  return LANGUAGE_BY_EXT[lower.slice(dot)] ?? "Unknown";
}

export function analyzeFile(relPath: string, content: string) {
  const adapter = getLanguageAdapter(relPath);
  if (adapter) {
    try {
      return adapter.analyze(relPath, content);
    } catch {
      return emptyAnalysis(languageForPath(relPath));
    }
  }
  // Unsupported languages get deterministic file-level discovery only.
  return emptyAnalysis(languageForPath(relPath));
}

export type { LanguageAdapter } from "./types.js";
