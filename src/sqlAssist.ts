// Autocomplete and hover logic for Databricks SQL files. Works on tokens (see sqlText.ts) and
// a catalog interface, so it needs neither VS Code nor a workspace to test. Names are matched
// case-insensitively, as Databricks does.
import { CatalogInfo, ColumnInfo, isViewType, quoteIdent, SchemaInfo, TableInfo, tableTypeLabel } from './catalog';
import { Token, tokenize, unquoteIdent } from './sqlText';

export interface CatalogView {
  /** The catalog and schema unqualified names resolve against, when known. */
  current(): { catalog?: string; schema?: string };
  catalogs(): Promise<CatalogInfo[]>;
  schemas(catalog: string): Promise<SchemaInfo[]>;
  tables(catalog: string, schema: string): Promise<TableInfo[]>;
  /** A table or view with its columns. */
  table(catalog: string, schema: string, name: string): Promise<TableInfo>;
}

export interface TableRef {
  catalog?: string;
  schema?: string;
  table: string;
  alias?: string;
}

export type CompletionContext =
  | { kind: 'none' }
  /** After `a.`, `a.b.` or `a.b.c.`: members of a catalog, schema, table or alias. */
  | { kind: 'member'; qualifier: string[]; prefix: string }
  /** Where a table name goes: after FROM, JOIN, UPDATE, INTO, TABLE, DESCRIBE and so on. */
  | { kind: 'table'; prefix: string }
  | { kind: 'any'; prefix: string };

export type SuggestionKind = 'catalog' | 'schema' | 'table' | 'view' | 'column' | 'keyword';

export interface Suggestion {
  label: string;
  kind: SuggestionKind;
  insertText: string;
  /** What the editor matches the typed text against. */
  filterText: string;
  sortText: string;
  detail?: string;
  documentation?: string;
}

const TABLE_KEYWORDS = new Set(['from', 'join', 'update', 'into', 'table', 'truncate', 'describe', 'desc', 'detail', 'history', 'optimize', 'vacuum']);
const CLAUSE_WORDS = new Set(['select', 'from', 'where', 'group', 'order', 'having', 'qualify', 'limit', 'offset', 'set', 'values', 'on', 'join', 'union', 'with', 'using']);
const ALIAS_STOP = new Set([
  'where', 'join', 'left', 'right', 'inner', 'outer', 'full', 'cross', 'natural', 'semi', 'anti', 'on', 'using', 'group', 'order', 'limit',
  'offset', 'having', 'qualify', 'set', 'values', 'union', 'intersect', 'except', 'minus', 'window', 'lateral', 'tablesample', 'select',
  'pivot', 'unpivot', 'version', 'timestamp', 'cluster', 'distribute', 'sort', 'partition', 'when', 'matched', 'then', 'as', 'with',
]);
const REF_KEYWORDS = new Set(['from', 'join', 'update', 'into', 'using']);

export const KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT JOIN', 'INNER JOIN', 'FULL OUTER JOIN', 'CROSS JOIN', 'LEFT ANTI JOIN', 'LEFT SEMI JOIN', 'ON',
  'USING', 'GROUP BY', 'ORDER BY', 'HAVING', 'QUALIFY', 'LIMIT', 'OFFSET', 'DISTINCT', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'IS NULL',
  'IS NOT NULL', 'IN', 'EXISTS', 'BETWEEN', 'LIKE', 'ILIKE', 'RLIKE', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'WITH', 'UNION ALL',
  'INSERT INTO', 'INSERT OVERWRITE', 'VALUES', 'UPDATE', 'SET', 'DELETE FROM', 'MERGE INTO', 'WHEN MATCHED THEN', 'WHEN NOT MATCHED THEN',
  'CREATE TABLE', 'CREATE OR REPLACE TABLE', 'CREATE VIEW', 'CREATE OR REPLACE VIEW', 'ALTER TABLE', 'DROP TABLE', 'DESCRIBE TABLE',
  'DESCRIBE DETAIL', 'DESCRIBE HISTORY', 'SHOW TABLES', 'SHOW SCHEMAS', 'SHOW CATALOGS', 'SHOW CREATE TABLE', 'USE CATALOG', 'USE SCHEMA',
  'EXPLAIN', 'OPTIMIZE', 'VACUUM', 'ZORDER BY', 'PARTITIONED BY', 'CLUSTER BY', 'TBLPROPERTIES', 'VERSION AS OF', 'TIMESTAMP AS OF',
  'PIVOT', 'UNPIVOT', 'LATERAL VIEW', 'EXPLODE', 'COUNT(*)', 'COALESCE', 'CURRENT_DATE()', 'CURRENT_TIMESTAMP()', 'DATE_TRUNC',
  'ASC', 'DESC', 'TRUE', 'FALSE',
];

