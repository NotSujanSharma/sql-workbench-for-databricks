import { firstKeyword, keywords, splitStatements } from '../sqlText';

export type GuardResult = { ok: true; statement: string; mayWrite: boolean } | { ok: false; reason: string };

/** Statements that only read, by their first keyword. */
const READ_FIRST = new Set(['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'VALUES', 'TABLE', 'FROM', 'LIST']);

/**
 * Words that mean a statement can change data, schema or permissions even after a read-only
 * first keyword (for example WITH ... INSERT INTO), wherever they appear outside strings,
 * comments and `quoted` names. Everything that does not start with a READ_FIRST keyword is
 * treated as a write anyway. Databricks SQL has no read-only transaction to fall back on, so
 * these checks are the guard; a read-only identity is the stronger protection.
 */
const WRITE_WORDS = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'CREATE', 'DROP', 'ALTER', 'TRUNCATE', 'GRANT', 'REVOKE', 'OPTIMIZE', 'VACUUM', 'RESTORE',
  'MSCK', 'EXECUTE', 'UNDROP', 'REORG', 'FSCK',
]);

/** Functions that reach outside the warehouse (HTTP calls, JVM reflection). */
const SIDE_EFFECT_FUNCTIONS = /\b(http_request|reflect|java_method|try_reflect)\s*\(/i;

/** Checks SQL sent by an AI agent before it runs. */
export function checkAiSql(sql: string): GuardResult {
  const statements = splitStatements(sql ?? '');
  if (statements.length === 0) {
    return { ok: false, reason: 'The SQL is empty.' };
  }
  if (statements.length > 1) {
    return { ok: false, reason: `Send one SQL statement per call (got ${statements.length}).` };
  }
  const statement = statements[0].text;
  const first = firstKeyword(statement);
  if (first === 'USE') {
    return {
      ok: false,
      reason: 'USE has no effect between calls: each statement runs on its own. Pass the catalog and schema arguments instead, or use three-part names (catalog.schema.table).',
    };
  }
  const words = keywords(statement);
  const mayWrite = !READ_FIRST.has(first) || words.some((w) => WRITE_WORDS.has(w)) || SIDE_EFFECT_FUNCTIONS.test(statements[0].code);
  return { ok: true, statement, mayWrite };
}

/** Matches a connection name against dbsqlWorkbench.mcp.allowedConnections. */
export function isConnectionAllowed(name: string, allowed: readonly string[]): boolean {
  const wanted = name.trim().toLowerCase();
  return allowed.some((entry) => entry.trim() === '*' || entry.trim().toLowerCase() === wanted);
}
