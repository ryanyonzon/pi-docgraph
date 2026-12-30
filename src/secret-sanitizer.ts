/**
 * Deterministic, in-memory sanitization of recognized inline credential
 * patterns before source content is tokenized for the search index.
 *
 * This is pattern-based protection, not a comprehensive secret scanner. It is
 * intentionally conservative: recognizable credentials and sensitive
 * assignments are removed while surrounding identifiers, line structure, and
 * ordinary identifiers/hashes/checksums are preserved. Original source files
 * are never modified and sanitized content is never persisted.
 */

const SENSITIVE_IDENTIFIER =
  "[A-Za-z0-9_$]*(?:token|secret|password|passwd|credentials?|api[_-]?key|private[_-]?key|access[_-]?key|secret[_-]?key)";

const VALUE_PATTERN =
  "(\"(?:[^\"\\\\\\r\\n]|\\\\.)*\"|'(?:[^'\\\\\\r\\n]|\\\\.)*'|`(?:[^`\\\\\\r\\n]|\\\\.)*`|[^\\r\\n,;}\\]]+)";

const ASSIGNMENT_RE = new RegExp(
  `(^|[^A-Za-z0-9_$])(["']?)(${SENSITIVE_IDENTIFIER})\\2(\\s*)` +
    `(?:(:\\s*[A-Za-z_$][\\w$.<>\\[\\]|, ?]*\\s*=\\s*)|([:=]\\s*))${VALUE_PATTERN}`,
  "gim",
);

