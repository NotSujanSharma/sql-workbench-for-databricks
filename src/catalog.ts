// Naming helpers for Unity Catalog objects in Databricks SQL.

export type { CatalogInfo, ColumnInfo, SchemaInfo, TableInfo } from './databricksApi';

/** Reserved words in Databricks SQL (ANSI mode), which need backticks as names. */
const RESERVED = new Set(
  (
    'all alter and any array as at authorization between both by case cast check collate column commit constraint create cross cube ' +
    'current current_date current_time current_timestamp current_user delete describe distinct drop else end escape except exists external ' +
    'extract false fetch filter for foreign from full function global grant group grouping having in inner insert intersect interval into ' +
    'is join leading left like local natural no not null of on only or order out outer overlaps partition position primary range references ' +
    'revoke right rollback rollup row rows select session_user set some start table tablesample then time to trailing true truncate union ' +
    'unique unknown update user using values when where window with'
  ).split(' '),
);

/** Backticks a name only when it needs them, the way Catalog Explorer copies names. */
export function quoteIdent(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !RESERVED.has(name.toLowerCase()) ? name : `\`${name.replace(/`/g, '``')}\``;
}

/** catalog.schema.table (or fewer parts), each part quoted when needed. */
export function qualifiedName(...parts: Array<string | undefined>): string {
  return parts
    .filter((p): p is string => !!p)
    .map(quoteIdent)
    .join('.');
}

/** True for views and materialized views (anything that is not stored as a table). */
export function isViewType(type: string): boolean {
  return /VIEW/i.test(type);
}

/** A short label for a Unity Catalog table type: "view", "materialized view", "streaming table" or "" for tables. */
export function tableTypeLabel(type: string): string {
  switch (type.toUpperCase()) {
    case 'MANAGED':
    case 'EXTERNAL':
    case 'TABLE':
      return '';
    default:
      return type.toLowerCase().replace(/_/g, ' ');
  }
}
