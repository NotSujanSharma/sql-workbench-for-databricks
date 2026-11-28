// A fake Databricks workspace for integration and UI tests: OAuth (M2M), SCIM Me, SQL
// warehouses, the Statement Execution API with a tiny SQL engine, and Unity Catalog.
// It follows the documented request and response shapes; it is not Databricks.
import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { AddressInfo } from 'node:net';

export const WAREHOUSE_ID = 'abcdef0123456789';
export const CLIENT_ID = '11111111-2222-3333-4444-555555555555';

interface Column {
  name: string;
  type_text: string;
  type_name: string;
  nullable?: boolean;
  comment?: string;
  partition_index?: number;
}

interface Table {
  catalog: string;
  schema: string;
  name: string;
  type: string;
  comment?: string;
  columns: Column[];
  rows: Array<Array<string | null>>;
}

const col = (name: string, type: string, extra: Partial<Column> = {}): Column => ({
  name,
  type_text: type.toLowerCase(),
  type_name: type.replace(/\(.*$/, '').replace('BIGINT', 'LONG').toUpperCase(),
  nullable: true,
  ...extra,
});

export const TABLES: Table[] = [
  {
    catalog: 'main',
    schema: 'sales',
    name: 'orders',
    type: 'MANAGED',
    comment: 'One row per order',
    columns: [col('order_id', 'BIGINT', { nullable: false }), col('amount', 'DECIMAL(10,2)'), col('order_date', 'DATE', { partition_index: 0 }), col('status', 'STRING')],
    rows: [
      ['1', '19.99', '2026-11-01', 'shipped'],
      ['2', '5.00', '2026-11-02', 'open'],
      ['3', '120.50', '2026-11-02', 'shipped'],
    ],
  },
  {
    catalog: 'main',
    schema: 'sales',
    name: 'customers',
    type: 'MANAGED',
    columns: [col('customer_id', 'BIGINT', { nullable: false }), col('name', 'STRING', { comment: 'Display name' })],
    rows: [['10', 'Ada']],
  },
  {
    catalog: 'main',
    schema: 'sales',
    name: 'big_orders',
    type: 'VIEW',
    columns: [col('order_id', 'BIGINT'), col('amount', 'DECIMAL(10,2)')],
    rows: [['3', '120.50']],
  },
  {
    catalog: 'main',
    schema: 'default',
    name: 'numbers',
    type: 'MANAGED',
    columns: [col('n', 'INT')],
    rows: Array.from({ length: 100 }, (_, i) => [String(i + 1)]),
  },
  {
    catalog: 'samples',
    schema: 'nyctaxi',
    name: 'trips',
    type: 'MANAGED',
    columns: [col('fare_amount', 'DOUBLE'), col('pickup_zip', 'INT')],
    rows: [['12.5', '10001']],
  },
];

const CATALOGS = [{ name: 'main', comment: 'Main catalog' }, { name: 'samples', comment: 'Sample data' }];
const SCHEMAS: Record<string, string[]> = { main: ['default', 'information_schema', 'sales'], samples: ['nyctaxi'] };
const CHUNK_ROWS = 30;

interface Statement {
  id: string;
  /** Polls left before it finishes (PENDING first while the warehouse starts). */
  pending: number;
  /** Runs until cancelled. */
  forever: boolean;
  state: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED';
  columns?: Column[];
  rows?: Array<Array<string | null>>;
  truncated?: boolean;
  total?: number;
  error?: { error_code: string; message: string };
  sqlState?: string;
}

export interface FakeWorkspace {
  url: string;
  /** Every statement run, as "catalog.schema: SQL". */
  statements: string[];
  cancelled: string[];
  warehouse: { state: string };
  close(): Promise<void>;
}

/** Where a name in the statement is: "line L, pos P" as Databricks reports it (pos is 0-based). */
function position(sql: string, needle: string): string {
  const index = sql.indexOf(needle);
  const before = sql.slice(0, Math.max(0, index));
  const line = before.split('\n').length;
  const pos = before.length - (before.lastIndexOf('\n') + 1);
  return `line ${line}, pos ${pos}`;
}

function resolve(name: string, catalog: string | undefined, schema: string | undefined): Table | undefined {
  const parts = name.replace(/`/g, '').toLowerCase().split('.');
  const [c, s, t] = parts.length === 3 ? parts : parts.length === 2 ? [catalog ?? 'main', ...parts] : [catalog ?? 'main', schema ?? 'default', parts[0]];
  return TABLES.find((x) => x.catalog === c && x.schema === s && x.name === t);
}

function run(sql: string, catalog: string | undefined, schema: string | undefined, rowLimit: number, warehouseStopped: boolean): Statement {
  const st: Statement = { id: randomUUID(), pending: warehouseStopped ? 2 : 0, forever: /\bslow_query\b/i.test(sql), state: 'PENDING' };
  const done = (columns: Column[], rows: Array<Array<string | null>>) => {
    st.columns = columns;
    st.total = rows.length;
    st.truncated = rows.length > rowLimit;
    st.rows = rows.slice(0, rowLimit);
  };
  const fail = (message: string, sqlState: string) => {
    st.error = { error_code: 'BAD_REQUEST', message: `${message} SQLSTATE: ${sqlState}` };
    st.sqlState = sqlState;
  };
  const text = sql.trim();
  let m: RegExpExecArray | null;
  if (/\bFORM\b/i.test(text)) {
    fail(`[PARSE_SYNTAX_ERROR] Syntax error at or near 'FORM'. (${position(text, 'FORM')})`, '42601');
  } else if (/^SELECT current_user\(\)/i.test(text)) {
    done([col('user', 'STRING'), col('catalog', 'STRING'), col('schema', 'STRING')], [[CLIENT_ID, catalog ?? 'main', schema ?? 'default']]);
  } else if (/^(USE|SET CATALOG|SET SCHEMA)\b/i.test(text)) {
    done([], []);
  } else if ((m = /^SHOW CREATE TABLE\s+([\w.`]+)/i.exec(text))) {
    const table = resolve(m[1], catalog, schema);
    if (table) {
      done([col('createtab_stmt', 'STRING')], [[`CREATE TABLE ${table.catalog}.${table.schema}.${table.name} (\n  ${table.columns.map((c) => `${c.name} ${c.type_text.toUpperCase()}`).join(',\n  ')})\nUSING delta`]]);
    } else {
      fail(`[TABLE_OR_VIEW_NOT_FOUND] The table or view \`${m[1]}\` cannot be found.`, '42P01');
    }
  } else if ((m = /\bFROM\s+([\w.`]+)/i.exec(text)) && !/slow_query/i.test(text)) {
    const table = resolve(m[1], catalog, schema);
    if (!table) {
      fail(`[TABLE_OR_VIEW_NOT_FOUND] The table or view \`${m[1]}\` cannot be found. Verify the spelling and correctness of the schema and catalog.; ${position(text, m[1]).replace(',', '')}`, '42P01');
    } else {
      const limit = /\bLIMIT\s+(\d+)/i.exec(text);
      done(table.columns, table.rows.slice(0, limit ? Number(limit[1]) : undefined));
    }
  } else if (/^(CREATE|DROP|ALTER|INSERT|COMMENT)\b/i.test(text)) {
    done(/^INSERT/i.test(text) ? [col('num_affected_rows', 'BIGINT'), col('num_inserted_rows', 'BIGINT')] : [], /^INSERT/i.test(text) ? [['1', '1']] : []);
  } else if (/^SELECT\s+(\d+)/i.test(text) || /^SELECT 'x'/i.test(text)) {
    done([col('1', 'INT')], [['1']]);
  } else if (/^EXPLAIN\b/i.test(text)) {
    done([col('plan', 'STRING')], [['== Physical Plan ==\n*(1) Scan']]);
  } else if (!st.forever) {
    done([col('value', 'STRING')], [['ok']]);
  }
  return st;
}

