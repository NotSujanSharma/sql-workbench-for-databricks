import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { contextLabel, FileBindings } from '../src/bindings';
import { historyFile, HistoryFile, MAX_SQL_CHARS, QueryHistory } from '../src/history';
import { redact } from '../src/redact';
import { MemoryState } from './helpers';

function memoryFile(initial?: string): HistoryFile & { text?: string; writes: number } {
  const f = {
    text: initial,
    writes: 0,
    read: async () => f.text,
    write: async (text: string) => {
      f.text = text;
      f.writes++;
    },
  };
  return f;
}

const entry = (sql: string, extra: Partial<Parameters<QueryHistory['add']>[0]> = {}) => ({
  connectionId: 'c1',
  connectionName: 'dev',
  catalog: 'main',
  schema: 'sales',
  warehouseName: 'Starter',
  sql,
  startedAt: Date.now(),
  durationMs: 12,
  status: 'ok' as const,
  summary: '1 row',
  ...extra,
});

test('history: newest first, capped, persisted, and passwords masked', async () => {
  const file = memoryFile();
  const history = new QueryHistory(file, () => 3);
  for (const n of [1, 2, 3, 4]) {
    await history.add(entry(`SELECT ${n}`));
  }
  assert.deepEqual(history.list().map((e) => e.sql), ['SELECT 4', 'SELECT 3', 'SELECT 2']);
  const masked = await history.add(entry("CREATE CONNECTION c TYPE postgresql OPTIONS (password 'hunter2hunter2')", { summary: "error near PASSWORD 'hunter2hunter2'" }));
  assert.ok(!masked!.sql.includes('hunter2hunter2'));
  assert.ok(!masked!.summary.includes('hunter2hunter2'));
  assert.ok(!file.text!.includes('hunter2hunter2'), 'nothing secret on disk');
  const reloaded = new QueryHistory(file, () => 3);
  await reloaded.load();
  assert.equal(reloaded.list().length, 3);
  await reloaded.remove(reloaded.list()[0].id);
  assert.equal(reloaded.list().length, 2);
  await reloaded.clear();
  assert.equal(JSON.parse(file.text!).length, 0);
});

test('history: very long SQL is cut, 0 turns history off, and a damaged file is ignored', async () => {
  const long = new QueryHistory(memoryFile(), () => 10);
  const stored = await long.add(entry(`SELECT '${'x'.repeat(MAX_SQL_CHARS)}'`));
  assert.ok(stored!.sql.length < MAX_SQL_CHARS + 100);
  assert.match(stored!.sql, /cut: the query was longer/);
  const off = memoryFile();
  assert.equal(await new QueryHistory(off, () => 0).add(entry('SELECT 1')), undefined);
  assert.equal(off.writes, 0);
  const damaged = new QueryHistory(memoryFile('{not json'), () => 10);
  await damaged.load();
  assert.deepEqual(damaged.list(), []);
});

test('history file: written atomically, private, and read back', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbc-'));
  try {
    const file = historyFile(path.join(dir, 'storage'));
    assert.equal(await file.read(), undefined);
    await file.write('[]');
    assert.equal(await file.read(), '[]');
    if (process.platform !== 'win32') {
      assert.equal((await fs.stat(path.join(dir, 'storage', 'query-history.json'))).mode & 0o777, 0o600);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('redact masks SQL passwords in logs too', () => {
  assert.equal(redact("CREATE ROLE x LOGIN PASSWORD 'it''s secret'"), "CREATE ROLE x LOGIN PASSWORD '***'");
});

test('file connections: catalog and schema are kept, empty ones dropped; move, forget, prune', async () => {
  const bindings = new FileBindings(new MemoryState());
  let changes = 0;
  bindings.onDidChange(() => changes++);
  await bindings.set('file:///a.sql', { connectionId: 'c1', catalog: 'main', schema: 'sales' });
  await bindings.set('untitled:Untitled-1', { connectionId: 'c2', catalog: '', schema: undefined });
  await bindings.set('untitled:Untitled-2', { connectionId: 'c1' });
  assert.deepEqual(bindings.get('untitled:Untitled-1'), { connectionId: 'c2' });
  await bindings.move('file:///a.sql', 'file:///b.sql');
  assert.equal(bindings.get('file:///a.sql'), undefined);
  assert.deepEqual(bindings.get('file:///b.sql'), { connectionId: 'c1', catalog: 'main', schema: 'sales' });
  await bindings.pruneUntitled((uri) => uri === 'untitled:Untitled-2');
  assert.equal(bindings.get('untitled:Untitled-1'), undefined);
  assert.ok(bindings.get('untitled:Untitled-2'));
  await bindings.removeConnection('c1');
  assert.equal(bindings.get('file:///b.sql'), undefined);
  assert.equal(bindings.get('untitled:Untitled-2'), undefined);
  assert.ok(changes >= 5);
  assert.equal(contextLabel('main', 'sales'), 'main.sales');
  assert.equal(contextLabel(undefined, 'sales'), 'sales');
  assert.equal(contextLabel(), '');
});
