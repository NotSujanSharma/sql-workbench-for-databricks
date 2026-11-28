import { z } from 'zod';
import { isViewType, tableTypeLabel } from '../catalog';
import { AUTH_MODE_LABELS, ConnectionConfig, ConnectionStore } from '../connections';
import { DatabricksApi } from '../databricksApi';
import { errorText, explainError } from '../errors';
import { commandSummary, StatementResult } from '../results';
import { WorkspaceService } from '../service';
import { executeSql, SqlError } from '../statements';
import { checkAiSql, isConnectionAllowed } from './guard';

export type ToolSource = 'MCP' | 'Copilot tool';

export interface AiSettings {
  allowWrites: boolean;
  allowedConnections: string[];
  maxRows: number;
  queryTimeoutSeconds: number;
  maxResultChars: number;
}

/** The connection, catalog and schema the user is working in. */
export interface ActiveTarget {
  connection: ConnectionConfig;
  catalog?: string;
  schema?: string;
}

export interface AiContext {
  store: ConnectionStore;
  service: WorkspaceService;
  active: () => ActiveTarget | undefined;
  settings: () => AiSettings;
  /** Shows the full SQL in a modal dialog; resolves true only if the user approves. */
  confirmWrite: (request: { source: ToolSource; connection: string; warehouse: string; sql: string }) => Promise<boolean>;
  /** Lets the user know an AI agent asked for a connection that is not on the allow list. */
  onNotAllowed: (connectionName: string) => void;
  log: (line: string) => void;
}

/** An error whose message is meant for the AI agent. */
export class ToolError extends Error {}

const connectionArg = z.string().optional().describe('Saved connection name. Defaults to the active connection.');
const catalogArg = z.string().optional().describe("Catalog name. Defaults to the active file's catalog.");
const schemaArg = z.string().optional().describe("Schema name. Defaults to the active file's schema.");

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodRawShape;
  readOnly: boolean;
  run: (args: Record<string, unknown>, ctx: AiContext, source: ToolSource) => Promise<unknown>;
}

interface Target {
  connection: ConnectionConfig;
  catalog?: string;
  schema?: string;
}

const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim().replace(/^`(.*)`$/, '$1') : undefined);

function resolveTarget(ctx: AiContext, args: { connection?: unknown; catalog?: unknown; schema?: unknown }): Target {
  const active = ctx.active();
  let connection: ConnectionConfig | undefined;
  const name = text(args.connection);
  if (name) {
    connection = ctx.store.findByName(name) ?? ctx.store.get(name);
    if (!connection) {
      throw new ToolError(`There is no saved connection named "${name}". Call list_connections to see the names.`);
    }
  } else if (active) {
    connection = active.connection;
  } else if (ctx.store.list().length === 1) {
    connection = ctx.store.list()[0];
  } else {
    throw new ToolError('There is no active Databricks SQL connection. Pass a connection name from list_connections.');
  }
  if (!isConnectionAllowed(connection.name, ctx.settings().allowedConnections)) {
    ctx.onNotAllowed(connection.name);
    throw new ToolError(
      `AI access to the connection "${connection.name}" is not allowed. The user can allow it with the VS Code command "Databricks SQL: Manage AI Access to Connections".`,
    );
  }
  const sameAsActive = active && active.connection.id === connection.id;
  const catalog = text(args.catalog) ?? (sameAsActive ? active.catalog : undefined) ?? connection.catalog;
  // A schema only makes sense with the catalog it came from.
  const schema = text(args.schema) ?? (text(args.catalog) ? undefined : ((sameAsActive ? active.schema : undefined) ?? connection.schema));
  return { connection, catalog, schema };
}

async function apiFor(ctx: AiContext, target: Target): Promise<DatabricksApi> {
  return ctx.service.api(target.connection);
}

function need(value: string | undefined, what: string): string {
  if (!value) {
    throw new ToolError(`Pass a ${what} (call list_${what === 'catalog' ? 'catalogs' : 'schemas'} to see them).`);
  }
  return value;
}

/** Splits "catalog.schema.table" (or fewer parts) into parts, unquoting `names`. */
function splitName(name: string): string[] {
  const parts: string[] = [];
  const re = /`((?:[^`]|``)*)`|([^.`]+)/g;
  for (const match of name.trim().matchAll(re)) {
    parts.push(match[1] !== undefined ? match[1].replace(/``/g, '`') : match[2].trim());
  }
  return parts.filter(Boolean);
}

