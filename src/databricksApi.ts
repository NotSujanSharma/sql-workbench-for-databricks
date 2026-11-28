import { redact } from './redact';

export type FetchFn = typeof fetch;

export class DatabricksApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errorCode: string | undefined,
    readonly path: string,
  ) {
    super(message);
    this.name = 'DatabricksApiError';
  }
}

export interface Identity {
  userName: string;
  displayName?: string;
  id?: string;
  isServicePrincipal: boolean;
}

export type WarehouseState = 'RUNNING' | 'STARTING' | 'STOPPED' | 'STOPPING' | 'DELETING' | 'DELETED';

export interface WarehouseInfo {
  id: string;
  name: string;
  state?: WarehouseState | string;
  size?: string;
  /** PRO, CLASSIC, or another type the API reports. */
  type?: string;
  serverless: boolean;
}

export type StatementState = 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED' | 'CLOSED';

export interface StatementColumn {
  name: string;
  position?: number;
  type_name?: string;
  type_text?: string;
}

/** The Statement Execution API's response, as far as this extension reads it. */
export interface StatementResponse {
  statement_id?: string;
  status?: {
    state?: StatementState;
    error?: { error_code?: string; message?: string };
    sql_state?: string;
  };
  manifest?: {
    schema?: { columns?: StatementColumn[] };
    total_row_count?: number;
    total_chunk_count?: number;
    truncated?: boolean;
  };
  result?: ResultChunk;
}

export interface ResultChunk {
  chunk_index?: number;
  row_offset?: number;
  row_count?: number;
  data_array?: Array<Array<string | null>>;
  next_chunk_index?: number;
  next_chunk_internal_link?: string;
}

export interface ExecuteRequest {
  statement: string;
  warehouse_id: string;
  catalog?: string;
  schema?: string;
  row_limit?: number;
  wait_timeout?: string;
  on_wait_timeout?: 'CONTINUE' | 'CANCEL';
  disposition?: 'INLINE';
  format?: 'JSON_ARRAY';
}

export interface CatalogInfo {
  name: string;
  comment?: string;
  type?: string;
}

export interface SchemaInfo {
  name: string;
  catalog: string;
  comment?: string;
}

export interface ColumnInfo {
  name: string;
  /** The full SQL type, for example DECIMAL(10,2) or ARRAY<STRING>. */
  type: string;
  nullable: boolean;
  comment?: string;
  position?: number;
  partitionIndex?: number;
}

export interface TableInfo {
  catalog: string;
  schema: string;
  name: string;
  /** MANAGED, EXTERNAL, VIEW, MATERIALIZED_VIEW, STREAMING_TABLE, FOREIGN and so on. */
  type: string;
  format?: string;
  comment?: string;
  /** Only filled in by getTable. */
  columns?: ColumnInfo[];
}

/** "running · Small · serverless" */
export function warehouseDescription(w: Pick<WarehouseInfo, 'state' | 'size' | 'serverless'>): string {
  return [w.state?.toLowerCase(), w.size, w.serverless ? 'serverless' : ''].filter(Boolean).join(' · ');
}

const SP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:ServicePrincipal';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Most names a list returns, so a huge catalog cannot stall the sidebar or autocomplete. */
export const MAX_LIST_ITEMS = 2000;

interface RawWarehouse {
  id?: string;
  name?: string;
  state?: string;
  cluster_size?: string;
  warehouse_type?: string;
  enable_serverless_compute?: boolean;
}

interface RawTable {
  name?: string;
  catalog_name?: string;
  schema_name?: string;
  table_type?: string;
  data_source_format?: string;
  comment?: string;
  columns?: Array<{ name?: string; type_text?: string; type_name?: string; nullable?: boolean; comment?: string; position?: number; partition_index?: number }>;
}

function toWarehouse(raw: RawWarehouse): WarehouseInfo {
  return {
    id: raw.id ?? '',
    name: raw.name ?? raw.id ?? '',
    state: raw.state,
    size: raw.cluster_size,
    type: raw.warehouse_type,
    serverless: !!raw.enable_serverless_compute,
  };
}

function toTable(raw: RawTable, catalog: string, schema: string): TableInfo {
  return {
    catalog: raw.catalog_name ?? catalog,
    schema: raw.schema_name ?? schema,
    name: raw.name ?? '',
    type: raw.table_type ?? 'TABLE',
    format: raw.data_source_format,
    comment: raw.comment || undefined,
    columns: raw.columns
      ?.map((c) => ({
        name: c.name ?? '',
        type: c.type_text || c.type_name || '',
        nullable: c.nullable !== false,
        comment: c.comment || undefined,
        position: c.position,
        partitionIndex: c.partition_index,
      }))
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0)),
  };
}