const lower = (s: string) => s.toLowerCase();
const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** Identifier text without backticks. Case is kept; comparisons ignore it. */
export function unquote(text: string): string {
  if (text.startsWith('`') && !(text.length > 1 && text.endsWith('`'))) {
    return text.slice(1).replace(/``/g, '`');
  }
  return unquoteIdent(text);
}

/** Tokens of the statement around `offset`: all of it, and the part before the cursor (a token crossing the cursor is cut there). */
export function statementTokens(sql: string, offset: number): { before: Token[]; all: Token[] } {
  const tokens = tokenize(sql);
  let from = 0;
  let to = tokens.length;
  tokens.forEach((t, i) => {
    if (t.type === 'semicolon') {
      if (t.end <= offset) from = i + 1;
      else if (to === tokens.length && t.start >= offset) to = i;
    }
  });
  const all = tokens.slice(from, to);
  const before: Token[] = [];
  for (const t of all) {
    if (t.start >= offset) break;
    before.push(t.end > offset ? { ...t, end: offset, closed: t.type === 'word' || t.type === 'space' || t.type === 'other' } : t);
  }
  return { before, all };
}

function isName(t: Token | undefined): boolean {
  return !!t && (t.type === 'word' || (t.type === 'ident' && t.closed));
}

/** Walks back over up to three `name.` pairs ending just before index `dotIndex` (the last dot). */
function qualifierBefore(sql: string, tokens: Token[], dotIndex: number): string[] {
  const parts: string[] = [];
  let j = dotIndex;
  while (j >= 1 && tokens[j].type === 'other' && sql.slice(tokens[j].start, tokens[j].end) === '.' && isName(tokens[j - 1]) && parts.length < 3) {
    parts.unshift(unquote(sql.slice(tokens[j - 1].start, tokens[j - 1].end)));
    j -= 2;
  }
  return parts;
}

/** The nearest clause keyword before index k, ignoring anything inside parentheses. */
function clauseBefore(sql: string, tokens: Token[], k: number): string | undefined {
  let depth = 0;
  for (let i = k; i >= 0; i--) {
    const text = sql.slice(tokens[i].start, tokens[i].end);
    if (tokens[i].type === 'other' && text === ')') depth++;
    else if (tokens[i].type === 'other' && text === '(') depth = Math.max(0, depth - 1);
    else if (depth === 0 && tokens[i].type === 'word' && CLAUSE_WORDS.has(lower(text))) return lower(text);
  }
  return undefined;
}

export function completionContext(sql: string, offset: number): CompletionContext {
  const { before } = statementTokens(sql, offset);
  const last = before[before.length - 1];
  const text = (t: Token) => sql.slice(t.start, t.end);
  if (last && last.end === offset && !last.closed && (last.type === 'string' || last.type === 'comment')) {
    return { kind: 'none' };
  }
  let i = before.length - 1;
  let prefix = '';
  if (last && last.end === offset && (last.type === 'word' || (last.type === 'ident' && !last.closed))) {
    prefix = unquote(text(last));
    i--;
  }
  if (i >= 0 && before[i].type === 'other' && text(before[i]) === '.') {
    const qualifier = qualifierBefore(sql, before, i);
    if (qualifier.length) {
      return { kind: 'member', qualifier, prefix };
    }
  }
  let k = i;
  while (k >= 0 && (before[k].type === 'space' || before[k].type === 'comment')) k--;
  const prev = before[k];
  if (prev && prev.type === 'word' && TABLE_KEYWORDS.has(lower(text(prev)))) {
    return { kind: 'table', prefix };
  }
  if (prev && prev.type === 'other' && text(prev) === ',' && clauseBefore(sql, before, k - 1) === 'from') {
    return { kind: 'table', prefix };
  }
  return { kind: 'any', prefix };
}

