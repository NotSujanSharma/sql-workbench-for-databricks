import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { createProfileAuth, parseCliToken } from '../src/auth/databricksCli';
import { databricksCfgFiles, overridingEnvVars, parseDatabricksCfg, profileAuthKind } from '../src/auth/databrickscfg';
import { DatabricksM2mAuth } from '../src/auth/databricksM2m';
import { AuthDeps } from '../src/auth/types';
import { DatabricksApi, DatabricksApiError } from '../src/databricksApi';
import { explainError } from '../src/errors';
import { fakeFetch, fakeJwt } from './helpers';

const HOST = 'https://adb-1.2.azuredatabricks.net';

test('warehouses: list with paging, get, start', async () => {
  const { fetchFn, requests } = fakeFetch((req) => {
    const url = new URL(req.url);
    if (url.pathname === '/api/2.0/sql/warehouses') {
      return url.searchParams.get('page_token')
        ? { json: { warehouses: [{ id: 'b2', name: 'Shared', state: 'STOPPED', cluster_size: 'Small' }] } }
        : { json: { warehouses: [{ id: 'a1', name: 'Starter', state: 'RUNNING', cluster_size: '2X-Small', enable_serverless_compute: true }], next_page_token: 'p2' } };
    }
    if (url.pathname === '/api/2.0/sql/warehouses/a1') return { json: { id: 'a1', name: 'Starter', state: 'STARTING' } };
    if (url.pathname === '/api/2.0/sql/warehouses/a1/start') return { json: {} };
    return undefined;
  });
  const api = new DatabricksApi(HOST, async () => 'dbx-token', fetchFn);
  assert.deepEqual(await api.listWarehouses(), [
    { id: 'a1', name: 'Starter', state: 'RUNNING', size: '2X-Small', type: undefined, serverless: true },
    { id: 'b2', name: 'Shared', state: 'STOPPED', size: 'Small', type: undefined, serverless: false },
  ]);
  assert.equal((await api.getWarehouse('a1')).state, 'STARTING');
  await api.startWarehouse('a1');
  assert.equal(requests[requests.length - 1].method, 'POST');
  assert.equal(requests[0].headers.authorization, 'Bearer dbx-token');
});

test('statements: execute body, poll, chunk links and cancel go to the Statement Execution API', async () => {
  const { fetchFn, requests } = fakeFetch((req) => {
    const path = new URL(req.url).pathname;
    if (path === '/api/2.0/sql/statements' && req.method === 'POST') return { json: { statement_id: 'st-1', status: { state: 'PENDING' } } };
    if (path === '/api/2.0/sql/statements/st-1') return { json: { statement_id: 'st-1', status: { state: 'SUCCEEDED' } } };
    if (path === '/api/2.0/sql/statements/st-1/result/chunks/1') return { json: { chunk_index: 1, data_array: [['2']] } };
    if (path === '/api/2.0/sql/statements/st-1/cancel') return { json: {} };
    return undefined;
  });
  const api = new DatabricksApi(HOST, async () => 't', fetchFn);
  await api.executeStatement({ statement: 'SELECT 1', warehouse_id: 'a1', catalog: 'main', row_limit: 10 });
  assert.deepEqual(JSON.parse(requests[0].body!), { statement: 'SELECT 1', warehouse_id: 'a1', catalog: 'main', row_limit: 10 });
  assert.equal((await api.getStatement('st-1')).status?.state, 'SUCCEEDED');
  assert.deepEqual((await api.getChunk('/api/2.0/sql/statements/st-1/result/chunks/1')).data_array, [['2']]);
  await api.cancelStatement('st-1');
  assert.equal(new URL(requests[3].url).pathname, '/api/2.0/sql/statements/st-1/cancel');
  assert.throws(() => api.getChunk('https://evil.example/steal'), /Unexpected result chunk link/);
});