function oneLine(sql: string, max = 500): string {
  const flat = sql.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Runs one AI-supplied statement: reads directly; writes only when allowed and confirmed. */
async function runStatement(ctx: AiContext, target: Target, sql: string, maxRows: number, source: ToolSource, tool: string): Promise<StatementResult> {
  const guard = checkAiSql(sql);
  if (!guard.ok) {
    throw new ToolError(guard.reason);
  }
  const warehouseId = target.connection.warehouseId;
  if (!warehouseId) {
    throw new ToolError(`The connection "${target.connection.name}" has no SQL warehouse yet. Ask the user to run "Databricks SQL: Choose Warehouse".`);
  }
  const where = `${target.connection.name}${target.catalog ? `/${target.catalog}${target.schema ? `.${target.schema}` : ''}` : ''}`;
  if (guard.mayWrite) {
    if (!ctx.settings().allowWrites) {
      throw new ToolError(
        'This statement can change data, tables or permissions (or call outside services), and AI writes are turned off (setting dbsqlWorkbench.mcp.allowWrites). Show the SQL to the user so they can run it themselves.',
      );
    }
    const approved = await ctx.confirmWrite({ source, connection: target.connection.name, warehouse: target.connection.warehouseName ?? warehouseId, sql: guard.statement });
    if (!approved) {
      ctx.log(`[${source}] write declined by the user.`);
      throw new ToolError('The user declined to run this statement.');
    }
    ctx.log(`[${source}] write approved by the user.`);
  }
  ctx.log(`[${source}] ${tool} on ${where}: ${oneLine(guard.statement)}`);
  const started = Date.now();
  try {
    const result = await executeSql(await apiFor(ctx, target), guard.statement, {
      warehouseId,
      catalog: target.catalog,
      schema: target.schema,
      maxRows,
      timeoutSeconds: ctx.settings().queryTimeoutSeconds,
    });
    const rows = result.fields.length ? `${result.rows.length}${result.truncated ? '+' : ''} rows` : commandSummary(result);
    ctx.log(`[${source}] → ${rows} in ${Date.now() - started} ms`);
    return result;
  } catch (err) {
    ctx.log(`[${source}] → failed: ${errorText(err)}`);
    throw err;
  }
}

const MAX_CELL_CHARS = 2000;

function shapeRows(result: StatementResult, maxChars: number) {
  const columns = result.fields.map((f) => ({ name: f.name, type: f.type }));
  const rows: unknown[][] = [];
  let size = JSON.stringify(columns).length + 200;
  let cut = false;
  for (const row of result.rows) {
    const cells = row.map((v) => (typeof v === 'string' && v.length > MAX_CELL_CHARS ? `${v.slice(0, MAX_CELL_CHARS)}…[truncated]` : v));
    const cost = JSON.stringify(cells).length + 1;
    if (size + cost > maxChars) {
      cut = true;
      break;
    }
    rows.push(cells);
    size += cost;
  }
  return {
    command: result.command,
    columns,
    rows,
    truncated: result.truncated || cut,
    ...(result.truncated || cut
      ? { note: `Only the first ${rows.length} rows are included. Add a WHERE clause, LIMIT or aggregation to see the rest.` }
      : {}),
  };
}

function clampRows(value: unknown, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(5000, Math.max(1, n));
}

/** At most this many names in a listing, so a big catalog does not flood the agent's context. */
const MAX_LISTED = 500;

function capped<T>(items: T[], what: string) {
  return items.length > MAX_LISTED
    ? { [what]: items.slice(0, MAX_LISTED), note: `Only the first ${MAX_LISTED} of ${items.length} are listed. Use search_tables to narrow it down.` }
    : { [what]: items };
}

export const TOOLS: ToolDefinition[] = [
  {
    name: 'list_connections',
    title: 'List Databricks SQL connections',
    description:
      'List saved Databricks SQL connections (names, sign-in modes, SQL warehouse, default catalog and schema, whether AI may use them, which one is active). Never returns secrets.',
    inputSchema: {},
    readOnly: true,
    run: async (_args, ctx) => {
      const active = ctx.active();
      const allowed = ctx.settings().allowedConnections;
      return ctx.store.list().map((c) => ({
        name: c.name,
        signInMode: AUTH_MODE_LABELS[c.authMode],
        warehouse: c.warehouseName ?? c.warehouseId ?? null,
        defaultCatalog: c.catalog ?? null,
        defaultSchema: c.schema ?? null,
        aiAllowed: isConnectionAllowed(c.name, allowed),
        active: active?.connection.id === c.id,
      }));
    },
  },
  {
    name: 'get_active_connection',
    title: 'Get the active Databricks SQL connection',
    description: "Get the connection, catalog and schema of the user's active SQL file (or the last one used), and who it signs in as.",
    inputSchema: {},
    readOnly: true,
    run: async (_args, ctx) => {
      const active = ctx.active();
      if (!active) {
        return { active: false, message: 'No active connection. Pass a connection name from list_connections to the other tools.' };
      }
      const info = ctx.service.info(active.connection.id);
      return {
        active: true,
        connection: active.connection.name,
        catalog: active.catalog ?? active.connection.catalog ?? null,
        schema: active.schema ?? active.connection.schema ?? null,
        warehouse: active.connection.warehouseName ?? active.connection.warehouseId ?? null,
        signedInAs: info?.identity?.userName ?? info?.username ?? null,
        aiAllowed: isConnectionAllowed(active.connection.name, ctx.settings().allowedConnections),
      };
    },
  },
  {
    name: 'list_catalogs',
    title: 'List catalogs',
    description: 'List the Unity Catalog catalogs this connection can see. Does not use the SQL warehouse.',
    inputSchema: { connection: connectionArg },
    readOnly: true,
    run: async (args, ctx, source) => {
      const target = resolveTarget(ctx, args);
      ctx.log(`[${source}] list_catalogs on ${target.connection.name}`);
      const catalogs = await (await apiFor(ctx, target)).listCatalogs();
      return capped(catalogs.map((c) => ({ name: c.name, comment: c.comment ?? null })), 'catalogs');
    },
  },
  {
    name: 'list_schemas',
    title: 'List schemas',
    description: 'List the schemas in a Unity Catalog catalog. Does not use the SQL warehouse.',
    inputSchema: { connection: connectionArg, catalog: catalogArg },
    readOnly: true,
    run: async (args, ctx, source) => {
      const target = resolveTarget(ctx, args);
      const catalog = need(target.catalog, 'catalog');
      ctx.log(`[${source}] list_schemas on ${target.connection.name}/${catalog}`);
      const schemas = await (await apiFor(ctx, target)).listSchemas(catalog);
      return { catalog, ...capped(schemas.map((s) => ({ name: s.name, comment: s.comment ?? null })), 'schemas') };
    },
  },
  {
    name: 'list_tables',
    title: 'List tables',
    description: 'List the tables and views in a Unity Catalog schema, with their type and comment. Does not use the SQL warehouse.',
    inputSchema: { connection: connectionArg, catalog: catalogArg, schema: schemaArg },
    readOnly: true,
    run: async (args, ctx, source) => {
      const target = resolveTarget(ctx, args);
      const catalog = need(target.catalog, 'catalog');
      const schema = need(target.schema, 'schema');
      ctx.log(`[${source}] list_tables on ${target.connection.name}/${catalog}.${schema}`);
      const tables = await (await apiFor(ctx, target)).listTables(catalog, schema);
      return {
        catalog,
        schema,
        ...capped(
          tables.map((t) => ({ name: t.name, type: tableTypeLabel(t.type) || 'table', format: t.format ?? null, comment: t.comment ?? null })),
          'tables',
        ),
      };
    },
  },
  {
    name: 'search_tables',
    title: 'Search tables',
    description:
      'Find tables and views by name across the schemas of a catalog, with a SQL LIKE pattern (% and _), for example %order%. Does not use the SQL warehouse.',
    inputSchema: {
      pattern: z.string().describe('SQL LIKE pattern for table names, for example %customer%.'),
      connection: connectionArg,
      catalog: catalogArg,
      schema_pattern: z.string().optional().describe('Optional SQL LIKE pattern for schema names.'),
    },
    readOnly: true,
    run: async (args, ctx, source) => {
      const target = resolveTarget(ctx, args);
      const catalog = need(target.catalog, 'catalog');
      const pattern = text(args.pattern) ?? '%';
      ctx.log(`[${source}] search_tables ${pattern} on ${target.connection.name}/${catalog}`);
      const found = await (await apiFor(ctx, target)).searchTables(catalog, pattern, text(args.schema_pattern));
      return { catalog, pattern, ...capped(found.map((t) => ({ name: t.fullName, type: tableTypeLabel(t.type) || 'table' })), 'tables') };
    },
  },
  {
    name: 'describe_table',
    title: 'Describe a table',
    description:
      'Describe a Unity Catalog table or view: columns with types, nullability, comments and partition columns, plus the table type, format and comment. Accepts catalog.schema.table. Does not use the SQL warehouse.',
    inputSchema: {
      table: z.string().describe('Table name: table, schema.table or catalog.schema.table.'),
      connection: connectionArg,
      catalog: catalogArg,
      schema: schemaArg,
    },
    readOnly: true,
    run: async (args, ctx, source) => {
      const target = resolveTarget(ctx, args);
      const parts = splitName(String(args.table ?? ''));
      if (parts.length === 0 || parts.length > 3) {
        throw new ToolError('Pass a table name: table, schema.table or catalog.schema.table.');
      }
      const table = parts[parts.length - 1];
      const schema = parts.length >= 2 ? parts[parts.length - 2] : need(target.schema, 'schema');
      const catalog = parts.length === 3 ? parts[0] : need(target.catalog, 'catalog');
      ctx.log(`[${source}] describe_table ${catalog}.${schema}.${table} on ${target.connection.name}`);
      const info = await (await apiFor(ctx, target)).getTable(catalog, schema, table);
      return {
        name: `${info.catalog}.${info.schema}.${info.name}`,
        type: tableTypeLabel(info.type) || 'table',
        isView: isViewType(info.type),
        format: info.format ?? null,
        comment: info.comment ?? null,
        columns: (info.columns ?? []).map((c) => ({
          name: c.name,
          type: c.type,
          nullable: c.nullable,
          ...(c.comment ? { comment: c.comment } : {}),
          ...(c.partitionIndex !== undefined ? { partitionIndex: c.partitionIndex } : {}),
        })),
      };
    },
  },
  {
    name: 'run_query',
    title: 'Run a SQL query',
    description:
      'Run one Databricks SQL statement on the connection\'s SQL warehouse and get rows back as JSON (columns plus rows as arrays), with a timeout and a row limit. Statements that can change data, tables or permissions are refused unless the user turned on AI writes, and then each one needs the user\'s confirmation. Each call runs on its own (no session): use three-part names or the catalog and schema arguments. Warehouse time costs money: add LIMIT when exploring.',
    inputSchema: {
      sql: z.string().describe('One SQL statement.'),
      connection: connectionArg,
      catalog: catalogArg,
      schema: schemaArg,
      max_rows: z.number().int().min(1).max(5000).optional().describe('Maximum rows to return. Defaults to the dbsqlWorkbench.mcp.maxRows setting.'),
    },
    readOnly: false,
    run: async (args, ctx, source) => {
      const target = resolveTarget(ctx, args);
      const settings = ctx.settings();
      const result = await runStatement(ctx, target, String(args.sql ?? ''), clampRows(args.max_rows, settings.maxRows), source, 'run_query');
      return { connection: target.connection.name, catalog: target.catalog ?? null, schema: target.schema ?? null, ...shapeRows(result, settings.maxResultChars) };
    },
  },
  {
    name: 'explain_query',
    title: 'Explain a SQL query',
    description: 'Get the Databricks SQL query plan (EXPLAIN) for one statement without running it.',
    inputSchema: {
      sql: z.string().describe('One SQL statement to explain.'),
      connection: connectionArg,
      catalog: catalogArg,
      schema: schemaArg,
    },
    readOnly: true,
    run: async (args, ctx, source) => {
      const target = resolveTarget(ctx, args);
      const guard = checkAiSql(String(args.sql ?? ''));
      if (!guard.ok) {
        throw new ToolError(guard.reason);
      }
      if (/^\s*EXPLAIN\b/i.test(guard.statement.replace(/^[\s(]+/, ''))) {
        throw new ToolError('Pass the statement itself, without EXPLAIN.');
      }
      if (guard.mayWrite) {
        throw new ToolError('Only read-only statements can be explained here.');
      }
      const result = await runStatement(ctx, target, `EXPLAIN ${guard.statement}`, 50, source, 'explain_query');
      const plan = result.rows.map((r) => String(r[0] ?? '')).join('\n');
      const max = ctx.settings().maxResultChars;
      return { connection: target.connection.name, plan: plan.length > max ? `${plan.slice(0, max)}\n…[truncated]` : plan };
    },
  },
];

/** Runs a tool by name and returns text for the agent. Errors become plain messages, never stack traces or secrets. */
export async function callTool(name: string, rawArgs: unknown, ctx: AiContext, source: ToolSource): Promise<{ text: string; isError: boolean }> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) {
    return { text: `Unknown tool ${name}.`, isError: true };
  }
  const parsed = z.object(tool.inputSchema).safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return { text: `Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}`, isError: true };
  }
  try {
    const result = await tool.run(parsed.data as Record<string, unknown>, ctx, source);
    return { text: JSON.stringify(result, null, 1), isError: false };
  } catch (err) {
    if (err instanceof ToolError) {
      return { text: err.message, isError: true };
    }
    if (err instanceof SqlError) {
      return { text: `Databricks SQL error${err.sqlState ? ` (SQLSTATE ${err.sqlState})` : ''}: ${err.message}`, isError: true };
    }
    const friendly = explainError(err);
    return { text: friendly.hint ? `${friendly.message} ${friendly.hint}` : friendly.message, isError: true };
  }
}