/** Tables a statement refers to, with their aliases: FROM a x, c.s.b AS y, JOIN c, UPDATE d, INTO e, MERGE ... USING f. */
export function tableRefs(sql: string, tokens: Token[]): TableRef[] {
  const code = tokens.filter((t) => t.type !== 'space' && t.type !== 'comment');
  const text = (t: Token | undefined) => (t ? sql.slice(t.start, t.end) : '');
  const refs: TableRef[] = [];
  const readName = (j: number): { parts: string[]; next: number } | undefined => {
    if (!isName(code[j]) || (code[j].type === 'word' && ALIAS_STOP.has(lower(text(code[j]))))) return undefined;
    const parts = [unquote(text(code[j]))];
    let next = j + 1;
    while (text(code[next]) === '.' && parts.length < 3) {
      // "schema." still being typed is not a table yet.
      if (!isName(code[next + 1])) return undefined;
      parts.push(unquote(text(code[next + 1])));
      next += 2;
    }
    return { parts, next };
  };
  for (let i = 0; i < code.length; i++) {
    const keyword = code[i].type === 'word' ? lower(text(code[i])) : '';
    if (!REF_KEYWORDS.has(keyword)) continue;
    let j = i + 1;
    if (keyword === 'into' && lower(text(code[j])) === 'table') j++;
    for (;;) {
      const read = readName(j);
      // A function call such as range(10) or read_files(...) is not a table (but INSERT INTO t (cols) is).
      if (!read || (keyword !== 'into' && text(code[read.next]) === '(')) break;
      j = read.next;
      if (lower(text(code[j])) === 'as') j++;
      let alias: string | undefined;
      if (isName(code[j]) && !(code[j].type === 'word' && ALIAS_STOP.has(lower(text(code[j]))))) {
        alias = unquote(text(code[j]));
        j++;
      }
      const [a, b, c] = read.parts;
      refs.push(
        read.parts.length === 3 ? { catalog: a, schema: b, table: c, alias } : read.parts.length === 2 ? { schema: a, table: b, alias } : { table: a, alias },
      );
      if (keyword === 'from' && text(code[j]) === ',') {
        j++;
        continue;
      }
      break;
    }
  }
  return refs;
}

/** Finds a table by up to three name parts, filling in the current catalog and schema. */
async function resolveTable(view: CatalogView, catalog: string | undefined, schema: string | undefined, name: string): Promise<TableInfo | undefined> {
  const current = view.current();
  const c = catalog ?? current.catalog;
  const s = schema ?? current.schema;
  if (!c || !s) return undefined;
  const found = (await view.tables(c, s).catch(() => [] as TableInfo[])).find((t) => same(t.name, name));
  return found ? view.table(found.catalog, found.schema, found.name).catch(() => found) : undefined;
}

function refTable(view: CatalogView, ref: TableRef): Promise<TableInfo | undefined> {
  return resolveTable(view, ref.catalog, ref.schema, ref.table);
}

function findRef(refs: TableRef[], name: string): TableRef | undefined {
  return refs.find((r) => same(r.alias, name)) ?? refs.find((r) => !r.alias && same(r.table, name)) ?? refs.find((r) => same(r.table, name));
}

function columnSuggestions(table: TableInfo, showTable: boolean): Suggestion[] {
  return (table.columns ?? []).map((c, i) => ({
    label: c.name,
    kind: 'column',
    insertText: quoteIdent(c.name),
    filterText: c.name,
    sortText: `0${String(i).padStart(4, '0')}`,
    detail: showTable ? `${c.type} · ${table.name}` : c.type,
    documentation: columnText(table, c),
  }));
}

function tableSuggestions(tables: TableInfo[], qualify: (t: TableInfo) => string, rank: string): Suggestion[] {
  return tables.map((t) => ({
    label: t.name,
    kind: isViewType(t.type) ? 'view' : 'table',
    insertText: qualify(t),
    filterText: t.name,
    sortText: `${rank}${t.name}`,
    detail: `${tableTypeLabel(t.type) || 'table'} · ${t.catalog}.${t.schema}`,
    documentation: t.comment,
  }));
}

