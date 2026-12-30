/**
 * Shared deterministic file eligibility policy for structural indexing and
 * source-content search. Discovery exclusions (gitignore, config, secrets,
 * binaries, lockfiles, symlinks) are applied by scan.ts before these checks.
 */

const CODE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".go", ".rs", ".rb", ".java", ".cs", ".php",
  ".swift", ".kt", ".vue", ".svelte", ".css", ".html", ".prisma", ".sh",
]);

/** Additional implementation text artifacts searched lexically, not AST-indexed. */
const SEARCH_EXTRA_EXTENSIONS = new Set([
  ".sql", ".json", ".yaml", ".yml", ".toml",
]);

export const CONFIG_FILE_RE =
  /(^|\/)(package\.json|tsconfig[^/]*\.json|jsconfig\.json|[^/]*\.config\.(ts|js|mjs|cjs|json)|\.eslintrc[^/]*|pyproject\.toml|Cargo\.toml|go\.mod|Dockerfile|docker-compose[^/]*|Makefile|prisma\/schema\.prisma)$/i;

export function isConfigPath(relPath: string): boolean {
  return CONFIG_FILE_RE.test(relPath);
}

function extensionOf(relPath: string): string {
  const lower = relPath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot >= 0 ? lower.slice(dot) : "";
}

/** Files included in the structural code/config index. */
export function isIndexable(relPath: string): boolean {
  if (/\.(md|mdx)$/i.test(relPath)) return false;
  if (CODE_EXTENSIONS.has(extensionOf(relPath))) return true;
  if (isConfigPath(relPath)) return true;
  return false;
}

/**
 * Files whose text content is eligible for lexical source-content search.
 * Markdown documentation is handled by the manifest, not this index.
 */
export function isSearchablePath(relPath: string): boolean {
  if (/\.(md|mdx)$/i.test(relPath)) return false;
  if (isIndexable(relPath)) return true;
  return SEARCH_EXTRA_EXTENSIONS.has(extensionOf(relPath));
}

export function isTestPath(relPath: string): boolean {
  return (
    /(^|\/)(__tests__|tests?)\//.test(relPath) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/i.test(relPath)
  );
}