test('Unity Catalog: lists keep reading past empty pages, tables come without columns, getTable has them', async () => {
  const { fetchFn, requests } = fakeFetch((req) => {
    const url = new URL(req.url);
    const page = url.searchParams.get('page_token');
    switch (url.pathname) {
      case '/api/2.1/unity-catalog/catalogs':
        return page ? { json: { catalogs: [{ name: 'samples' }] } } : { json: { catalogs: [], next_page_token: 'p2' } };
      case '/api/2.1/unity-catalog/schemas':
        return { json: { schemas: [{ name: 'default', catalog_name: 'main', comment: 'Default schema' }] } };
      case '/api/2.1/unity-catalog/tables':
        return { json: { tables: [{ name: 'trips', catalog_name: 'main', schema_name: 'nyc', table_type: 'MANAGED', data_source_format: 'DELTA' }] } };
      case '/api/2.1/unity-catalog/tables/main.nyc.trips':
        return {
          json: {
            name: 'trips',
            catalog_name: 'main',
            schema_name: 'nyc',
            table_type: 'MANAGED',
            columns: [
              { name: 'fare', type_text: 'double', type_name: 'DOUBLE', nullable: true, position: 1 },
              { name: 'pickup_zip', type_text: 'int', type_name: 'INT', nullable: false, position: 0, partition_index: 0 },
            ],
          },
        };
      case '/api/2.1/unity-catalog/table-summaries':
        return { json: { tables: [{ full_name: 'main.nyc.trips', table_type: 'MANAGED' }] } };
    }
    return undefined;
  });
  const api = new DatabricksApi(HOST, async () => 't', fetchFn);
  assert.deepEqual(await api.listCatalogs(), [{ name: 'samples', comment: undefined, type: undefined }]);
  assert.deepEqual(await api.listSchemas('main'), [{ name: 'default', catalog: 'main', comment: 'Default schema' }]);
  const tables = await api.listTables('main', 'nyc');
  assert.equal(tables[0].type, 'MANAGED');
  const tablesQuery = new URL(requests.find((r) => r.url.includes('/unity-catalog/tables?'))!.url).searchParams;
  assert.equal(tablesQuery.get('omit_columns'), 'true');
  assert.equal(tablesQuery.get('catalog_name'), 'main');
  const trips = await api.getTable('main', 'nyc', 'trips');
  assert.deepEqual(trips.columns?.map((c) => [c.name, c.type, c.nullable, c.partitionIndex]), [
    ['pickup_zip', 'int', false, 0],
    ['fare', 'double', true, undefined],
  ]);
  assert.deepEqual(await api.searchTables('main', '%trip%'), [{ fullName: 'main.nyc.trips', type: 'MANAGED' }]);
});

