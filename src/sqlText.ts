// Just enough Databricks SQL lexing for statement boundaries, the statement under the cursor
// and autocomplete. It understands comments, '...' and "..." strings (with backslash escapes),
// raw strings, `backtick` identifiers and BEGIN ... END blocks. It is not a parser.

export type TokenType = 'space' | 'word' | 'comment' | 'string' | 'ident' | 'semicolon' | 'other';

export interface Token {
  type: TokenType;
  start: number;
  end: number;
  /** False for a string, quoted identifier or comment that runs to the end of the text. */
  closed: boolean;
}

const WORD = /[A-Za-z0-9_\u0080-￿]/;
const SPACE = /\s/;

/** Splits SQL into tokens. Every character belongs to exactly one token. */
export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  const n = sql.length;
  let i = 0;
  const push = (type: TokenType, start: number, end: number, closed = true) => tokens.push({ type, start, end, closed });

  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    const start = i;

    if (SPACE.test(ch)) {
      while (i < n && SPACE.test(sql[i])) i++;
      push('space', start, i);
      continue;
    }

    if (ch === '-' && next === '-') {
      const newline = sql.indexOf('\n', i);
      i = newline < 0 ? n : newline;
      push('comment', start, i, newline >= 0);
      continue;
    }

    if (ch === '/' && next === '*') {
      // Bracketed comments nest in Databricks SQL.
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      push('comment', start, i, depth === 0);
      continue;
    }

    if (ch === "'" || ch === '"') {
      const prev = tokens[tokens.length - 1];
      // r'...' and R"..." are raw strings: a backslash is just a character.
      const raw = !!prev && prev.type === 'word' && prev.end === i && /^[rR]$/.test(sql.slice(prev.start, prev.end));
      if (raw) {
        tokens.pop();
      }
      let closed = false;
      i++;
      while (i < n) {
        if (!raw && sql[i] === '\\') {
          i += 2;
          continue;
        }
        if (sql[i] === ch) {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      push('string', raw ? prev.start : start, Math.min(i, n), closed);
      continue;
    }

    if (ch === '`') {
      let closed = false;
      i++;
      while (i < n) {
        if (sql[i] === '`') {
          if (sql[i + 1] === '`') {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      push('ident', start, Math.min(i, n), closed);
      continue;
    }

    if (ch === ';') {
      i++;
      push('semicolon', start, i);
      continue;
    }

    if (WORD.test(ch)) {
      while (i < n && WORD.test(sql[i])) i++;
      push('word', start, i);
      continue;
    }

    i++;
    push('other', start, i);
  }
  return tokens;
}

export interface SqlStatement {
  /** Statement text without the trailing semicolon, including leading comments. */
  text: string;
  /** Statement text with comments removed and whitespace collapsed. */
  code: string;
  /** Offset of the first non-space character (a comment counts). */
  start: number;
  /** Offset just after the terminating semicolon, or the end of the text. */
  end: number;
}

/** Words after END that close a scripting construct other than BEGIN or a CASE expression. */
const END_TARGETS = new Set(['IF', 'WHILE', 'LOOP', 'REPEAT', 'FOR']);
/** BEGIN followed by one of these is not a compound statement. */
const NOT_A_BLOCK = new Set([';', '', 'TRANSACTION', 'WORK']);

/** The next word (upper-cased) or semicolon after token `from`, skipping spaces and comments. */
function nextSignificant(tokens: Token[], from: number, sql: string): string {
  for (let j = from; j < tokens.length; j++) {
    const t = tokens[j];
    if (t.type === 'space' || t.type === 'comment') {
      continue;
    }
    return t.type === 'word' ? sql.slice(t.start, t.end).toUpperCase() : sql.slice(t.start, t.end);
  }
  return '';
}

/**
 * Splits SQL at semicolons. Inside a BEGIN ... END compound statement (SQL scripting) the
 * semicolons belong to the block: BEGIN and CASE open, END closes (END IF, END WHILE and so
 * on close constructs that were never counted, and END CASE closes a CASE statement).
 */
export function splitStatements(sql: string): SqlStatement[] {
  const statements: SqlStatement[] = [];
  const tokens = tokenize(sql);
  const blocks: string[] = [];
  let skipCase = false;
  let first = -1;
  let code = '';
  const flush = (textEnd: number, end: number) => {
    const normalized = code.replace(/\s+/g, ' ').trim();
    if (normalized && first >= 0) {
      statements.push({ text: sql.slice(first, textEnd).trim(), code: normalized, start: first, end });
    }
    first = -1;
    code = '';
    blocks.length = 0;
    skipCase = false;
  };
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.type === 'semicolon' && blocks.length === 0) {
      flush(t.start, t.end);
      continue;
    }
    if (t.type === 'word') {
      const word = sql.slice(t.start, t.end).toUpperCase();
      if (word === 'BEGIN') {
        if (!NOT_A_BLOCK.has(nextSignificant(tokens, k + 1, sql))) {
          blocks.push('BEGIN');
        }
      } else if (blocks.length && word === 'CASE') {
        if (skipCase) {
          skipCase = false;
        } else {
          blocks.push('CASE');
        }
      } else if (blocks.length && word === 'END') {
        const next = nextSignificant(tokens, k + 1, sql);
        if (next === 'CASE') {
          blocks.pop();
          skipCase = true;
        } else if (!END_TARGETS.has(next)) {
          blocks.pop();
        }
      }
    }
    if (t.type !== 'space' && first < 0) {
      first = t.start;
    }
    code += t.type === 'comment' ? ' ' : sql.slice(t.start, t.end);
  }
  flush(sql.length, sql.length);
  return statements;
}

export function countStatements(sql: string): number {
  return splitStatements(sql).length;
}

/**
 * The statement to run for a cursor offset: the one containing it; in the gap after a
 * statement on the same line, that statement; otherwise the next one, else the previous.
 */
export function statementAt(sql: string, offset: number): SqlStatement | undefined {
  const statements = splitStatements(sql);
  const inside = statements.find((s) => offset >= s.start && offset < s.end) ?? statements.find((s) => offset === s.end);
  if (inside) {
    return inside;
  }
  const previous = [...statements].reverse().find((s) => s.end <= offset);
  const next = statements.find((s) => s.start >= offset);
  if (previous && !sql.slice(previous.end, offset).includes('\n')) {
    return previous;
  }
  return next ?? previous;
}

/** The first keyword of a statement, upper-cased, skipping comments and opening parentheses. */
export function firstKeyword(sql: string): string {
  const statement = splitStatements(sql)[0];
  if (!statement) {
    return '';
  }
  const match = /^[\s(]*([A-Za-z]+)/.exec(statement.code);
  return match ? match[1].toUpperCase() : '';
}

/** The words of SQL outside strings, quoted names and comments, upper-cased. */
export function keywords(sql: string): string[] {
  return tokenize(sql)
    .filter((t) => t.type === 'word')
    .map((t) => sql.slice(t.start, t.end).toUpperCase());
}

/**
 * Where Databricks reports an error, as "line 1, pos 7" or "line 1 pos 7" in the message:
 * the line is 1-based, the position 0-based within the line. Returns the offset in `sql`.
 */
export function errorOffset(sql: string, message: string): number | undefined {
  const match = /\bline (\d+),? pos (\d+)\b/i.exec(message);
  if (!match) {
    return undefined;
  }
  const line = Number(match[1]);
  const pos = Number(match[2]);
  const lines = sql.split('\n');
  if (line < 1 || line > lines.length) {
    return undefined;
  }
  const lineStart = lines.slice(0, line - 1).reduce((sum, l) => sum + l.length + 1, 0);
  return Math.min(lineStart + Math.min(pos, lines[line - 1].length), sql.length);
}

/** Unquotes a `backtick` identifier; other words are returned as they are. */
export function unquoteIdent(text: string): string {
  return text.startsWith('`') && text.endsWith('`') && text.length >= 2 ? text.slice(1, -1).replace(/``/g, '`') : text;
}

/**
 * The catalog and/or schema a `USE ...` (or `SET CATALOG` / `SET SCHEMA`) statement switches
 * to, or undefined for any other statement.
 */
export function parseUse(sql: string): { catalog?: string; schema?: string } | undefined {
  const tokens = tokenize(sql).filter((t) => t.type !== 'space' && t.type !== 'comment');
  const text = (t: Token) => sql.slice(t.start, t.end);
  const upper = (t: Token | undefined) => (t && t.type === 'word' ? text(t).toUpperCase() : '');
  let k = 0;
  const verb = upper(tokens[k]);
  if (verb !== 'USE' && verb !== 'SET') {
    return undefined;
  }
  k++;
  let kind = upper(tokens[k]);
  if (verb === 'SET' && kind !== 'CATALOG' && kind !== 'SCHEMA') {
    return undefined;
  }
  if (['CATALOG', 'SCHEMA', 'DATABASE', 'NAMESPACE'].includes(kind) && tokens.length > k + 1) {
    k++;
  } else {
    kind = 'SCHEMA';
  }
  const parts: string[] = [];
  while (k < tokens.length) {
    const t = tokens[k];
    if (t.type === 'word') {
      parts.push(text(t));
    } else if (t.type === 'ident' && t.closed) {
      parts.push(unquoteIdent(text(t)));
    } else if (t.type === 'string' && t.closed && verb === 'SET') {
      parts.push(text(t).slice(1, -1));
    } else {
      return undefined;
    }
    k++;
    if (k < tokens.length && text(tokens[k]) === '.') {
      k++;
      continue;
    }
    break;
  }
  if (k < tokens.length || parts.length === 0 || parts.some((p) => !p)) {
    return undefined;
  }
  if (kind === 'CATALOG') {
    return parts.length === 1 ? { catalog: parts[0] } : undefined;
  }
  if (parts.length === 1) {
    return { schema: parts[0] };
  }
  return parts.length === 2 ? { catalog: parts[0], schema: parts[1] } : undefined;
}
