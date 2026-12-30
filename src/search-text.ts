/**
 * Deterministic lexical tokenization for source content and queries.
 *
 * This is deliberately lightweight: no stemming, embeddings, NLP models, or
 * semantic expansion. Identifiers are split on common naming boundaries
 * (camelCase, PascalCase, snake_case, kebab-case, acronym boundaries) and
 * lowercased. A small conservative stopword list removes common filler words
 * while preserving negation and exclusion terms that can change meaning.
 */

export const STOPWORDS = new Set([
  // Common English function/filler words.
  "a", "an", "the", "and", "or", "but", "if", "then", "else", "for", "of", "to",
  "in", "on", "at", "by", "with", "from", "as", "is", "are", "was", "were",
  "be", "been", "being", "do", "does", "did", "how", "what", "where", "when",
  "which", "who", "why", "this", "that", "these", "those", "it", "its", "we",
  "you", "your", "i", "me", "my", "work", "works", "working", "use", "used",
  "using", "can", "could", "should", "would", "will", "about", "into", "over",
  "project", "codebase", "app",
  // Small set of ubiquitous syntax keywords to reduce structural noise.
  "const", "let", "var", "function", "return", "import", "export", "default",
  "class", "interface", "type", "async", "await", "new", "this", "true", "false",
  "null", "undefined", "void", "extends", "implements", "public", "private",
  "protected", "static", "readonly", "try", "catch", "finally", "throw",
  "switch", "case", "break", "continue", "while", "delete", "typeof",
  "instanceof", "super",
]);

const TOKEN_CHUNK_RE = /[A-Za-z0-9]+/g;

function splitIdentifierChunk(chunk: string): string[] {
  const spaced = chunk
    // Split acronym boundaries: HTTPStatus -> HTTP Status
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    // Split lower/digit to upper boundaries: paymentRetry -> payment Retry
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return spaced.split(/\s+/).filter(Boolean);
}

function normalizedToken(raw: string): string | null {
  const term = raw.toLowerCase();
  if (term.length < 2) return null;
  if (STOPWORDS.has(term)) return null;
  return term;
}

/** Tokenize a single source line, preserving meaningful token order. */
export function tokenizeSourceLine(line: string): string[] {
  const out: string[] = [];
  TOKEN_CHUNK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_CHUNK_RE.exec(line)) !== null) {
    for (const part of splitIdentifierChunk(match[0])) {
      const term = normalizedToken(part);
      if (term) out.push(term);
    }
  }
  return out;
}

/** Tokenize arbitrary text into ordered, stopword-filtered lowercase terms. */
export function tokenizeText(text: string): string[] {
  const out: string[] = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) out.push(...tokenizeSourceLine(line));
  return out;
}

/**
 * Normalize a user query into unique meaningful terms in first-seen order.
 * Consistent with source tokenization so query terms match indexed terms.
 */
export function tokenizeQuery(query: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const term of tokenizeText(query)) {
    if (seen.has(term)) continue;
    seen.add(term);
    out.push(term);
  }
  return out;
}

/** Alphanumeric lowercase form used for exact identifier/path comparisons. */
export function normalizeAlnum(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}