/** Small REST client for the Databricks workspace APIs this extension needs. */
export class DatabricksApi {
  constructor(
    readonly host: string,
    private readonly getToken: () => Promise<string>,
    private readonly fetchFn: FetchFn = fetch,
    private readonly timeoutMs = 60_000,
  ) {}

  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, query?: Record<string, string>): Promise<T> {
    const url = new URL(path, this.host);
    for (const [key, value] of Object.entries(query ?? {})) {
      url.searchParams.set(key, value);
    }
    const token = await this.getToken();
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const cause = (err as { cause?: unknown }).cause;
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Could not reach ${this.host} (${method} ${url.pathname}): ${message}`, { cause });
    }
    const text = await response.text();
    let json: Record<string, unknown> = {};
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        if (!response.ok) {
          throw new DatabricksApiError(
            `Databricks API ${method} ${url.pathname} failed with HTTP ${response.status}: ${redact(text.slice(0, 300))}`,
            response.status,
            undefined,
            url.pathname,
          );
        }
      }
    }
    if (!response.ok) {
      const code = (json.error_code ?? json.error) as string | undefined;
      const message = (json.message ?? json.error_description ?? text.slice(0, 300)) as string;
      throw new DatabricksApiError(
        redact(`Databricks API ${method} ${url.pathname} failed (HTTP ${response.status}${code ? ` ${code}` : ''}): ${message}`),
        response.status,
        code,
        url.pathname,
      );
    }
    return json as T;
  }

  async me(): Promise<Identity> {
    const me = await this.request<{
      userName?: string;
      displayName?: string;
      id?: string;
      applicationId?: string;
      schemas?: string[];
    }>('GET', '/api/2.0/preview/scim/v2/Me');
    const userName = me.userName ?? me.applicationId ?? '';
    const isServicePrincipal =
      (me.schemas ?? []).includes(SP_SCHEMA) || !!me.applicationId || (UUID.test(userName) && !userName.includes('@'));
    return { userName, displayName: me.displayName, id: me.id, isServicePrincipal };
  }

  // ---- SQL warehouses ------------------------------------------------------------

  async listWarehouses(): Promise<WarehouseInfo[]> {
    const raw = await this.listAll<RawWarehouse>('/api/2.0/sql/warehouses', 'warehouses');
    return raw.map(toWarehouse).filter((w) => w.id);
  }

  async getWarehouse(id: string): Promise<WarehouseInfo> {
    return toWarehouse(await this.request<RawWarehouse>('GET', `/api/2.0/sql/warehouses/${encodeURIComponent(id)}`));
  }

  async startWarehouse(id: string): Promise<void> {
    await this.request('POST', `/api/2.0/sql/warehouses/${encodeURIComponent(id)}/start`, {});
  }

  // ---- Statement Execution API ---------------------------------------------------

  executeStatement(body: ExecuteRequest): Promise<StatementResponse> {
    return this.request<StatementResponse>('POST', '/api/2.0/sql/statements', body);
  }

  getStatement(statementId: string): Promise<StatementResponse> {
    return this.request<StatementResponse>('GET', `/api/2.0/sql/statements/${encodeURIComponent(statementId)}`);
  }

  /** The next chunk of an INLINE result, by the opaque link the previous chunk gave. */
  getChunk(internalLink: string): Promise<ResultChunk> {
    if (!internalLink.startsWith('/api/')) {
      throw new Error('Unexpected result chunk link from Databricks.');
    }
    return this.request<ResultChunk>('GET', internalLink);
  }

  async cancelStatement(statementId: string): Promise<void> {
    await this.request('POST', `/api/2.0/sql/statements/${encodeURIComponent(statementId)}/cancel`, {});
  }

  // ---- Unity Catalog ---------------------------------------------------------------

  async listCatalogs(): Promise<CatalogInfo[]> {
    const raw = await this.listAll<{ name?: string; comment?: string; catalog_type?: string }>('/api/2.1/unity-catalog/catalogs', 'catalogs', {
      max_results: '0',
    });
    return raw.filter((c) => c.name).map((c) => ({ name: c.name!, comment: c.comment || undefined, type: c.catalog_type }));
  }

  async listSchemas(catalog: string): Promise<SchemaInfo[]> {
    const raw = await this.listAll<{ name?: string; comment?: string }>('/api/2.1/unity-catalog/schemas', 'schemas', {
      catalog_name: catalog,
      max_results: '0',
    });
    return raw.filter((s) => s.name).map((s) => ({ name: s.name!, catalog, comment: s.comment || undefined }));
  }

  /** Tables and views of a schema, without their columns. */
  async listTables(catalog: string, schema: string): Promise<TableInfo[]> {
    const raw = await this.listAll<RawTable>('/api/2.1/unity-catalog/tables', 'tables', {
      catalog_name: catalog,
      schema_name: schema,
      max_results: '0',
      omit_columns: 'true',
      omit_properties: 'true',
      omit_username: 'true',
    });
    return raw.filter((t) => t.name).map((t) => toTable(t, catalog, schema));
  }

  /** One table or view, with its columns. */
  async getTable(catalog: string, schema: string, table: string): Promise<TableInfo> {
    const fullName = [catalog, schema, table].map((p) => encodeURIComponent(p)).join('.');
    return toTable(await this.request<RawTable>('GET', `/api/2.1/unity-catalog/tables/${fullName}`), catalog, schema);
  }

  /** Tables of a catalog whose names match SQL LIKE patterns (% and _), as full names. */
  async searchTables(catalog: string, tablePattern: string, schemaPattern?: string): Promise<Array<{ fullName: string; type: string }>> {
    const raw = await this.listAll<{ full_name?: string; table_type?: string }>('/api/2.1/unity-catalog/table-summaries', 'tables', {
      catalog_name: catalog,
      table_name_pattern: tablePattern,
      ...(schemaPattern ? { schema_name_pattern: schemaPattern } : {}),
      max_results: '0',
    });
    return raw.filter((t) => t.full_name).map((t) => ({ fullName: t.full_name!, type: t.table_type ?? 'TABLE' }));
  }

  /**
   * Reads every page (up to MAX_LIST_ITEMS items). Unity Catalog may return an empty page that
   * still has a next_page_token, so only a missing token ends the list.
   */
  private async listAll<T>(path: string, key: string, query: Record<string, string> = {}): Promise<T[]> {
    const items: T[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 100 && items.length < MAX_LIST_ITEMS; page++) {
      const res = await this.request<Record<string, unknown>>('GET', path, undefined, pageToken ? { ...query, page_token: pageToken } : query);
      items.push(...((res[key] as T[] | undefined) ?? []));
      pageToken = res.next_page_token as string | undefined;
      if (!pageToken) {
        break;
      }
    }
    return items.slice(0, MAX_LIST_ITEMS);
  }
}