const AUTHORIZATION_HEADER_RE =
  /(^|[^A-Za-z0-9_$-])(["']?)((?:proxy-)?authorization|x-api-key|api-key|x-auth-token|x-access-token)\2(\s*:\s*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\r\n;]+)/gim;

const BEARER_RE = /\b(Bearer)\s+([A-Za-z0-9._~+/=-]{8,})/gi;
const BASIC_RE = /\b(Basic)\s+([A-Za-z0-9+/=]{8,})/gi;
const URL_CREDENTIALS_RE = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s/@"']+?)@/g;
const SENSITIVE_QUERY_RE =
  /([?&])((?:access|refresh|id|auth|bearer)[_-]?token|token|api[_-]?key|apikey|secret|password|passwd|client[_-]?secret|auth|authorization|signature|sig)=([^&#\s"'`<>]+)/gi;

const PROVIDER_TOKEN_PATTERNS: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9_-]{10,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_-]{10,}\b/g,
  /\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b/g,
  /\bsk_(?:live|test)_[A-Za-z0-9_-]{10,}\b/g,
  /\brk_(?:live|test)_[A-Za-z0-9_-]{10,}\b/g,
  /\bwhsec_[A-Za-z0-9_-]{10,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bxapp-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bya29\.[0-9A-Za-z_-]{16,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{12,}\b/g,
  /\bnpm_[A-Za-z0-9]{16,}\b/g,
  /\bpypi-[A-Za-z0-9_-]{16,}\b/g,
  /\bSG\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/g,
  /\bSK[0-9a-fA-F]{32}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b/g,
];

const PEM_BLOCK_RE =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g;
const PEM_UNTERMINATED_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*$/;

function blankPreservingNewlines(value: string): string {
  return value.replace(/[^\r\n]/g, " ");
}

function unquote(value: string): { quoted: boolean; inner: string } {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' || first === "'" || first === "`") && last === first) {
      return { quoted: true, inner: value.slice(1, -1) };
    }
  }
  return { quoted: false, inner: value };
}

function looksLikeEnvironmentReference(value: string): boolean {
  return /^(?:process\.env|import\.meta\.env|os\.environ|env\.|Deno\.env|System\.getenv)/.test(
    value,
  );
}

function shouldRedactAssignmentValue(
  rawValue: string,
  matchPrefix: string,
): boolean {
  const { quoted, inner } = unquote(rawValue);
  if (inner.trim().length === 0) return false;
  if (looksLikeEnvironmentReference(inner)) return false;
  if (/^\$\{[^}\r\n]*\}$/.test(inner) || /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(inner)) {
    return false;
  }
  if (quoted) return true;

  if (/^(?:null|undefined|true|false|nan)$/i.test(inner)) return false;
  // Avoid redacting ordinary code expressions assigned to a sensitive name
  // (e.g. `password = hashPassword(input)` or `token = this.sign()`).
  if (/[(){}[\]]/.test(inner)) return false;
  if (
    /^(?:this|self|config|options|opts|props|params|req|request|ctx|context|env|settings)\./.test(
      inner,
    )
  ) {
    return false;
  }
  if (
    /\b(?:const|let|var)\b/.test(matchPrefix) &&
    /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(inner)
  ) {
    return false;
  }
  return true;
}

function sanitizePemBlocks(content: string): string {
  let out = content.replace(PEM_BLOCK_RE, (block) => blankPreservingNewlines(block));
  out = out.replace(PEM_UNTERMINATED_RE, (block) => blankPreservingNewlines(block));
  return out;
}

function sanitizeAuthorizationHeaders(content: string): string {
  return content.replace(
    AUTHORIZATION_HEADER_RE,
    (match, prefix: string, quote: string, name: string, separator: string, value: string) => {
      const { inner } = unquote(value);
      if (inner.trim().length === 0) return match;
      return `${prefix}${quote}${name}${quote}${separator}""`;
    },
  );
}

function looksLikeBearerOrBasicToken(
  scheme: string,
  token: string,
): boolean {
  if (token.length >= 32) return true;
  if (/[0-9._~+/=-]/.test(token)) return true;
  if (/[a-z]/.test(token) && /[A-Z]/.test(token)) return true;
  if (scheme.toLowerCase() === "basic" && token.length >= 12) return true;
  return false;
}

function sanitizeAuthorizationSchemes(content: string): string {
  let out = content.replace(
    BEARER_RE,
    (match, scheme: string, token: string) => {
      if (!looksLikeBearerOrBasicToken(scheme, token)) return match;
      return `${scheme} ""`;
    },
  );
  out = out.replace(
    BASIC_RE,
    (match, scheme: string, token: string) => {
      if (!looksLikeBearerOrBasicToken(scheme, token)) return match;
      return `${scheme} ""`;
    },
  );
  return out;
}

function sanitizeUrlsAndQueryParams(content: string): string {
  let out = content.replace(
    URL_CREDENTIALS_RE,
    (_match, scheme: string) => `${scheme}""@`,
  );
  out = out.replace(
    SENSITIVE_QUERY_RE,
    (match, separator: string, name: string, value: string) => {
      if (value.length === 0) return match;
      return `${separator}${name}=""`;
    },
  );
  return out;
}

function sanitizeProviderTokens(content: string): string {
  let out = content;
  for (const pattern of PROVIDER_TOKEN_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, () => `""`);
  }
  return out;
}

function sanitizeSensitiveAssignments(content: string): string {
  return content.replace(ASSIGNMENT_RE, (match, ...args: unknown[]) => {
    const value = args[6] as string;
    if (typeof value !== "string" || value.length === 0) return match;
    const prefix = match.slice(0, match.length - value.length);
    if (!shouldRedactAssignmentValue(value, prefix)) return match;
    return `${prefix}""`;
  });
}

/**
 * Remove recognized inline credentials while preserving line count and
 * surrounding non-sensitive identifiers. The input string is not modified.
 */
export function sanitizeSearchContent(content: string): string {
  let out = sanitizePemBlocks(content);
  out = sanitizeAuthorizationHeaders(out);
  out = sanitizeAuthorizationSchemes(out);
  out = sanitizeUrlsAndQueryParams(out);
  out = sanitizeSensitiveAssignments(out);
  out = sanitizeProviderTokens(out);
  return out;
}
