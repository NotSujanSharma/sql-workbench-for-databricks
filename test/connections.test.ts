import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConnectionStore, normalizeHost, secretKey } from '../src/connections';
import { MemorySecrets, MemoryState } from './helpers';

function newStore() {
  const state = new MemoryState();
  const secrets = new MemorySecrets();
  return { store: new ConnectionStore(state, secrets), state, secrets };
}

test('normalizeHost keeps only the origin', () => {
  assert.equal(normalizeHost('adb-123.4.azuredatabricks.net'), 'https://adb-123.4.azuredatabricks.net');
  assert.equal(normalizeHost('https://ADB-123.4.azuredatabricks.net/?o=123#workspace'), 'https://adb-123.4.azuredatabricks.net');
  assert.equal(normalizeHost('  '), '');
});

test('add stores details in state and the secret only in secret storage', async () => {
  const { store, state, secrets } = newStore();
  const conn = await store.add(
    { name: ' prod-spn ', authMode: 'azure-spn', host: 'adb-1.2.azuredatabricks.net', tenantId: 't', clientId: 'c', warehouseId: '1234567890abcdef', catalog: 'main' },
    'super-secret-value',
  );
  assert.equal(conn.name, 'prod-spn');
  assert.equal(conn.warehouseId, '1234567890abcdef');
  assert.equal(conn.catalog, 'main');
  assert.equal(conn.host, 'https://adb-1.2.azuredatabricks.net');
  assert.equal(secrets.data.get(secretKey(conn.id)), 'super-secret-value');
  assert.equal(secretKey(conn.id), `dbsqlWorkbench.secret.${conn.id}`);
  assert.ok(!JSON.stringify([...state.data.values()]).includes('super-secret-value'), 'secret must not be in globalState');
  assert.equal(await store.getSecret(conn.id), 'super-secret-value');
  assert.deepEqual(store.list().map((c) => c.name), ['prod-spn']);
});

test('names must be unique (case-insensitive) and non-empty', async () => {
  const { store } = newStore();
  await store.add({ name: 'Dev', authMode: 'azure-cli', host: 'h.azuredatabricks.net' });
  assert.match(store.validateName('dev') ?? '', /already exists/);
  assert.match(store.validateName('') ?? '', /Enter a name/);
  await assert.rejects(store.add({ name: 'DEV', authMode: 'azure-cli', host: 'h' }), /already exists/);
});

test('update keeps the id, replaces the secret, and drops it when the new mode needs none', async () => {
  const { store, secrets } = newStore();
  const conn = await store.add({ name: 'a', authMode: 'databricks-m2m', host: 'h.cloud.databricks.com', clientId: 'c' }, 's1');
  await store.update({ ...conn, name: 'b' }, 's2');
  assert.equal(store.get(conn.id)?.name, 'b');
  assert.equal(secrets.data.get(secretKey(conn.id)), 's2');
  await store.update({ ...store.get(conn.id)!, authMode: 'azure-cli' });
  assert.equal(secrets.data.has(secretKey(conn.id)), false);
});

test('delete removes the connection and its secret', async () => {
  const { store, secrets } = newStore();
  let changes = 0;
  store.onDidChange(() => changes++);
  const conn = await store.add({ name: 'x', authMode: 'azure-spn', host: 'h.azuredatabricks.net' }, 'sekret-1234');
  await store.delete(conn.id);
  assert.equal(store.list().length, 0);
  assert.equal(secrets.data.size, 0);
  assert.equal(changes, 2);
});

test('list returns copies, so callers cannot change stored state by accident', async () => {
  const { store } = newStore();
  const conn = await store.add({ name: 'x', authMode: 'azure-cli', host: 'h.azuredatabricks.net' });
  store.list()[0].name = 'changed';
  assert.equal(store.get(conn.id)?.name, 'x');
});
