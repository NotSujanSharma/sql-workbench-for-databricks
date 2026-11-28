// Keeps secrets and tokens out of anything we print. Known secret values are
// registered as they are loaded or fetched; pattern rules catch the rest.

const MAX_KNOWN = 200;
const known: string[] = [];

export function registerSecret(value: string | undefined): void {
  if (!value || value.length < 8 || known.includes(value)) {
    return;
  }
  known.push(value);
  if (known.length > MAX_KNOWN) {
    known.shift();
  }
}

const PATTERNS: Array<[RegExp, string]> = [
  // JWTs (Entra ID and Databricks OAuth tokens are JWTs).
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '<redacted-token>'],
  // Databricks personal access tokens and OAuth secrets.
  [/\b(?:dapi|dose|dkea)[a-f0-9]{20,}(?:-\d+)?\b/gi, '<redacted-token>'],
  // Authorization header values.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g, '$1 ***'],
  // SQL such as CREATE ROLE x PASSWORD '...' or ALTER USER x WITH PASSWORD '...'.
  [/\b(password)(\s+)'(?:[^']|'')*'/gi, "$1$2'***'"],
  // password=... in connection strings and form bodies.
  [/\b(password|client_secret|pwd)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;&"',}]+)/gi, '$1$2***'],
  // postgres://user:password@host
  [/(postgres(?:ql)?:\/\/[^:/\s@]+:)[^@\s]+@/gi, '$1***@'],
];

export function redact(text: string): string {
  let out = text;
  for (const value of known) {
    if (out.includes(value)) {
      out = out.split(value).join('***');
    }
  }
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** For the rare place a token must be mentioned: shows only its length. */
export function describeToken(token: string): string {
  return `<token, ${token.length} chars>`;
}
