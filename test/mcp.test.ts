import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DatabricksSqlMcpServer } from '../src/ai/mcpServer';
import { AiContext, AiSettings, callTool } from '../src/ai/tools';
import { ConnectionStore } from '../src/connections';
import { DatabricksApi } from '../src/databricksApi';
import { WorkspaceService } from '../src/service';
import { fakeFetch, MemorySecrets, MemoryState, RecordedRequest } from './helpers';

const HOST = 'https://adb-1.2.azuredatabricks.net';

/** A tiny Databricks workspace: Unity Catalog names and a SQL warehouse that answers a few statements. */
function workspace() {
  const statements: string[] = [];
  const handler = (req: RecordedRequest) => {
    const url = new URL(req.url);
    switch (url.pathname) {
      case '/api/2.1/unity-catalog/catalogs':
        return { json: { catalogs: [{ name: 'main' }, { name: 'samples' }] } };
      case '/api/2.1/unity-catalog/schemas':
        return { json: { schemas: [{ name: 'sales', catalog_name: url.searchParams.get('catalog_name') }] } };
      case '/api/2.1/unity-catalog/tables':
        return { json: { tables: [{ name: 'orders', catalog_name: 'main', schema_name: 'sales', table_type: 'MANAGED', comment: 'All orders' }] } };
      case '/api/2.1/unity-catalog/tables/main.sales.orders':
        return {
          json: {
            name: 'orders',
            catalog_name: 'main',
            schema_name: 'sales',
            table_type: 'MANAGED',
            data_source_format: 'DELTA',
            columns: [
              { name: 'id', type_text: 'bigint', nullable: false, position: 0 },
              { name: 'day', type_text: 'date', nullable: true, position: 1, partition_index: 0 },
            ],
          },
        };
      case '/api/2.1/unity-catalog/table-summaries':
        return { json: { tables: [{ full_name: 'main.sales.orders', table_type: 'MANAGED' }] } };
      case '/api/2.0/sql/statements': {
        const body = JSON.parse(req.body ?? '{}');
        statements.push(`${body.catalog ?? ''}.${body.schema ?? ''}: ${body.statement}`);
        const plan = /^EXPLAIN/i.test(body.statement);
        return {
          json: {
            statement_id: `st-${statements.length}`,
            status: { state: 'SUCCEEDED' },
            manifest: {
              schema: { columns: [{ name: plan ? 'plan' : 'n', type_name: plan ? 'STRING' : 'INT', type_text: plan ? 'STRING' : 'INT' }] },
              total_row_count: 1,
            },
            result: { data_array: [[plan ? '== Physical Plan ==\nLocalTableScan' : '1']] },
          },
        };
      }
    }
    return undefined;
  };
  const api = new DatabricksApi(HOST, async () => 'token', fakeFetch(handler).fetchFn);
  return { api, statements };
}

async function context(allowedConnections: string[] = [], options: { allowWrites?: boolean; approve?: boolean; active?: boolean } = {}) {
  const store = new ConnectionStore(new MemoryState(), new MemorySecrets());
  const dev = await store.add(
    { name: 'dev', authMode: 'azure-spn', host: HOST, tenantId: 't', clientId: 'c', warehouseId: 'abcdef0123456789', warehouseName: 'Starter', catalog: 'main', schema: 'sales' },
    'very-secret-value',
  );
  await store.add({ name: 'prod', authMode: 'azure-cli', host: 'https://adb-3.4.azuredatabricks.net', warehouseId: '0123456789abcdef' });
  const logs: string[] = [];
  const confirmed: string[] = [];
  const settings: AiSettings = { allowWrites: !!options.allowWrites, allowedConnections, maxRows: 200, queryTimeoutSeconds: 30, maxResultChars: 60000 };
  const { api, statements } = workspace();
  const service = { api: async () => api, info: () => undefined } as unknown as WorkspaceService;
  const ctx: AiContext = {
    store,
    service,
    active: () => (options.active ? { connection: dev, catalog: 'main', schema: 'sales' } : undefined),
    settings: () => settings,
    confirmWrite: async ({ sql }) => {
      confirmed.push(sql);
      return !!options.approve;
    },
    onNotAllowed: (name) => logs.push(`not allowed: ${name}`),
    log: (line) => logs.push(line),
  };
  return { ctx, logs, statements, confirmed };
}

function rawPost(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  });
}

const json = (result: { text: string }) => JSON.parse(result.text);

test('MCP server: loopback only, bearer token required, Host header checked', async () => {
  const { ctx } = await context();
  const server = new DatabricksSqlMcpServer(ctx, '0.0.0-test');
  const url = await server.start();
  try {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.equal(await rawPost(url, {}), 401);
    assert.equal(await rawPost(url, { Authorization: 'Bearer wrong' }), 401);
    assert.equal(await rawPost(url, { Authorization: `Bearer ${server.token}`, Host: 'evil.example:80' }), 403);
  } finally {
    await server.stop();
  }
});

