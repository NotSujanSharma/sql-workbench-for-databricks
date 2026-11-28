import { DatabricksApi, ResultChunk, StatementColumn, StatementResponse, StatementState } from './databricksApi';
import { ResultField, StatementResult } from './results';
import { firstKeyword } from './sqlText';

/** A statement Databricks ran and rejected: syntax errors, missing tables, permissions and so on. */
export class SqlError extends Error {
  /** The error class Databricks puts in brackets, for example TABLE_OR_VIEW_NOT_FOUND. */
  readonly errorClass?: string;

  constructor(
    message: string,
    readonly sqlState?: string,
    readonly errorCode?: string,
    readonly statementId?: string,
  ) {
    super(message);
    this.name = 'SqlError';
    this.errorClass = /^\s*\[([A-Z0-9_.]+)\]/.exec(message)?.[1];
  }
}

export class StatementCancelledError extends Error {
  constructor(readonly reason: 'user' | 'timeout' | 'server', message: string) {
    super(message);
    this.name = 'StatementCancelledError';
  }
}

export interface RunOptions {
  warehouseId: string;
  catalog?: string;
  schema?: string;
  maxRows: number;
  /** 0 means no limit. */
  timeoutSeconds: number;
  /** Aborting it cancels the statement on the warehouse. */
  signal?: AbortSignal;
  /** Called while the statement waits for the warehouse (PENDING) or runs. */
  onState?: (state: 'PENDING' | 'RUNNING', statementId: string) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
  });
}

const INTEGER_TYPES = new Set(['BYTE', 'SHORT', 'INT', 'INTEGER', 'TINYINT', 'SMALLINT']);
const FLOAT_TYPES = new Set(['FLOAT', 'DOUBLE', 'REAL']);

/**
 * JSON_ARRAY results are strings (or null). Small numbers and booleans become JS values so
 * the grid sorts them properly; BIGINT and DECIMAL stay strings so no precision is lost.
 */
function convert(value: string | null, column: StatementColumn | undefined): unknown {
  if (value === null || value === undefined || !column) {
    return value ?? null;
  }
  const type = (column.type_name ?? '').toUpperCase();
  if (type === 'BOOLEAN') {
    return value === 'true' ? true : value === 'false' ? false : value;
  }
  if (INTEGER_TYPES.has(type) || FLOAT_TYPES.has(type)) {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  }
  return value;
}

function toFields(columns: StatementColumn[]): ResultField[] {
  return columns.map((c) => ({ name: c.name, type: c.type_text || c.type_name || '' }));
}

function failure(res: StatementResponse): SqlError {
  const error = res.status?.error;
  const message = error?.message?.trim() || 'The statement failed without an error message.';
  const sqlState = res.status?.sql_state ?? /SQLSTATE: ([0-9A-Z]{5})/.exec(message)?.[1];
  return new SqlError(message, sqlState, error?.error_code, res.statement_id);
}

const ACTIVE: ReadonlySet<StatementState | undefined> = new Set<StatementState | undefined>(['PENDING', 'RUNNING']);

/**
 * Runs one statement on a SQL warehouse through the Statement Execution API and reads up to
 * maxRows rows of its INLINE result. Each call stands alone: there is no session, so SET,
 * temporary views and session variables do not carry over to the next call.
 */
export async function executeSql(api: DatabricksApi, sql: string, options: RunOptions): Promise<StatementResult> {
  const sleep = options.sleep ?? abortableSleep;
  const now = options.now ?? Date.now;
  const started = now();
  const maxRows = Math.max(1, Math.floor(options.maxRows));
  let res = await api.executeStatement({
    statement: sql,
    warehouse_id: options.warehouseId,
    ...(options.catalog ? { catalog: options.catalog } : {}),
    ...(options.schema ? { schema: options.schema } : {}),
    row_limit: maxRows,
    disposition: 'INLINE',
    format: 'JSON_ARRAY',
    wait_timeout: '5s',
    on_wait_timeout: 'CONTINUE',
  });
  const statementId = res.statement_id;
  const cancel = async (reason: 'user' | 'timeout') => {
    if (statementId) {
      await api.cancelStatement(statementId).catch(() => undefined);
    }
    throw new StatementCancelledError(
      reason,
      reason === 'user' ? 'The query was cancelled.' : `The query was cancelled after ${options.timeoutSeconds} s (the query timeout).`,
    );
  };

  let delay = 250;
  while (ACTIVE.has(res.status?.state)) {
    if (!statementId) {
      throw new Error('Databricks did not return a statement ID.');
    }
    if (options.signal?.aborted) {
      await cancel('user');
    }
    if (options.timeoutSeconds > 0 && now() - started >= options.timeoutSeconds * 1000) {
      await cancel('timeout');
    }
    options.onState?.(res.status!.state as 'PENDING' | 'RUNNING', statementId);
    await sleep(delay, options.signal);
    delay = Math.min(Math.round(delay * 1.5), 2000);
    if (options.signal?.aborted) {
      await cancel('user');
    }
    res = await api.getStatement(statementId);
  }

  switch (res.status?.state) {
    case 'SUCCEEDED':
      break;
    case 'FAILED':
      throw failure(res);
    case 'CANCELED':
      throw new StatementCancelledError(options.signal?.aborted ? 'user' : 'server', 'The query was cancelled on the warehouse.');
    case 'CLOSED':
      throw new Error('The statement finished, but Databricks no longer has its result. Run it again.');
    default:
      throw new Error(`Unexpected statement state from Databricks: ${res.status?.state ?? 'none'}.`);
  }

  const columns = res.manifest?.schema?.columns ?? [];
  const rows: unknown[][] = [];
  let chunk: ResultChunk | undefined = res.result;
  if (!chunk && columns.length && statementId && (res.manifest?.total_chunk_count ?? 0) > 0) {
    chunk = await api.getChunk(`/api/2.0/sql/statements/${encodeURIComponent(statementId)}/result/chunks/0`);
  }
  while (chunk) {
    for (const raw of chunk.data_array ?? []) {
      if (rows.length >= maxRows) {
        break;
      }
      rows.push(raw.map((value, i) => convert(value, columns[i])));
    }
    if (rows.length >= maxRows || !chunk.next_chunk_internal_link) {
      break;
    }
    chunk = await api.getChunk(chunk.next_chunk_internal_link);
  }
  const total = res.manifest?.total_row_count;
  return {
    command: firstKeyword(sql),
    rowCount: total ?? (columns.length ? rows.length : null),
    fields: toFields(columns),
    rows,
    truncated: !!res.manifest?.truncated || (typeof total === 'number' && total > rows.length),
    statementId,
  };
}