test('SCIM Me tells users and service principals apart', async () => {
  const sp = new DatabricksApi(HOST, async () => 't', fakeFetch(() => ({ json: { userName: '6c1b3d2e-1111-2222-3333-444455556666', schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServicePrincipal'] } })).fetchFn);
  assert.equal((await sp.me()).isServicePrincipal, true);
  const user = new DatabricksApi(HOST, async () => 't', fakeFetch(() => ({ json: { userName: 'jane@contoso.com', schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'] } })).fetchFn);
  const me = await user.me();
  assert.equal(me.isServicePrincipal, false);
  assert.equal(me.userName, 'jane@contoso.com');
});

test('API errors carry status and error_code, and friendly text knows warehouses', async () => {
  const api = new DatabricksApi(HOST, async () => 't', fakeFetch(() => ({ status: 404, json: { error_code: 'RESOURCE_DOES_NOT_EXIST', message: 'Warehouse x not found' } })).fetchFn);
  const err = await api.getWarehouse('x').catch((e) => e);
  assert.ok(err instanceof DatabricksApiError);
  assert.equal(err.status, 404);
  assert.equal(err.errorCode, 'RESOURCE_DOES_NOT_EXIST');
  assert.match(err.message, /Warehouse x not found/);
  assert.match(explainError(err).message, /SQL warehouse/);
});

const deps = (fetchFn: typeof fetch, extra: Partial<AuthDeps> = {}): AuthDeps => ({
  fetchFn,
  now: Date.now,
  getMicrosoftSession: async () => {
    throw new Error('not used');
  },
  runCli: async () => {
    throw new Error('not used');
  },
  databricksCliPath: 'databricks',
  env: {},
  homeDir: os.homedir(),
  ...extra,
});

test('Mode B posts client_credentials with Basic auth and scope all-apis, and caches the token', async () => {
  const { fetchFn, requests } = fakeFetch(() => ({ json: { access_token: 'm2m-token', expires_in: 3600, token_type: 'Bearer' } }));
  const auth = new DatabricksM2mAuth(HOST, 'client-id-1', 'dose-secret', deps(fetchFn));
  assert.equal(await auth.getDatabricksToken(), 'm2m-token');
  assert.equal(await auth.getDatabricksToken(), 'm2m-token');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, `${HOST}/oidc/v1/token`);
  assert.equal(requests[0].headers.authorization, `Basic ${Buffer.from('client-id-1:dose-secret').toString('base64')}`);
  const form = new URLSearchParams(requests[0].body);
  assert.equal(form.get('grant_type'), 'client_credentials');
  assert.equal(form.get('scope'), 'all-apis');
  assert.equal(await auth.getUserName(), 'client-id-1');
});

test('Mode B invalid_client becomes a friendly bad-secret error without the secret in it', async () => {
  const { fetchFn } = fakeFetch(() => ({ status: 401, json: { error: 'invalid_client', error_description: 'Client authentication failed' } }));
  const auth = new DatabricksM2mAuth(HOST, 'client-id-1', 'my-oauth-secret-value', deps(fetchFn));
  const err = await auth.getDatabricksToken().catch((e) => e);
  const f = explainError(err, 'databricks-m2m');
  assert.equal(f.kind, 'bad-secret');
  assert.ok(!f.detail.includes('my-oauth-secret-value'));
});

test('.databrickscfg parsing and auth kind detection', () => {
  const profiles = parseDatabricksCfg(
    [
      '; comment',
      '[DEFAULT]',
      'host = https://adb-1.2.azuredatabricks.net',
      '',
      '[azure-sp]',
      'host = https://adb-1.2.azuredatabricks.net/',
      'azure_tenant_id = t',
      'azure_client_id = c',
      'azure_client_secret = s',
      '[m2m]',
      'host=https://dbc-1.cloud.databricks.com',
      'client_id=c',
      'client_secret=s',
      '[cli-azure]',
      'host = h',
      'auth_type = azure-cli',
      '[pat]',
      'host = h',
      'token = dapi123',
    ].join('\r\n'),
    '/home/u/.databrickscfg',
  );
  assert.deepEqual(profiles.map((p) => p.name), ['DEFAULT', 'azure-sp', 'm2m', 'cli-azure', 'pat']);
  assert.deepEqual(profiles.map((p) => profileAuthKind(p.values)), ['cli', 'azure-client-secret', 'oauth-m2m', 'azure-cli', 'pat']);
});

test('DATABRICKS_CONFIG_FILE is read before ~/.databrickscfg', () => {
  const files = databricksCfgFiles({ DATABRICKS_CONFIG_FILE: '/etc/dbx.cfg' }, '/home/u');
  assert.deepEqual(files, [path.resolve('/etc/dbx.cfg'), path.join('/home/u', '.databrickscfg')]);
  assert.deepEqual(databricksCfgFiles({}, '/home/u'), [path.join('/home/u', '.databrickscfg')]);
});

test('environment variables that override a profile are reported by name', () => {
  assert.deepEqual(overridingEnvVars({ DATABRICKS_TOKEN: 'x', DATABRICKS_HOST: 'y', PATH: '/bin' }), ['DATABRICKS_TOKEN', 'DATABRICKS_HOST']);
});

test('parseCliToken reads the JSON from `databricks auth token`', () => {
  const t = parseCliToken('{"access_token":"abc","token_type":"Bearer","expiry":"2026-11-26T19:00:00.987654321+00:00"}', 0);
  assert.equal(t.token, 'abc');
  assert.equal(t.expiresAt, Date.UTC(2026, 10, 26, 19, 0, 0, 987));
  assert.throws(() => parseCliToken('Error: not logged in', 0), /did not print JSON/);
});

test('Mode E runs `databricks auth token -p <profile>` with the profile file, for login-based profiles', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbc-'));
  try {
    await fs.writeFile(path.join(dir, '.databrickscfg'), '[dev]\nhost = https://adb-9.9.azuredatabricks.net\nauth_type = databricks-cli\n');
    const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const auth = await createProfileAuth(
      'dev',
      deps(fakeFetch(() => undefined).fetchFn, {
        homeDir: dir,
        databricksCliPath: '/opt/databricks',
        runCli: async (file, args, env) => {
          calls.push({ file, args, env });
          return { stdout: JSON.stringify({ access_token: fakeJwt(Math.floor(Date.now() / 1000) + 3600), expiry: new Date(Date.now() + 3600_000).toISOString() }), stderr: '' };
        },
      }),
    );
    assert.equal(auth.host, 'https://adb-9.9.azuredatabricks.net');
    assert.equal(auth.expectedPrincipal, 'user');
    await auth.getDatabricksToken();
    await auth.getDatabricksToken();
    assert.equal(calls.length, 1, 'token is cached');
    assert.equal(calls[0].file, '/opt/databricks');
    assert.deepEqual(calls[0].args, ['auth', 'token', '-p', 'dev']);
    assert.equal(calls[0].env.DATABRICKS_CONFIG_FILE, path.join(dir, '.databrickscfg'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Mode E signs in directly as the SPN when the profile holds a Databricks OAuth secret', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbc-'));
  try {
    await fs.writeFile(path.join(dir, '.databrickscfg'), '[sp]\nhost = https://dbc-1.cloud.databricks.com\nclient_id = abc\nclient_secret = xyz-secret\n');
    const { fetchFn, requests } = fakeFetch(() => ({ json: { access_token: 'tok', expires_in: 3600 } }));
    let cliCalled = false;
    const auth = await createProfileAuth(
      'sp',
      deps(fetchFn, {
        homeDir: dir,
        runCli: async () => {
          cliCalled = true;
          return { stdout: '', stderr: '' };
        },
      }),
    );
    assert.equal(auth.expectedPrincipal, 'service-principal');
    assert.match(auth.summary, /Databricks CLI profile "sp"/);
    assert.equal(await auth.getDatabricksToken(), 'tok');
    assert.equal(cliCalled, false);
    assert.equal(requests[0].url, 'https://dbc-1.cloud.databricks.com/oidc/v1/token');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Mode E reports a missing CLI clearly', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbc-'));
  try {
    await fs.writeFile(path.join(dir, '.databrickscfg'), '[dev]\nhost = https://adb-9.9.azuredatabricks.net\n');
    const auth = await createProfileAuth(
      'dev',
      deps(fakeFetch(() => undefined).fetchFn, {
        homeDir: dir,
        runCli: async () => {
          throw Object.assign(new Error('spawn databricks ENOENT'), { code: 'ENOENT' });
        },
      }),
    );
    const err = await auth.getDatabricksToken().catch((e) => e);
    assert.equal(explainError(err, 'databricks-cli').kind, 'cli');
    await assert.rejects(createProfileAuth('nope', deps(fakeFetch(() => undefined).fetchFn, { homeDir: dir })), /not found/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
