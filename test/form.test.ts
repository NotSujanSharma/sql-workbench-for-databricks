import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConnectionConfig } from '../src/connections';
import { checkForm, emptyForm, FormContext, formFromConnection, FormValues, parseWarehouseId } from '../src/formModel';
import { toStatementView } from '../src/results';

const GUID = '11111111-2222-3333-4444-555555555555';
const WAREHOUSE = '1234567890abcdef';

function ctx(extra: Partial<FormContext> = {}): FormContext {
  return {
    validateName: (name) => (!name.trim() ? 'Enter a name.' : name === 'taken' ? 'A connection named "taken" already exists.' : undefined),
    hasSavedSecret: false,
    profiles: [{ name: 'dev', host: 'https://adb-9.9.azuredatabricks.net/', kind: 'databricks auth login', file: '/home/u/.databrickscfg' }],
    ...extra,
  };
}

function form(values: Partial<FormValues>): FormValues {
  return { ...emptyForm(), name: 'dev-spn', warehouseId: WAREHOUSE, ...values };
}

test('Azure SPN: every field is required, and the result is a clean connection', () => {
  const empty = checkForm(form({ authMode: 'azure-spn' }), ctx());
  assert.deepEqual(Object.keys(empty.errors).sort(), ['clientId', 'host', 'secret', 'tenantId']);
  const ok = checkForm(form({ authMode: 'azure-spn', host: 'adb-1.2.azuredatabricks.net', tenantId: GUID, clientId: GUID, secret: ' s3cret ', profile: 'dev' }), ctx());
  assert.deepEqual(ok.errors, {});
  assert.equal(ok.secret, 's3cret');
  assert.deepEqual(ok.connection, {
    name: 'dev-spn',
    authMode: 'azure-spn',
    host: 'https://adb-1.2.azuredatabricks.net',
    tenantId: GUID,
    clientId: GUID,
    profile: undefined,
    warehouseId: WAREHOUSE,
    warehouseName: undefined,
    catalog: undefined,
    schema: undefined,
  });
});

test('Azure modes warn about non-Azure workspaces but still allow them', () => {
  const r = checkForm(form({ authMode: 'azure-cli', host: 'https://dbc-1.cloud.databricks.com' }), ctx());
  assert.deepEqual(r.errors, {});
  assert.match(r.warnings.host ?? '', /only works with Azure Databricks/);
});

test('tenant is optional for personal logins but must look like a tenant', () => {
  assert.deepEqual(checkForm(form({ authMode: 'vscode-microsoft', host: 'adb-1.azuredatabricks.net' }), ctx()).errors, {});
  assert.match(checkForm(form({ authMode: 'vscode-microsoft', host: 'adb-1.azuredatabricks.net', tenantId: 'not a tenant' }), ctx()).errors.tenantId ?? '', /GUID/);
  assert.deepEqual(checkForm(form({ authMode: 'azure-cli', host: 'adb-1.azuredatabricks.net', tenantId: 'contoso.onmicrosoft.com' }), ctx()).errors, {});
});

test('editing keeps the saved secret only for the same sign-in mode', () => {
  const editing: ConnectionConfig = { id: 'x', name: 'dev-spn', authMode: 'databricks-m2m', host: 'https://h', clientId: GUID, warehouseId: WAREHOUSE };
  const same = checkForm(form({ authMode: 'databricks-m2m', host: 'h.cloud.databricks.com', clientId: GUID }), ctx({ editing, hasSavedSecret: true }));
  assert.deepEqual(same.errors, {});
  assert.equal(same.secret, undefined, 'no new secret: keep the saved one');
  const switched = checkForm(form({ authMode: 'azure-spn', host: 'adb-1.azuredatabricks.net', clientId: GUID, tenantId: GUID }), ctx({ editing, hasSavedSecret: true }));
  assert.match(switched.errors.secret ?? '', /for this sign-in mode/);
});

test('profile mode takes the host from the profile', () => {
  const r = checkForm(form({ authMode: 'databricks-cli', profile: 'dev', host: 'ignored.example.com' }), ctx());
  assert.deepEqual(r.errors, {});
  assert.equal(r.connection?.host, 'https://adb-9.9.azuredatabricks.net');
  assert.equal(r.connection?.profile, 'dev');
  assert.equal(r.connection?.clientId, undefined);
  assert.match(checkForm(form({ authMode: 'databricks-cli', profile: 'gone' }), ctx()).errors.profile ?? '', /not in your Databricks config/);
  assert.match(checkForm(form({ authMode: 'databricks-cli' }), ctx({ profiles: [] })).errors.profile ?? '', /databricks auth login/);
});

