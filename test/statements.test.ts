import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabricksApi, ExecuteRequest, ResultChunk, StatementResponse } from '../src/databricksApi';
import { executeSql, SqlError, StatementCancelledError } from '../src/statements';

/** A scripted Statement Execution API: each GET returns the next response. */
function fakeApi(first: StatementResponse, polls: StatementResponse[] = [], chunks: Record<string, ResultChunk> = {}) {
  const calls: string[] = [];
  let body: ExecuteRequest | undefined;
  const api = {
    executeStatement: async (b: ExecuteRequest) => {
      body = b;
      calls.push('execute');
      return first;
    },
    getStatement: async (id: string) => {
      calls.push(`get ${id}`);
      return polls.shift() ?? { statement_id: id, status: { state: 'RUNNING' } };
    },
    getChunk: async (link: string) => {
      calls.push(`chunk ${link}`);
      return chunks[link];
    },
    cancelStatement: async (id: string) => {
      calls.push(`cancel ${id}`);
    },
  };
  return { api: api as unknown as DatabricksApi, calls, body: () => body };
}

const columns = [
  { name: 'id', type_name: 'INT', type_text: 'INT' },
  { name: 'big', type_name: 'LONG', type_text: 'BIGINT' },
  { name: 'ok', type_name: 'BOOLEAN', type_text: 'BOOLEAN' },
  { name: 'price', type_name: 'DECIMAL', type_text: 'DECIMAL(10,2)' },
  { name: 'note', type_name: 'STRING', type_text: 'STRING' },
];
const noSleep = async () => undefined;

test('a finished statement: request body, typed values, chunks and the row limit', async () => {
  const { api, calls, body } = fakeApi(
    {
      statement_id: 'st-1',
      status: { state: 'SUCCEEDED' },
      manifest: { schema: { columns }, total_row_count: 3, truncated: false },
      result: { data_array: [['1', '9007199254740993', 'true', '1.50', null]], next_chunk_internal_link: '/api/2.0/sql/statements/st-1/result/chunks/1' },
    },
    [],
    {
      '/api/2.0/sql/statements/st-1/result/chunks/1': {
        data_array: [
          ['2', '5', 'false', '2.00', 'x'],
          ['3', '6', null, '3.00', 'y'],
        ],
      },
    },
  );
  const result = await executeSql(api, 'SELECT * FROM t', { warehouseId: 'w1', catalog: 'main', schema: 'sales', maxRows: 2, timeoutSeconds: 0, sleep: noSleep });
  assert.deepEqual(body(), {
    statement: 'SELECT * FROM t',
    warehouse_id: 'w1',
    catalog: 'main',
    schema: 'sales',
    row_limit: 2,
    disposition: 'INLINE',
    format: 'JSON_ARRAY',
    wait_timeout: '5s',
    on_wait_timeout: 'CONTINUE',
  });
  assert.deepEqual(result.fields.map((f) => f.type), ['INT', 'BIGINT', 'BOOLEAN', 'DECIMAL(10,2)', 'STRING']);
  assert.deepEqual(result.rows, [
    [1, '9007199254740993', true, '1.50', null],
    [2, '5', false, '2.00', 'x'],
  ]);
  assert.equal(result.truncated, true, 'more rows than were read');
  assert.equal(result.command, 'SELECT');
  assert.equal(result.statementId, 'st-1');
  assert.deepEqual(calls, ['execute', 'chunk /api/2.0/sql/statements/st-1/result/chunks/1']);
});

test('a queued statement is polled until it finishes, and reports that it waits for the warehouse', async () => {
  const states: string[] = [];
  const { api, calls } = fakeApi({ statement_id: 'st-2', status: { state: 'PENDING' } }, [
    { statement_id: 'st-2', status: { state: 'PENDING' } },
    { statement_id: 'st-2', status: { state: 'RUNNING' } },
    { statement_id: 'st-2', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [] } } },
  ]);
  const result = await executeSql(api, 'CREATE TABLE x (a INT)', { warehouseId: 'w1', maxRows: 10, timeoutSeconds: 0, sleep: noSleep, onState: (s) => states.push(s) });
  assert.deepEqual(states, ['PENDING', 'PENDING', 'RUNNING']);
  assert.deepEqual(calls, ['execute', 'get st-2', 'get st-2', 'get st-2']);
  assert.equal(result.command, 'CREATE');
  assert.deepEqual(result.fields, []);
  assert.equal(result.rowCount, null);
});

test('a failed statement becomes a SqlError with its class and SQLSTATE', async () => {
  const { api } = fakeApi({
    statement_id: 'st-3',
    status: {
      state: 'FAILED',
      error: { error_code: 'BAD_REQUEST', message: '[TABLE_OR_VIEW_NOT_FOUND] The table or view `nope` cannot be found. SQLSTATE: 42P01; line 1 pos 14' },
    },
  });
  const err = await executeSql(api, 'SELECT * FROM nope', { warehouseId: 'w1', maxRows: 10, timeoutSeconds: 0, sleep: noSleep }).catch((e) => e);
  assert.ok(err instanceof SqlError);
  assert.equal(err.errorClass, 'TABLE_OR_VIEW_NOT_FOUND');
  assert.equal(err.sqlState, '42P01');
  assert.equal(err.statementId, 'st-3');
});

test('cancelling stops polling and cancels the statement on the warehouse', async () => {
  const abort = new AbortController();
  const { api, calls } = fakeApi({ statement_id: 'st-4', status: { state: 'RUNNING' } });
  const err = await executeSql(api, 'SELECT sleep()', {
    warehouseId: 'w1',
    maxRows: 10,
    timeoutSeconds: 0,
    signal: abort.signal,
    sleep: async () => abort.abort(),
  }).catch((e) => e);
  assert.ok(err instanceof StatementCancelledError);
  assert.equal(err.reason, 'user');
  assert.deepEqual(calls, ['execute', 'cancel st-4']);
});

test('the query timeout cancels the statement too', async () => {
  let now = 0;
  const { api, calls } = fakeApi({ statement_id: 'st-5', status: { state: 'RUNNING' } });
  const err = await executeSql(api, 'SELECT 1', {
    warehouseId: 'w1',
    maxRows: 10,
    timeoutSeconds: 30,
    now: () => now,
    sleep: async () => {
      now += 20_000;
    },
  }).catch((e) => e);
  assert.ok(err instanceof StatementCancelledError);
  assert.equal(err.reason, 'timeout');
  assert.match(err.message, /30 s/);
  assert.deepEqual(calls, ['execute', 'get st-5', 'get st-5', 'cancel st-5'], 'cancelled at the first check past 30 s');
});

test('CLOSED and CANCELED states are reported, not shown as empty results', async () => {
  const closed = fakeApi({ statement_id: 'st-6', status: { state: 'CLOSED' } });
  await assert.rejects(executeSql(closed.api, 'SELECT 1', { warehouseId: 'w', maxRows: 1, timeoutSeconds: 0, sleep: noSleep }), /no longer has its result/);
  const canceled = fakeApi({ statement_id: 'st-7', status: { state: 'CANCELED' } });
  const err = await executeSql(canceled.api, 'SELECT 1', { warehouseId: 'w', maxRows: 1, timeoutSeconds: 0, sleep: noSleep }).catch((e) => e);
  assert.ok(err instanceof StatementCancelledError);
  assert.equal(err.reason, 'server');
});
