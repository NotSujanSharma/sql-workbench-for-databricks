import * as vscode from 'vscode';
import { AUTH_MODE_LABELS, ConnectionConfig, ConnectionStore } from './connections';
import { DatabricksApi, WarehouseInfo, warehouseDescription } from './databricksApi';

// Quick-pick helpers: a saved connection, a SQL warehouse, a catalog and schema.

function progress<T>(title: string, task: () => Promise<T>): Thenable<T> {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, task);
}


/** Lists the SQL warehouses this identity can see; running ones and the current one first. */
export async function pickWarehouse(title: string, api: DatabricksApi, currentId?: string): Promise<WarehouseInfo | undefined> {
  const warehouses = await progress('Listing SQL warehouses…', () => api.listWarehouses());
  if (warehouses.length === 0) {
    void vscode.window.showWarningMessage('This identity cannot see any SQL warehouses. Ask a workspace admin for CAN USE on one.');
    return undefined;
  }
  const rank = (w: WarehouseInfo) => (w.id === currentId ? 0 : w.state === 'RUNNING' ? 1 : 2);
  warehouses.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  const picked = await vscode.window.showQuickPick(
    warehouses.map((w) => ({
      label: w.name,
      description: [warehouseDescription(w), w.id === currentId ? '(current)' : ''].filter(Boolean).join(' · '),
      detail: `ID ${w.id}`,
      warehouse: w,
    })),
    { title, placeHolder: 'SQL warehouse to run queries on', ignoreFocusOut: true, matchOnDetail: true },
  );
  return picked?.warehouse;
}

const DEFAULT_ITEM = '$(circle-slash) Use the default';

/**
 * Picks a catalog, then a schema in it. Either step can keep the default (undefined).
 * Undefined overall when the user cancels.
 */
export async function pickCatalogSchema(
  title: string,
  api: DatabricksApi,
  current: { catalog?: string; schema?: string },
): Promise<{ catalog?: string; schema?: string } | undefined> {
  const catalogs = await progress('Listing catalogs…', () => api.listCatalogs());
  const catalogPick = await vscode.window.showQuickPick(
    [
      { label: DEFAULT_ITEM, description: "the workspace's default catalog", name: undefined as string | undefined },
      ...catalogs.map((c) => ({ label: c.name, description: [c.name === current.catalog ? '(current)' : '', c.comment ?? ''].filter(Boolean).join(' · '), name: c.name as string | undefined })),
    ],
    { title, placeHolder: 'Catalog', ignoreFocusOut: true },
  );
  if (!catalogPick) {
    return undefined;
  }
  const catalog = catalogPick.name;
  if (!catalog) {
    return {};
  }
  const schemas = await progress(`Listing schemas in ${catalog}…`, () => api.listSchemas(catalog));
  const schemaPick = await vscode.window.showQuickPick(
    [
      { label: DEFAULT_ITEM, description: "the catalog's default schema", name: undefined as string | undefined },
      ...schemas
        .filter((s) => s.name.toLowerCase() !== 'information_schema')
        .map((s) => ({ label: s.name, description: [s.name === current.schema && catalog === current.catalog ? '(current)' : '', s.comment ?? ''].filter(Boolean).join(' · '), name: s.name as string | undefined })),
    ],
    { title, placeHolder: `Schema in ${catalog}`, ignoreFocusOut: true },
  );
  if (!schemaPick) {
    return undefined;
  }
  return { catalog, schema: schemaPick.name };
}

export async function pickConnection(
  store: ConnectionStore,
  placeHolder: string,
  preferredId?: string,
  note?: (connection: ConnectionConfig) => string | undefined,
): Promise<ConnectionConfig | undefined> {
  const connections = store.list();
  if (connections.length === 0) {
    // Not awaited: the command should finish now, not when the notification is dismissed.
    void vscode.window.showInformationMessage('No Databricks SQL connections yet.', 'Add Connection').then((choice) => {
      if (choice) {
        void vscode.commands.executeCommand('dbsqlWorkbench.addConnection');
      }
    });
    return undefined;
  }
  connections.sort((a, b) => Number(b.id === preferredId) - Number(a.id === preferredId) || a.name.localeCompare(b.name));
  const picked = await vscode.window.showQuickPick(
    connections.map((c) => ({
      label: c.name,
      description: [AUTH_MODE_LABELS[c.authMode], note?.(c), c.id === preferredId ? '(current)' : ''].filter(Boolean).join(' · '),
      detail: [c.host || (c.profile ? `profile ${c.profile}` : ''), c.warehouseName ?? c.warehouseId].filter(Boolean).join(' · '),
      connection: c,
    })),
    { placeHolder },
  );
  return picked?.connection;
}
