export interface ResultField {
  name: string;
  /** The Databricks SQL type, for example INT, STRING, DECIMAL(10,2) or ARRAY<STRING>. */
  type: string;
}

export interface StatementResult {
  /** The statement's first keyword, for example SELECT, INSERT, CREATE. */
  command: string;
  /** Rows in the result, when Databricks reports it. */
  rowCount: number | null;
  fields: ResultField[];
  rows: unknown[][];
  /** True when more rows were available than were fetched. */
  truncated: boolean;
  /** The Databricks statement ID, to find the query in the workspace's query history. */
  statementId?: string;
}

const NUMERIC_TYPE = /^(TINYINT|BYTE|SMALLINT|SHORT|INT|INTEGER|BIGINT|LONG|FLOAT|REAL|DOUBLE|DECIMAL|DEC|NUMERIC)\b/i;

export function isNumericType(type: string): boolean {
  return NUMERIC_TYPE.test(type.trim());
}

export function formatValue(value: unknown): string {
  if (value === null || value === undefined) {
    return 'NULL';
  }
  if (typeof value === 'string') {
    return value.replace(/\r?\n/g, '↵').replace(/\t/g, ' ');
  }
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

function clip(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, Math.max(1, width - 1))}…` : text;
}

/** An aligned text table for the output channel. */
export function formatTable(fields: ResultField[], rows: unknown[][], maxColumnWidth = 60): string {
  if (fields.length === 0) {
    return '';
  }
  const header = fields.map((f) => clip(f.name, maxColumnWidth));
  const body = rows.map((row) => fields.map((_, i) => clip(formatValue(row[i]), maxColumnWidth)));
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((r) => r[i].length)));
  const numeric = fields.map((f) => isNumericType(f.type));

  const lines: string[] = [];
  lines.push(' ' + header.map((h, i) => h.padEnd(widths[i])).join(' | '));
  lines.push(widths.map((w) => '-'.repeat(w + 2)).join('+'));
  for (const row of body) {
    lines.push(' ' + row.map((cell, i) => (numeric[i] && cell !== 'NULL' ? cell.padStart(widths[i]) : cell.padEnd(widths[i]))).join(' | '));
  }
  return lines.map((l) => l.trimEnd()).join('\n');
}

/** One result block for the output channel: table (if any) plus a summary line. */
export function formatStatementResult(result: StatementResult, maxColumnWidth = 60): string {
  const parts: string[] = [];
  if (result.fields.length > 0) {
    parts.push(formatTable(result.fields, result.rows, maxColumnWidth));
    const n = result.rows.length;
    parts.push(
      result.truncated
        ? `(first ${n} row${n === 1 ? '' : 's'} shown; more rows are available. Change dbsqlWorkbench.maxRows to see more.)`
        : `(${n} row${n === 1 ? '' : 's'})`,
    );
  } else {
    parts.push(commandSummary(result));
  }
  return parts.join('\n');
}

/** A one-line summary for statements without a result table. */
export function commandSummary(result: StatementResult): string {
  return result.command ? `${result.command}: OK` : 'OK';
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  const text = typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(fields: ResultField[], rows: unknown[][]): string {
  const lines = [fields.map((f) => csvCell(f.name)).join(',')];
  for (const row of rows) {
    lines.push(fields.map((_, i) => csvCell(row[i])).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

/** A statement result shaped for the results grid webview (plain JSON). */
export interface StatementView {
  command: string;
  summary: string;
  rowCount: number | null;
  truncated: boolean;
  columns: Array<{ name: string; type: string; numeric: boolean }>;
  rows: unknown[][];
}

export function toStatementView(result: StatementResult): StatementView {
  return {
    command: result.command || 'OK',
    summary: result.fields.length
      ? `${result.rows.length}${result.truncated ? '+' : ''} row${result.rows.length === 1 ? '' : 's'}`
      : commandSummary(result),
    rowCount: result.rowCount,
    truncated: result.truncated,
    columns: result.fields.map((f) => ({ name: f.name, type: f.type, numeric: isNumericType(f.type) })),
    rows: result.rows.map((row) => row.map((v) => (v === undefined ? null : typeof v === 'object' && v !== null ? formatValue(v) : v))),
  };
}