function schemaSuggestions(schemas: SchemaInfo[], qualify: (s: SchemaInfo) => string, rank: string): Suggestion[] {
  return schemas.map((s) => ({
    label: s.name,
    kind: 'schema',
    insertText: qualify(s),
    filterText: s.name,
    sortText: `${rank}${s.name}`,
    detail: `schema · ${s.catalog}`,
    documentation: s.comment,
  }));
}

function catalogSuggestions(catalogs: CatalogInfo[], rank: string): Suggestion[] {
  return catalogs.map((c) => ({
    label: c.name,
    kind: 'catalog',
    insertText: quoteIdent(c.name),
    filterText: c.name,
    sortText: `${rank}${c.name}`,
    detail: 'catalog',
    documentation: c.comment,
  }));
}

async function safe<T>(load: () => Promise<T[]>): Promise<T[]> {
  try {
    return await load();
  } catch {
    return [];
  }
}

/** Tables of the current schema, schemas of the current catalog, and every catalog. */
async function namesAround(view: CatalogView): Promise<Suggestion[]> {
  const { catalog, schema } = view.current();
  const [tables, schemas, catalogs] = await Promise.all([
    catalog && schema ? safe(() => view.tables(catalog, schema)) : Promise.resolve([] as TableInfo[]),
    catalog ? safe(() => view.schemas(catalog)) : Promise.resolve([] as SchemaInfo[]),
    safe(() => view.catalogs()),
  ]);
  return [
    ...tableSuggestions(tables, (t) => quoteIdent(t.name), '1'),
    ...schemaSuggestions(schemas, (s) => quoteIdent(s.name), '2'),
    ...catalogSuggestions(catalogs, '3'),
  ];
}

/** Suggestions for a completion context, from Unity Catalog. */
export async function suggest(ctx: CompletionContext, refs: TableRef[], view: CatalogView): Promise<Suggestion[]> {
  switch (ctx.kind) {
    case 'none':
      return [];
    case 'member': {
      const q = ctx.qualifier;
      if (q.length === 3) {
        const table = await resolveTable(view, q[0], q[1], q[2]);
        return table ? columnSuggestions(table, false) : [];
      }
      if (q.length === 2) {
        // catalog.schema. lists tables; schema.table. lists columns.
        const [tables, table] = await Promise.all([safe(() => view.tables(q[0], q[1])), resolveTable(view, undefined, q[0], q[1])]);
        return [...(table ? columnSuggestions(table, false) : []), ...tableSuggestions(tables, (t) => quoteIdent(t.name), '1')];
      }
      const ref = findRef(refs, q[0]);
      const referenced = ref && (await refTable(view, ref));
      if (referenced) {
        return columnSuggestions(referenced, false);
      }
      // catalog. lists schemas; schema. lists tables of the current catalog; table. lists columns.
      const { catalog } = view.current();
      const catalogs = await safe(() => view.catalogs());
      const [schemas, tables, table] = await Promise.all([
        catalogs.some((c) => same(c.name, q[0])) ? safe(() => view.schemas(catalogs.find((c) => same(c.name, q[0]))!.name)) : Promise.resolve([] as SchemaInfo[]),
        catalog ? safe(() => view.tables(catalog, q[0])) : Promise.resolve([] as TableInfo[]),
        resolveTable(view, undefined, undefined, q[0]),
      ]);
      return [
        ...(table ? columnSuggestions(table, false) : []),
        ...tableSuggestions(tables, (t) => quoteIdent(t.name), '1'),
        ...schemaSuggestions(schemas, (s) => quoteIdent(s.name), '2'),
      ];
    }
    case 'table':
      return namesAround(view);
    case 'any': {
      const seen = new Set<string>();
      const columns: Suggestion[] = [];
      for (const ref of refs) {
        const table = await refTable(view, ref);
        const key = table && `${table.catalog}.${table.schema}.${table.name}`.toLowerCase();
        if (!table || !key || seen.has(key)) continue;
        seen.add(key);
        columns.push(...columnSuggestions(table, refs.length > 1));
      }
      const keywords: Suggestion[] = KEYWORDS.map((k) => ({ label: k, kind: 'keyword', insertText: k, filterText: k, sortText: `9${k}` }));
      return [...columns, ...(await namesAround(view)), ...keywords];
    }
  }
}