function response(st: Statement, includeResult: boolean) {
  const base = { statement_id: st.id, status: { state: st.state, ...(st.error ? { error: st.error, sql_state: st.sqlState } : {}) } };
  if (st.state !== 'SUCCEEDED') {
    return base;
  }
  const rows = st.rows ?? [];
  const chunkCount = Math.max(1, Math.ceil(rows.length / CHUNK_ROWS));
  return {
    ...base,
    manifest: {
      format: 'JSON_ARRAY',
      schema: { column_count: st.columns?.length ?? 0, columns: (st.columns ?? []).map((c, position) => ({ name: c.name, type_text: c.type_text.toUpperCase(), type_name: c.type_name, position })) },
      total_row_count: st.total,
      total_chunk_count: chunkCount,
      truncated: !!st.truncated,
    },
    ...(includeResult && st.columns?.length ? { result: chunk(st, 0) } : {}),
  };
}

function chunk(st: Statement, index: number) {
  const rows = st.rows ?? [];
  const slice = rows.slice(index * CHUNK_ROWS, (index + 1) * CHUNK_ROWS);
  const more = (index + 1) * CHUNK_ROWS < rows.length;
  return {
    chunk_index: index,
    row_offset: index * CHUNK_ROWS,
    row_count: slice.length,
    data_array: slice,
    ...(more ? { next_chunk_index: index + 1, next_chunk_internal_link: `/api/2.0/sql/statements/${st.id}/result/chunks/${index + 1}` } : {}),
  };
}

