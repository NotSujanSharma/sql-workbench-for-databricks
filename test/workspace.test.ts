// End to end against a fake Databricks workspace over real HTTPS, signed by a generated
// "corporate" CA: sign-in, the REST client, the statement runner, Unity Catalog and diagnostics.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { callTool } from '../src/ai/tools';
import { ConnectionStore } from '../src/connections';
import { runDiagnostics } from '../src/diagnostics';
import { explainError } from '../src/errors';
import { SchemaCache } from '../src/schemaCache';
import { WorkspaceService } from '../src/service';
import { completionContext, statementTokens, suggest, tableRefs } from '../src/sqlAssist';
import { splitStatements, errorOffset } from '../src/sqlText';
import { executeSql, SqlError, StatementCancelledError } from '../src/statements';
import { CLIENT_ID, FakeWorkspace, startFakeWorkspace, WAREHOUSE_ID } from './fakeWorkspace';
import { MemorySecrets, MemoryState } from './helpers';

function hasOpenssl(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** A CA and a localhost certificate it signed, like a TLS-inspecting proxy's. */
function makeCertificates(dir: string): { caFile: string; key: Buffer; cert: Buffer } {
  const run = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=Example Corp Inspection CA');
  run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost');
  writeFileSync(path.join(dir, 'ext.cnf'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\n');
  run('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '2', '-extfile', 'ext.cnf');
  return { caFile: path.join(dir, 'ca.pem'), key: readFileSync(path.join(dir, 'server.key')), cert: readFileSync(path.join(dir, 'server.crt')) };
}

describe('a fake workspace over HTTPS with a corporate CA', { skip: !hasOpenssl() && 'needs openssl' }, () => {
  let dir = '';
  let caFile = '';
  let ws: FakeWorkspace;

  before(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'dbsql-it-'));
    const certs = makeCertificates(dir);
    caFile = certs.caFile;
    ws = await startFakeWorkspace({ tls: { key: certs.key, cert: certs.cert }, warehouseState: 'STOPPED' });
  });

  after(async () => {
    await ws?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const setup = async (ca: string) => {
    const store = new ConnectionStore(new MemoryState(), new MemorySecrets());
    const connection = await store.add(
      { name: 'dev', authMode: 'databricks-m2m', host: ws.url, clientId: CLIENT_ID, warehouseId: WAREHOUSE_ID, warehouseName: 'Starter Warehouse', catalog: 'main', schema: 'sales' },
      ['dose', 'fake-oauth-secret'].join('-'),
    );
    const logs: string[] = [];
    const service = new WorkspaceService({
      store,
      settings: () => ({ tls: { caFile: ca, useSystemCertificates: false }, databricksCliPath: 'databricks' }),
      getMicrosoftSession: async () => {
        throw new Error('unused');
      },
      runCli: async () => {
        throw new Error('unused');
      },
      log: (line) => logs.push(line),
      env: {},
    });
    return { store, connection, service, logs };
  };

  test('signs in through the corporate CA; without it the error says how to fix it', async () => {
    const { connection, service } = await setup(caFile);
    const signIn = await service.signIn(connection);
    assert.equal(signIn.username, CLIENT_ID);
    assert.equal(signIn.identity?.isServicePrincipal, true);
    assert.equal(signIn.warning, undefined);
    assert.equal(service.isSignedIn(connection.id), true);

    const without = await setup('');
    const err = await without.service.signIn(without.connection).catch((e) => e);
    const friendly = explainError(err, 'databricks-m2m');
    assert.equal(friendly.kind, 'tls');
    assert.match(friendly.hint ?? '', /Set Up Corporate Certificate/);
  });

  test('a stopped warehouse: the first statement waits for it, then returns typed rows', async () => {
    const { connection, service } = await setup(caFile);
    await service.signIn(connection);
    const states: string[] = [];
    const result = await executeSql(await service.api(connection), 'SELECT * FROM orders ORDER BY order_id', {
      warehouseId: WAREHOUSE_ID,
      catalog: 'main',
      schema: 'sales',
      maxRows: 100,
      timeoutSeconds: 30,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
      onState: (s) => states.push(s),
    });
    assert.equal(states[0], 'PENDING', 'waited for the warehouse');
    assert.deepEqual(result.fields.map((f) => `${f.name}:${f.type}`), ['order_id:BIGINT', 'amount:DECIMAL(10,2)', 'order_date:DATE', 'status:STRING']);
    assert.deepEqual(result.rows[0], ['1', '19.99', '2026-11-01', 'shipped']);
    assert.equal(ws.warehouse.state, 'RUNNING');
    assert.match(ws.statements[ws.statements.length - 1], /^main\.sales: SELECT \* FROM orders/);
  });

  test('reads every chunk up to the row limit, and says when there were more rows', async () => {
    const { connection, service } = await setup(caFile);
    await service.signIn(connection);
    const api = await service.api(connection);
    const all = await executeSql(api, 'SELECT * FROM main.default.numbers', { warehouseId: WAREHOUSE_ID, maxRows: 1000, timeoutSeconds: 30 });
    assert.equal(all.rows.length, 100, 'four chunks of up to 30 rows');
    assert.equal(all.rows[99][0], 100, 'INT values are numbers');
    assert.equal(all.truncated, false);
    const some = await executeSql(api, 'SELECT * FROM main.default.numbers', { warehouseId: WAREHOUSE_ID, maxRows: 45, timeoutSeconds: 30 });
    assert.equal(some.rows.length, 45);
    assert.equal(some.truncated, true);
  });

  test('SQL errors carry the class, SQLSTATE and a position inside the statement', async () => {
    const { connection, service } = await setup(caFile);
    await service.signIn(connection);
    const sql = 'SELECT *\nFROM no_such_table';
    const err = await executeSql(await service.api(connection), sql, { warehouseId: WAREHOUSE_ID, catalog: 'main', schema: 'sales', maxRows: 10, timeoutSeconds: 30 }).catch((e) => e);
    assert.ok(err instanceof SqlError);
    assert.equal(err.errorClass, 'TABLE_OR_VIEW_NOT_FOUND');
    assert.equal(err.sqlState, '42P01');
    assert.equal(sql.slice(errorOffset(sql, err.message)!), 'no_such_table');
    const parse = await executeSql(await service.api(connection), 'SELECT * FORM t', { warehouseId: WAREHOUSE_ID, maxRows: 10, timeoutSeconds: 30 }).catch((e) => e);
    assert.equal(parse.errorClass, 'PARSE_SYNTAX_ERROR');
    assert.equal(errorOffset('SELECT * FORM t', parse.message), 9);
  });

  test('cancelling a running statement cancels it on the warehouse', async () => {
    const { connection, service } = await setup(caFile);
    await service.signIn(connection);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 300);
    const err = await executeSql(await service.api(connection), 'SELECT slow_query()', {
      warehouseId: WAREHOUSE_ID,
      maxRows: 10,
      timeoutSeconds: 0,
      signal: abort.signal,
    }).catch((e) => e);
    assert.ok(err instanceof StatementCancelledError);
    assert.equal(ws.cancelled.length, 1);
  });

  test('Unity Catalog feeds the schema cache and autocomplete', async () => {
    const { connection, service } = await setup(caFile);
    await service.signIn(connection);
    const cache = new SchemaCache(async () => service.api(connection));
    const view = cache.view(connection.id, () => ({ catalog: 'main', schema: 'sales' }));
    const at = (s: string) => ({ text: s.replace('|', ''), offset: s.indexOf('|') });
    const names = async (s: string) => {
      const { text, offset } = at(s);
      return (await suggest(completionContext(text, offset), tableRefs(text, statementTokens(text, offset).all), view)).map((x) => x.label);
    };
    assert.deepEqual(await names('SELECT * FROM |'), ['orders', 'customers', 'big_orders', 'default', 'information_schema', 'sales', 'main', 'samples']);
    assert.deepEqual(await names('SELECT o.| FROM orders o'), ['order_id', 'amount', 'order_date', 'status']);
    assert.deepEqual(await names('SELECT * FROM samples.nyctaxi.|'), ['trips']);
    assert.deepEqual(splitStatements('USE CATALOG samples; SELECT 1').length, 2);
  });

  test('AI tools reach the workspace through the same sign-in', async () => {
    const { store, connection, service } = await setup(caFile);
    await service.signIn(connection);
    const ctx = {
      store,
      service,
      active: () => ({ connection, catalog: 'main', schema: 'sales' }),
      settings: () => ({ allowWrites: false, allowedConnections: ['dev'], maxRows: 50, queryTimeoutSeconds: 30, maxResultChars: 60000 }),
      confirmWrite: async () => false,
      onNotAllowed: () => undefined,
      log: () => undefined,
    };
    const described = JSON.parse((await callTool('describe_table', { table: 'orders' }, ctx, 'MCP')).text);
    assert.equal(described.columns[2].partitionIndex, 0);
    const rows = JSON.parse((await callTool('run_query', { sql: 'SELECT * FROM orders LIMIT 2' }, ctx, 'MCP')).text);
    assert.equal(rows.rows.length, 2);
    const found = JSON.parse((await callTool('search_tables', { pattern: '%order%' }, ctx, 'MCP')).text);
    assert.deepEqual(found.tables.map((t: { name: string }) => t.name).sort(), ['main.sales.big_orders', 'main.sales.orders']);
  });

  test('diagnostics walk through certificates, sign-in, Unity Catalog and the warehouse', async () => {
    const { connection, service } = await setup(caFile);
    const lines: string[] = [];
    const ok = await runDiagnostics(connection, { service, out: (l) => lines.push(l), env: {}, tls: { caFile, useSystemCertificates: false } });
    const text = lines.join('\n');
    assert.equal(ok, true, text);
    assert.match(text, /localhost:\d+ \(HTTPS\): certificate trusted/);
    assert.match(text, /Signed in as: 11111111-2222-3333-4444-555555555555 \(test-spn\) — service principal/);
    assert.match(text, /2 catalogs visible: main, samples/);
    assert.match(text, /Starter Warehouse: running · 2X-Small · serverless/);
    assert.match(text, /current catalog and schema: main\.sales/);
  });
});