test('warehouse, catalog and schema are checked, except for Browse (sign-in only)', () => {
  const base = { authMode: 'azure-cli' as const, host: 'adb-1.azuredatabricks.net' };
  const missing = checkForm(form({ ...base, warehouseId: '' }), ctx());
  assert.match(missing.errors.warehouseId ?? '', /Choose a SQL warehouse/);
  assert.deepEqual(checkForm(form({ ...base, warehouseId: '' }), ctx(), 'signin').errors, {});
  const fromPath = checkForm(form({ ...base, warehouseId: ' /sql/1.0/warehouses/abcdef0123456789 ' }), ctx());
  assert.equal(fromPath.connection?.warehouseId, 'abcdef0123456789');
  assert.match(checkForm(form({ ...base, warehouseId: 'not a warehouse!' }), ctx()).errors.warehouseId ?? '', /HTTP path/);
  const names = checkForm(form({ ...base, catalog: ' `main` ', schema: 'sales' }), ctx());
  assert.equal(names.connection?.catalog, 'main');
  assert.equal(names.connection?.schema, 'sales');
  assert.match(checkForm(form({ ...base, catalog: 'main.sales' }), ctx()).errors.catalog ?? '', /one catalog/);
  assert.match(checkForm(form({ ...base, catalog: 'main', schema: 'main.sales' }), ctx()).errors.schema ?? '', /without the catalog/);
  assert.match(checkForm(form({ ...base, schema: 'sales' }), ctx()).warnings.schema ?? '', /default catalog/);
});

test('warehouse IDs come from the ID, the HTTP path or a JDBC URL', () => {
  assert.equal(parseWarehouseId('abcdef0123456789'), 'abcdef0123456789');
  assert.equal(parseWarehouseId('/sql/1.0/warehouses/abcdef0123456789'), 'abcdef0123456789');
  assert.equal(
    parseWarehouseId('jdbc:databricks://adb-1.2.azuredatabricks.net:443/default;transportMode=http;ssl=1;httpPath=/sql/1.0/warehouses/abcdef0123456789;'),
    'abcdef0123456789',
  );
  assert.equal(parseWarehouseId(''), undefined);
  assert.equal(parseWarehouseId('../../etc'), undefined);
});

test('the name is checked when saving, not when testing', () => {
  const values = form({ authMode: 'azure-cli', host: 'adb-1.azuredatabricks.net', name: 'taken' });
  assert.match(checkForm(values, ctx()).errors.name ?? '', /already exists/);
  assert.deepEqual(checkForm(values, ctx(), 'test').errors, {});
});

test('formFromConnection round-trips through checkForm', () => {
  const saved: ConnectionConfig = {
    id: 'x',
    name: 'prod',
    authMode: 'azure-cli',
    host: 'https://adb-1.2.azuredatabricks.net',
    tenantId: GUID,
    warehouseId: WAREHOUSE,
    warehouseName: 'Shared Large',
    catalog: 'main',
    schema: 'sales',
  };
  const values = formFromConnection(saved, true);
  assert.equal(values.allowAi, true);
  assert.equal(values.secret, '');
  const r = checkForm(values, ctx({ editing: saved, validateName: () => undefined }));
  const { id: _id, ...rest } = saved;
  assert.deepEqual(r.connection, { ...rest, clientId: undefined, profile: undefined });
});

test('results are shaped as plain JSON for the grid', () => {
  const view = toStatementView({
    command: 'SELECT',
    rowCount: 2,
    fields: [
      { name: 'id', type: 'INT' },
      { name: 'meta', type: 'MAP<STRING,STRING>' },
    ],
    rows: [
      [1, { a: 1 }],
      [2, null],
    ],
    truncated: false,
  });
  assert.equal(view.summary, '2 rows');
  assert.deepEqual(view.columns, [
    { name: 'id', type: 'INT', numeric: true },
    { name: 'meta', type: 'MAP<STRING,STRING>', numeric: false },
  ]);
  assert.deepEqual(view.rows, [
    [1, '{"a":1}'],
    [2, null],
  ]);
  assert.equal(toStatementView({ command: 'CREATE', rowCount: null, fields: [], rows: [], truncated: false }).summary, 'CREATE: OK');
});