/** The name under the cursor, with any `a.`, `a.b.` or `a.b.c.` qualifier in front of it. */
export function nameAt(sql: string, offset: number): { qualifier: string[]; name: string; start: number; end: number } | undefined {
  const tokens = tokenize(sql);
  const index = tokens.findIndex((t) => t.start <= offset && offset <= t.end && isName(t));
  if (index < 0) return undefined;
  const t = tokens[index];
  const qualifier = index >= 1 ? qualifierBefore(sql, tokens, index - 1) : [];
  return { qualifier, name: unquote(sql.slice(t.start, t.end)), start: t.start, end: t.end };
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}

function columnText(table: TableInfo, c: ColumnInfo): string {
  const lines = [c.nullable ? 'Nullable' : 'Not null'];
  if (c.partitionIndex !== undefined) lines.push('Partition column');
  if (c.comment) lines.push(c.comment);
  return `${table.catalog}.${table.schema}.${table.name}.${c.name} ${c.type}\n${lines.join('\n')}`;
}

function tableMarkdown(table: TableInfo): string {
  const columns = table.columns ?? [];
  const kind = tableTypeLabel(table.type) || 'table';
  let md = `**${escapeMarkdown(`${table.catalog}.${table.schema}.${table.name}`)}** · ${kind}${table.format ? ` · ${table.format.toLowerCase()}` : ''}`;
  if (table.comment) md += `\n\n${escapeMarkdown(table.comment)}`;
  if (columns.length) {
    const width = Math.min(30, Math.max(...columns.map((c) => c.name.length), 4));
    const shown = columns.slice(0, 40).map((c) => `${c.name.padEnd(width)}  ${c.type}${c.nullable ? '' : '  NOT NULL'}`);
    if (columns.length > 40) shown.push(`… ${columns.length - 40} more`);
    md += `\n\n\`\`\`\n${shown.join('\n')}\n\`\`\``;
  }
  return md;
}

function columnMarkdown(table: TableInfo, c: ColumnInfo): string {
  const facts = [c.nullable ? 'nullable' : 'not null'];
  if (c.partitionIndex !== undefined) facts.push('partition column');
  let md = `**${escapeMarkdown(`${table.name}.${c.name}`)}** \`${c.type.replace(/`/g, "'")}\` · ${facts.join(' · ')}`;
  if (c.comment) md += `\n\n${escapeMarkdown(c.comment)}`;
  return md;
}

/** Hover text (Markdown) for the name under the cursor, or undefined when it is not a known table or column. */
export async function hoverText(target: { qualifier: string[]; name: string }, refs: TableRef[], view: CatalogView): Promise<string | undefined> {
  const columnOf = (table: TableInfo | undefined, name: string) => {
    const column = table?.columns?.find((c) => same(c.name, name));
    return table && column ? columnMarkdown(table, column) : undefined;
  };
  const tableInfo = (table: TableInfo | undefined) => (table ? tableMarkdown(table) : undefined);
  const { qualifier: q, name } = target;
  if (q.length === 3) {
    return columnOf(await resolveTable(view, q[0], q[1], q[2]), name);
  }
  if (q.length === 2) {
    return tableInfo(await resolveTable(view, q[0], q[1], name)) ?? columnOf(await resolveTable(view, undefined, q[0], q[1]), name);
  }
  if (q.length === 1) {
    const ref = findRef(refs, q[0]);
    const referenced = ref && (await refTable(view, ref));
    if (referenced) return columnOf(referenced, name);
    return tableInfo(await resolveTable(view, undefined, q[0], name)) ?? columnOf(await resolveTable(view, undefined, undefined, q[0]), name);
  }
  const aliased = refs.find((r) => same(r.alias, name));
  if (aliased) return tableInfo(await refTable(view, aliased));
  const referenced = refs.find((r) => same(r.table, name));
  if (referenced) return tableInfo(await refTable(view, referenced));
  for (const ref of refs) {
    const text = columnOf(await refTable(view, ref), name);
    if (text) return text;
  }
  return tableInfo(await resolveTable(view, undefined, undefined, name));
}