function fakeJwt(seconds: number): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ exp: Math.floor(Date.now() / 1000) + seconds, sub: CLIENT_ID })}.c2ln`;
}

/** Starts the fake workspace on 127.0.0.1 (HTTPS when a key and certificate are given). */
export async function startFakeWorkspace(options: { port?: number; tls?: { key: string | Buffer; cert: string | Buffer }; warehouseState?: string } = {}): Promise<FakeWorkspace> {
  const statements: string[] = [];
  const cancelled: string[] = [];
  const running = new Map<string, Statement>();
  const warehouse = { state: options.warehouseState ?? 'STOPPED' };
  const tokens = new Set<string>();
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      const path = url.pathname;
      const body = chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (path === '/oidc/v1/token' && req.method === 'POST') {
        const token = fakeJwt(3600);
        tokens.add(token);
        return json(200, { access_token: token, token_type: 'Bearer', expires_in: 3600, scope: 'all-apis' });
      }
      const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      if (!auth || !tokens.has(auth)) {
        return json(401, { error_code: 'UNAUTHENTICATED', message: 'Invalid access token.' });
      }
      if (path === '/api/2.0/preview/scim/v2/Me') {
        return json(200, { userName: CLIENT_ID, displayName: 'test-spn', applicationId: CLIENT_ID, schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServicePrincipal'] });
      }
      const info = () => ({ id: WAREHOUSE_ID, name: 'Starter Warehouse', state: warehouse.state, cluster_size: '2X-Small', enable_serverless_compute: true, warehouse_type: 'PRO' });
      if (path === '/api/2.0/sql/warehouses') return json(200, { warehouses: [info(), { id: '0123456789abcdef', name: 'Big Warehouse', state: 'STOPPED', cluster_size: 'Large' }] });
      if (path === `/api/2.0/sql/warehouses/${WAREHOUSE_ID}`) return json(200, info());
      if (path === `/api/2.0/sql/warehouses/${WAREHOUSE_ID}/start` && req.method === 'POST') {
        warehouse.state = 'STARTING';
        setTimeout(() => (warehouse.state = 'RUNNING'), 1500);
        return json(200, {});
      }
      if (path.startsWith('/api/2.0/sql/warehouses/')) return json(404, { error_code: 'RESOURCE_DOES_NOT_EXIST', message: 'Warehouse not found.' });
      if (path === '/api/2.0/sql/statements' && req.method === 'POST') {
        const request = JSON.parse(body || '{}');
        if (request.warehouse_id !== WAREHOUSE_ID) {
          return json(400, { error_code: 'INVALID_PARAMETER_VALUE', message: `Warehouse ${request.warehouse_id} does not exist.` });
        }
        statements.push(`${request.catalog ?? ''}.${request.schema ?? ''}: ${request.statement}`);
        const st = run(String(request.statement ?? ''), request.catalog, request.schema, Number(request.row_limit) || 10_000, warehouse.state !== 'RUNNING');
        if (warehouse.state !== 'RUNNING') {
          warehouse.state = 'STARTING';
        }
        running.set(st.id, st);
        if (!st.pending && !st.forever) {
          st.state = st.error ? 'FAILED' : 'SUCCEEDED';
          warehouse.state = 'RUNNING';
        }
        return json(200, response(st, true));
      }
      let m = /^\/api\/2\.0\/sql\/statements\/([^/]+)(\/cancel|\/result\/chunks\/(\d+))?$/.exec(path);
      if (m) {
        const st = running.get(m[1]);
        if (!st) return json(404, { error_code: 'NOT_FOUND', message: 'No such statement.' });
        if (m[2] === '/cancel') {
          cancelled.push(st.id);
          st.state = 'CANCELED';
          return json(200, {});
        }
        if (m[3] !== undefined) return json(200, chunk(st, Number(m[3])));
        if (st.state === 'PENDING' || st.state === 'RUNNING') {
          if (st.pending > 0) {
            st.pending--;
            st.state = st.pending > 0 ? 'PENDING' : 'RUNNING';
          } else if (!st.forever) {
            st.state = st.error ? 'FAILED' : 'SUCCEEDED';
            warehouse.state = 'RUNNING';
          } else {
            st.state = 'RUNNING';
          }
        }
        return json(200, response(st, true));
      }
      if (path === '/api/2.1/unity-catalog/catalogs') return json(200, { catalogs: CATALOGS });
      if (path === '/api/2.1/unity-catalog/schemas') {
        const catalog = url.searchParams.get('catalog_name') ?? '';
        return json(200, { schemas: (SCHEMAS[catalog] ?? []).map((name) => ({ name, catalog_name: catalog, full_name: `${catalog}.${name}` })) });
      }
      if (path === '/api/2.1/unity-catalog/tables') {
        const c = url.searchParams.get('catalog_name');
        const s = url.searchParams.get('schema_name');
        const found = TABLES.filter((t) => t.catalog === c && t.schema === s);
        return json(200, { tables: found.map((t) => ({ name: t.name, catalog_name: t.catalog, schema_name: t.schema, table_type: t.type, comment: t.comment })) });
      }
      if (path === '/api/2.1/unity-catalog/table-summaries') {
        const c = url.searchParams.get('catalog_name');
        const pattern = new RegExp(`^${(url.searchParams.get('table_name_pattern') ?? '%').replace(/%/g, '.*').replace(/_/g, '.')}$`, 'i');
        return json(200, { tables: TABLES.filter((t) => t.catalog === c && pattern.test(t.name)).map((t) => ({ full_name: `${t.catalog}.${t.schema}.${t.name}`, table_type: t.type })) });
      }
      m = /^\/api\/2\.1\/unity-catalog\/tables\/([^/]+)$/.exec(path);
      if (m) {
        const [c, s, t] = decodeURIComponent(m[1]).split('.');
        const table = TABLES.find((x) => x.catalog === c && x.schema === s && x.name === t);
        if (!table) return json(404, { error_code: 'TABLE_DOES_NOT_EXIST', message: `Table '${m[1]}' does not exist.` });
        return json(200, {
          name: table.name,
          catalog_name: table.catalog,
          schema_name: table.schema,
          table_type: table.type,
          data_source_format: table.type === 'VIEW' ? undefined : 'DELTA',
          comment: table.comment,
          columns: table.columns.map((c, position) => ({ ...c, position })),
        });
      }
      json(404, { error_code: 'ENDPOINT_NOT_FOUND', message: `No API found for '${req.method} ${path}'` });
    });
  };
  const server: Server = options.tls ? createHttpsServer(options.tls, handler) : createHttpServer(handler);
  await new Promise<void>((r) => server.listen(options.port ?? 0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `${options.tls ? 'https://localhost' : 'http://127.0.0.1'}:${port}`,
    statements,
    cancelled,
    warehouse,
    close: () => new Promise((r) => server.close(() => r())),
  };
}
