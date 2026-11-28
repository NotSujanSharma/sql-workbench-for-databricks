import type { CatalogInfo, SchemaInfo, TableInfo } from './catalog';
import type { DatabricksApi } from './databricksApi';
import { CatalogView } from './sqlAssist';

interface Entry {
  loadedAt: number;
  catalogs?: Promise<CatalogInfo[]>;
  schemas: Map<string, Promise<SchemaInfo[]>>;
  tables: Map<string, Promise<TableInfo[]>>;
  details: Map<string, Promise<TableInfo>>;
}

const key = (...parts: string[]) => parts.map((p) => p.toLowerCase()).join('\u0000');

/**
 * Unity Catalog names for autocomplete and hover, per connection. Loaded from the REST API on
 * first use (no warehouse needed), kept for a few minutes, and dropped when they may have
 * changed (refresh, DDL, sign-out).
 */
export class SchemaCache {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly api: (connectionId: string) => Promise<DatabricksApi>,
    private readonly ttlMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  private entry(connectionId: string): Entry {
    let entry = this.entries.get(connectionId);
    if (!entry || this.now() - entry.loadedAt > this.ttlMs) {
      entry = { loadedAt: this.now(), schemas: new Map(), tables: new Map(), details: new Map() };
      this.entries.set(connectionId, entry);
    }
    return entry;
  }

  /** A failed load is forgotten, so the next request tries again. */
  private cached<T>(map: Map<string, Promise<T>>, k: string, load: () => Promise<T>): Promise<T> {
    const existing = map.get(k);
    if (existing) {
      return existing;
    }
    const promise = load();
    map.set(k, promise);
    promise.catch(() => {
      if (map.get(k) === promise) {
        map.delete(k);
      }
    });
    return promise;
  }

  /** A catalog view for a file whose current catalog and schema `current()` returns. */
  view(connectionId: string, current: () => { catalog?: string; schema?: string }): CatalogView {
    return {
      current,
      catalogs: () => {
        const e = this.entry(connectionId);
        if (!e.catalogs) {
          const promise = this.api(connectionId).then((api) => api.listCatalogs());
          e.catalogs = promise;
          promise.catch(() => {
            if (e.catalogs === promise) e.catalogs = undefined;
          });
        }
        return e.catalogs;
      },
      schemas: (catalog) => this.cached(this.entry(connectionId).schemas, key(catalog), async () => (await this.api(connectionId)).listSchemas(catalog)),
      tables: (catalog, schema) =>
        this.cached(this.entry(connectionId).tables, key(catalog, schema), async () => (await this.api(connectionId)).listTables(catalog, schema)),
      table: (catalog, schema, name) =>
        this.cached(this.entry(connectionId).details, key(catalog, schema, name), async () => (await this.api(connectionId)).getTable(catalog, schema, name)),
    };
  }

  /** Forget a connection's names (all connections without an argument). */
  invalidate(connectionId?: string): void {
    if (connectionId) {
      this.entries.delete(connectionId);
    } else {
      this.entries.clear();
    }
  }
}