test('MCP server: lists the tools and answers list_connections without secrets', async () => {
  const { ctx } = await context(['dev']);
  const server = new DatabricksSqlMcpServer(ctx, '0.0.0-test');
  const url = await server.start();
  const client = new Client({ name: 'test', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${server.token}` } } }));
    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((t) => t.name).sort(),
      ['describe_table', 'explain_query', 'get_active_connection', 'list_catalogs', 'list_connections', 'list_schemas', 'list_tables', 'run_query', 'search_tables'],
    );
    const result = await client.callTool({ name: 'list_connections', arguments: {} });
    const text = (result.content as Array<{ text: string }>)[0].text;
    assert.ok(!text.includes('very-secret-value'));
    const list = JSON.parse(text);
    assert.deepEqual(
      list.map((c: { name: string; aiAllowed: boolean; warehouse: string }) => [c.name, c.aiAllowed, c.warehouse]),
      [
        ['dev', true, 'Starter'],
        ['prod', false, '0123456789abcdef'],
      ],
    );
    assert.equal(server.requestCount > 0, true);
  } finally {
    await client.close();
    await server.stop();
  }
});

test('catalog tools browse Unity Catalog with defaults from the connection, without the warehouse', async () => {
  const { ctx, statements } = await context(['dev']);
  assert.deepEqual(json(await callTool('list_catalogs', { connection: 'dev' }, ctx, 'MCP')).catalogs, [
    { name: 'main', comment: null },
    { name: 'samples', comment: null },
  ]);
  assert.equal(json(await callTool('list_schemas', { connection: 'dev', catalog: 'samples' }, ctx, 'MCP')).catalog, 'samples');
  const tables = json(await callTool('list_tables', { connection: 'dev' }, ctx, 'MCP'));
  assert.deepEqual([tables.catalog, tables.schema, tables.tables[0].name, tables.tables[0].type], ['main', 'sales', 'orders', 'table']);
  const described = json(await callTool('describe_table', { connection: 'dev', table: 'main.sales.`orders`' }, ctx, 'MCP'));
  assert.equal(described.name, 'main.sales.orders');
  assert.deepEqual(described.columns[1], { name: 'day', type: 'date', nullable: true, partitionIndex: 0 });
  const found = json(await callTool('search_tables', { connection: 'dev', pattern: '%order%' }, ctx, 'MCP'));
  assert.deepEqual(found.tables, [{ name: 'main.sales.orders', type: 'table' }]);
  assert.deepEqual(statements, [], 'no SQL ran');
});

test('run_query runs reads in the default catalog and schema, and returns rows as JSON', async () => {
  const { ctx, statements, logs } = await context(['dev'], { active: true });
  const result = json(await callTool('run_query', { sql: 'SELECT 1 AS n;' }, ctx, 'MCP'));
  assert.deepEqual([result.connection, result.catalog, result.schema], ['dev', 'main', 'sales']);
  assert.deepEqual(result.columns, [{ name: 'n', type: 'INT' }]);
  assert.deepEqual(result.rows, [[1]]);
  assert.deepEqual(statements, ['main.sales: SELECT 1 AS n']);
  assert.ok(logs.some((l) => /\[MCP\] run_query on dev\/main\.sales: SELECT 1 AS n/.test(l)));
  const other = json(await callTool('run_query', { sql: 'SELECT 1', catalog: 'samples' }, ctx, 'MCP'));
  assert.deepEqual([other.catalog, other.schema], ['samples', null], 'a different catalog does not keep the old schema');
});

test('writes are refused while AI writes are off, and need confirmation when on', async () => {
  const off = await context(['dev'], { active: true });
  const refused = await callTool('run_query', { sql: 'DELETE FROM orders' }, off.ctx, 'MCP');
  assert.equal(refused.isError, true);
  assert.match(refused.text, /AI writes are turned off/);
  assert.deepEqual(off.statements, []);
  const declined = await context(['dev'], { active: true, allowWrites: true, approve: false });
  assert.match((await callTool('run_query', { sql: 'INSERT INTO t VALUES (1)' }, declined.ctx, 'Copilot tool')).text, /declined/);
  assert.deepEqual(declined.confirmed, ['INSERT INTO t VALUES (1)']);
  assert.deepEqual(declined.statements, []);
  const approved = await context(['dev'], { active: true, allowWrites: true, approve: true });
  assert.equal((await callTool('run_query', { sql: 'INSERT INTO t VALUES (1)' }, approved.ctx, 'MCP')).isError, false);
  assert.deepEqual(approved.statements, ['main.sales: INSERT INTO t VALUES (1)']);
});

test('explain_query runs EXPLAIN without running the statement, and only for reads', async () => {
  const { ctx, statements } = await context(['dev'], { active: true });
  const plan = json(await callTool('explain_query', { sql: 'SELECT * FROM orders' }, ctx, 'MCP'));
  assert.match(plan.plan, /Physical Plan/);
  assert.deepEqual(statements, ['main.sales: EXPLAIN SELECT * FROM orders']);
  assert.match((await callTool('explain_query', { sql: 'DROP TABLE orders' }, ctx, 'MCP')).text, /Only read-only/);
  assert.match((await callTool('explain_query', { sql: 'EXPLAIN SELECT 1' }, ctx, 'MCP')).text, /without EXPLAIN/);
});

test('tools refuse connections that are not on the allow list, and ask the user', async () => {
  const { ctx, logs } = await context(['dev']);
  const result = await callTool('run_query', { sql: 'select 1', connection: 'prod' }, ctx, 'MCP');
  assert.equal(result.isError, true);
  assert.match(result.text, /not allowed/);
  assert.deepEqual(logs, ['not allowed: prod']);
});

test('tools need an active connection or a name, and the guard runs before any SQL', async () => {
  const { ctx, statements } = await context(['*']);
  assert.match((await callTool('list_catalogs', {}, ctx, 'MCP')).text, /no active Databricks SQL connection/);
  assert.match((await callTool('run_query', { sql: 42 }, ctx, 'MCP')).text, /Invalid arguments/);
  assert.match((await callTool('run_query', { sql: 'select 1; drop table x', connection: 'dev' }, ctx, 'MCP')).text, /one SQL statement/);
  assert.match((await callTool('run_query', { sql: 'USE CATALOG main', connection: 'dev' }, ctx, 'MCP')).text, /USE has no effect/);
  assert.deepEqual(statements, []);
});
