import * as vscode from 'vscode';
import { isConnectionAllowed } from '../ai/guard';
import { ColumnInfo, isViewType, tableTypeLabel } from '../catalog';
import { AUTH_MODE_LABELS, AUTH_MODE_SHORT, ConnectionConfig, ConnectionStore } from '../connections';
import { MAX_LIST_ITEMS, warehouseDescription, WarehouseInfo } from '../databricksApi';
import { explainError } from '../errors';
import { WorkspaceService } from '../service';

export type TreeNode =
  | { kind: 'connection'; connectionId: string }
  | { kind: 'signIn'; connectionId: string }
  | { kind: 'warehouse'; connectionId: string }
  | { kind: 'catalog'; connectionId: string; catalog: string }
  | { kind: 'schema'; connectionId: string; catalog: string; schema: string }
  | { kind: 'table'; connectionId: string; catalog: string; schema: string; table: string; tableType: string; comment?: string }
  | { kind: 'column'; connectionId: string; catalog: string; schema: string; table: string; column: ColumnInfo }
  | { kind: 'message'; parentId: string; text: string; detail?: string; error?: boolean };

export interface TreeDeps {
  store: ConnectionStore;
  service: WorkspaceService;
  allowedConnections: () => string[];
}

function nodeId(node: TreeNode): string {
  switch (node.kind) {
    case 'connection':
    case 'signIn':
    case 'warehouse':
      return JSON.stringify([node.kind, node.connectionId]);
    case 'catalog':
      return JSON.stringify([node.kind, node.connectionId, node.catalog]);
    case 'schema':
      return JSON.stringify([node.kind, node.connectionId, node.catalog, node.schema]);
    case 'table':
      return JSON.stringify([node.kind, node.connectionId, node.catalog, node.schema, node.table]);
    case 'column':
      return JSON.stringify([node.kind, node.connectionId, node.catalog, node.schema, node.table, node.column.name]);
    case 'message':
      return JSON.stringify([node.kind, node.parentId, node.text]);
  }
}

/** The node a nodeId() was made from, as far as the id tells (enough to find it again). */
function nodeFromId(id: string): TreeNode | undefined {
  const [kind, connectionId, catalog, schema, table] = JSON.parse(id) as string[];
  switch (kind) {
    case 'connection':
      return { kind, connectionId };
    case 'catalog':
      return { kind, connectionId, catalog };
    case 'schema':
      return { kind, connectionId, catalog, schema };
    case 'table':
      return { kind, connectionId, catalog, schema, table, tableType: '' };
    default:
      return undefined;
  }
}

const TABLE_ICONS: Record<string, string> = {
  VIEW: 'eye',
  MATERIALIZED_VIEW: 'eye',
  METRIC_VIEW: 'graph',
  STREAMING_TABLE: 'pulse',
  FOREIGN: 'link-external',
};

const WAREHOUSE_COLORS: Record<string, string> = {
  RUNNING: 'charts.green',
  STARTING: 'charts.yellow',
  STOPPING: 'charts.yellow',
};

/** The Connections view: saved connections and, once signed in, their warehouse and Unity Catalog. */
export class ConnectionsTree implements vscode.TreeDataProvider<TreeNode> {
  private readonly changed = new vscode.EventEmitter<TreeNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private view?: vscode.TreeView<TreeNode>;
  /** Connection ids the view has shown, and those of them that are expanded. */
  private readonly known = new Set<string>();
  private readonly expanded = new Set<string>();
  /** Connections that have already been opened in the view since they signed in. */
  private readonly opened = new Set<string>();
  /** Warehouse details from the last listing, per connection, for the warehouse row. */
  private readonly warehouses = new Map<string, WarehouseInfo>();
  /**
   * The node objects last handed to VS Code, by id. A refresh of one item must pass the very
   * object VS Code got from getChildren; an equal copy is ignored.
   */
  private readonly nodes = new Map<string, TreeNode>();

  constructor(private readonly deps: TreeDeps) {}

  /** Lets the tree open connections in the view when they sign in. */
  attach(view: vscode.TreeView<TreeNode>): vscode.Disposable {
    this.view = view;
    return vscode.Disposable.from(
      view.onDidExpandElement((e) => e.element.kind === 'connection' && this.expanded.add(nodeId(e.element))),
      view.onDidCollapseElement((e) => this.expanded.delete(nodeId(e.element))),
      view.onDidChangeVisibility((e) => {
        if (e.visible) {
          void this.openSignedIn();
        }
      }),
    );
  }

  refresh(node?: TreeNode): void {
    this.changed.fire(node);
    if (!node) {
      void this.openSignedIn();
    }
  }

  /** The warehouse as last seen by the tree, if it has looked it up. */
  warehouseOf(connectionId: string): WarehouseInfo | undefined {
    return this.warehouses.get(connectionId);
  }

  /** Updates the warehouse row without reloading the catalogs. */
  setWarehouse(connectionId: string, warehouse: WarehouseInfo | undefined): void {
    if (warehouse) {
      this.warehouses.set(connectionId, warehouse);
    } else {
      this.warehouses.delete(connectionId);
    }
    this.refreshNode({ kind: 'warehouse', connectionId });
    this.refreshNode({ kind: 'connection', connectionId });
  }

  /** Refreshes one item, if VS Code is showing it. */
  private refreshNode(node: TreeNode): void {
    const shown = this.nodes.get(nodeId(node));
    if (shown) {
      this.changed.fire(shown);
    }
  }

  private remember(children: TreeNode[]): TreeNode[] {
    for (const child of children) {
      this.nodes.set(nodeId(child), child);
    }
    return children;
  }

  /**
   * Expands each connection that signed in since the last call. Item ids never change (VS Code
   * forgets what was expanded under an item whose id changes), so this uses reveal.
   */
  private async openSignedIn(): Promise<void> {
    const signedIn = this.deps.store.list().filter((c) => this.deps.service.isSignedIn(c.id));
    const ids = new Map(signedIn.map((c) => [nodeId({ kind: 'connection', connectionId: c.id }), c.id]));
    for (const id of this.opened) {
      if (!ids.has(id)) {
        // Signed out: open it again the next time it signs in.
        this.opened.delete(id);
      }
    }
    const view = this.view;
    if (!view?.visible) {
      // reveal would show the view; this runs again when the user opens it.
      return;
    }
    for (const [id, connectionId] of ids) {
      if (this.opened.has(id)) {
        continue;
      }
      this.opened.add(id);
      if (!this.expanded.has(id)) {
        await view.reveal({ kind: 'connection', connectionId }, { expand: true, select: false, focus: false }).then(undefined, () => undefined);
      }
    }
  }

  dispose(): void {
    this.changed.dispose();
  }

  getTreeItem(node: TreeNode): vscode.TreeItem {
    const item = this.buildItem(node);
    // A stable id, so VS Code keeps what is expanded under this item when the tree refreshes.
    item.id = nodeId(node);
    if (node.kind === 'connection' && !this.known.has(item.id)) {
      // The first time VS Code sees an id it uses the item's own state; after that, its own.
      this.known.add(item.id);
      if (item.collapsibleState === vscode.TreeItemCollapsibleState.Expanded) {
        this.expanded.add(item.id);
      }
    }
    return item;
  }

  private buildItem(node: TreeNode): vscode.TreeItem {
    const C = vscode.TreeItemCollapsibleState;
    switch (node.kind) {
      case 'connection': {
        const connection = this.deps.store.get(node.connectionId);
        const signedIn = this.deps.service.isSignedIn(node.connectionId);
        const item = new vscode.TreeItem(connection?.name ?? '(deleted)', signedIn ? C.Expanded : C.Collapsed);
        item.contextValue = signedIn ? 'connection.active' : 'connection';
        item.iconPath = new vscode.ThemeIcon('cloud', signedIn ? new vscode.ThemeColor('charts.green') : undefined);
        const warehouse = this.warehouses.get(node.connectionId);
        item.description = connection
          ? signedIn
            ? [connection.warehouseName ?? warehouse?.name, warehouse?.state?.toLowerCase()].filter(Boolean).join(' · ') || 'signed in'
            : AUTH_MODE_SHORT[connection.authMode]
          : undefined;
        if (connection) {
          item.tooltip = this.connectionTooltip(connection);
        }
        return item;
      }
      case 'signIn': {
        const item = new vscode.TreeItem('Sign in to browse catalogs', C.None);
        item.iconPath = new vscode.ThemeIcon('sign-in');
        item.contextValue = 'signInHint';
        item.command = { command: 'dbsqlWorkbench.connect', title: 'Sign In', arguments: [{ kind: 'connection', connectionId: node.connectionId }] };
        return item;
      }
      case 'warehouse': {
        const connection = this.deps.store.get(node.connectionId);
        const warehouse = this.warehouses.get(node.connectionId);
        if (!connection?.warehouseId) {
          const item = new vscode.TreeItem('Choose a SQL warehouse', C.None);
          item.iconPath = new vscode.ThemeIcon('server-process', new vscode.ThemeColor('list.warningForeground'));
          item.contextValue = 'warehouse.none';
          item.command = { command: 'dbsqlWorkbench.chooseWarehouse', title: 'Choose Warehouse', arguments: [{ kind: 'connection', connectionId: node.connectionId }] };
          return item;
        }
        const item = new vscode.TreeItem(warehouse?.name ?? connection.warehouseName ?? connection.warehouseId, C.None);
        const state = warehouse?.state ?? '';
        item.iconPath = new vscode.ThemeIcon('server-process', WAREHOUSE_COLORS[state] ? new vscode.ThemeColor(WAREHOUSE_COLORS[state]) : undefined);
        item.description = warehouse ? warehouseDescription(warehouse) : 'SQL warehouse';
        item.tooltip = `SQL warehouse ${warehouse?.name ?? connection.warehouseId} (ID ${connection.warehouseId}). Queries from this connection run here. Click to choose another.`;
        item.contextValue = state === 'STOPPED' ? 'warehouse.stopped' : 'warehouse';
        item.command = { command: 'dbsqlWorkbench.chooseWarehouse', title: 'Choose Warehouse', arguments: [{ kind: 'connection', connectionId: node.connectionId }] };
        return item;
      }
      case 'catalog': {
        const item = new vscode.TreeItem(node.catalog, C.Collapsed);
        item.contextValue = 'catalog';
        item.iconPath = new vscode.ThemeIcon('library');
        return item;
      }
      case 'schema': {
        const item = new vscode.TreeItem(node.schema, C.Collapsed);
        item.contextValue = 'schema';
        item.iconPath = new vscode.ThemeIcon('symbol-namespace');
        return item;
      }
      case 'table': {
        const item = new vscode.TreeItem(node.table, C.Collapsed);
        item.contextValue = isViewType(node.tableType) ? 'view' : 'table';
        item.iconPath = new vscode.ThemeIcon(TABLE_ICONS[node.tableType.toUpperCase()] ?? 'table');
        item.description = tableTypeLabel(node.tableType) || undefined;
        item.tooltip = `${node.catalog}.${node.schema}.${node.table} (${node.tableType.toLowerCase().replace(/_/g, ' ')})${node.comment ? `\n${node.comment}` : ''}`;
        return item;
      }
      case 'column': {
        const c = node.column;
        const item = new vscode.TreeItem(c.name, C.None);
        item.contextValue = 'column';
        item.iconPath = new vscode.ThemeIcon(c.partitionIndex !== undefined ? 'list-ordered' : 'symbol-field');
        item.description = [c.type.toLowerCase(), c.partitionIndex !== undefined ? 'partition' : '', c.nullable ? '' : 'not null'].filter(Boolean).join(' · ');
        item.tooltip = [`${c.name} ${c.type}`, c.nullable ? 'Nullable' : 'Not null', c.comment ? `Comment: ${c.comment}` : ''].filter(Boolean).join('\n');
        return item;
      }
      case 'message': {
        const item = new vscode.TreeItem(node.text, C.None);
        item.contextValue = 'message';
        item.iconPath = new vscode.ThemeIcon(node.error ? 'error' : 'info', node.error ? new vscode.ThemeColor('errorForeground') : undefined);
        item.tooltip = node.detail;
        return item;
      }
    }
  }

  private connectionTooltip(connection: ConnectionConfig): vscode.MarkdownString {
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${connection.name}**\n\n`);
    md.appendMarkdown(`Sign-in: ${AUTH_MODE_LABELS[connection.authMode]}\n\n`);
    if (connection.host) {
      md.appendMarkdown(`Workspace: \`${connection.host}\`\n\n`);
    }
    md.appendMarkdown(`Warehouse: ${connection.warehouseName ?? connection.warehouseId ?? 'not chosen'}\n\n`);
    if (connection.catalog || connection.schema) {
      md.appendMarkdown(`Default: \`${[connection.catalog, connection.schema].filter(Boolean).join('.')}\`\n\n`);
    }
    const info = this.deps.service.info(connection.id);
    if (info?.username) {
      md.appendMarkdown(`Signed in as: \`${info.username}\`\n\n`);
    }
    md.appendMarkdown(`AI access: ${isConnectionAllowed(connection.name, this.deps.allowedConnections()) ? 'allowed' : 'not allowed'}`);
    return md;
  }

  /** Needed by TreeView.reveal. */
  getParent(node: TreeNode): TreeNode | undefined {
    switch (node.kind) {
      case 'connection':
        return undefined;
      case 'signIn':
      case 'warehouse':
      case 'catalog':
        return { kind: 'connection', connectionId: node.connectionId };
      case 'schema':
        return { kind: 'catalog', connectionId: node.connectionId, catalog: node.catalog };
      case 'table':
        return { kind: 'schema', connectionId: node.connectionId, catalog: node.catalog, schema: node.schema };
      case 'column':
        return { kind: 'table', connectionId: node.connectionId, catalog: node.catalog, schema: node.schema, table: node.table, tableType: '' };
      case 'message':
        return nodeFromId(node.parentId);
    }
  }

  async getChildren(node?: TreeNode): Promise<TreeNode[]> {
    return this.remember(await this.loadChildren(node));
  }

  private async loadChildren(node?: TreeNode): Promise<TreeNode[]> {
    if (!node) {
      return this.deps.store
        .list()
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((c) => ({ kind: 'connection', connectionId: c.id }));
    }
    if (node.kind === 'column' || node.kind === 'message' || node.kind === 'signIn' || node.kind === 'warehouse') {
      return [];
    }
    if (!this.deps.service.isSignedIn(node.connectionId)) {
      return node.kind === 'connection' ? [{ kind: 'signIn', connectionId: node.connectionId }] : [];
    }
    const connection = this.deps.store.get(node.connectionId);
    if (!connection) {
      return [];
    }
    try {
      const api = await this.deps.service.api(connection);
      switch (node.kind) {
        case 'connection': {
          const [catalogs, warehouse] = await Promise.all([
            api.listCatalogs(),
            connection.warehouseId ? api.getWarehouse(connection.warehouseId).catch(() => undefined) : Promise.resolve(undefined),
          ]);
          if (warehouse) {
            const changed = this.warehouses.get(connection.id)?.state !== warehouse.state;
            this.warehouses.set(connection.id, warehouse);
            if (changed) {
              // The connection row shows the state too.
              setTimeout(() => this.refreshNode({ kind: 'connection', connectionId: connection.id }), 0);
            }
          }
          const children: TreeNode[] = [{ kind: 'warehouse', connectionId: node.connectionId }];
          children.push(...catalogs.map((c) => ({ kind: 'catalog' as const, connectionId: node.connectionId, catalog: c.name })));
          if (catalogs.length === 0) {
            children.push({ kind: 'message', parentId: nodeId(node), text: 'No catalogs you can see' });
          }
          return children;
        }
        case 'catalog': {
          const schemas = await api.listSchemas(node.catalog);
          schemas.sort((a, b) => Number(a.name === 'information_schema') - Number(b.name === 'information_schema') || a.name.localeCompare(b.name));
          return schemas.length
            ? schemas.map((s) => ({ kind: 'schema', connectionId: node.connectionId, catalog: node.catalog, schema: s.name }))
            : [{ kind: 'message', parentId: nodeId(node), text: 'No schemas you can see' }];
        }
        case 'schema': {
          const tables = await api.listTables(node.catalog, node.schema);
          tables.sort((a, b) => a.name.localeCompare(b.name));
          const children: TreeNode[] = tables.map((t) => ({
            kind: 'table',
            connectionId: node.connectionId,
            catalog: node.catalog,
            schema: node.schema,
            table: t.name,
            tableType: t.type,
            comment: t.comment,
          }));
          if (tables.length === 0) {
            children.push({ kind: 'message', parentId: nodeId(node), text: 'No tables or views' });
          } else if (tables.length >= MAX_LIST_ITEMS) {
            children.push({ kind: 'message', parentId: nodeId(node), text: `Showing the first ${MAX_LIST_ITEMS}` });
          }
          return children;
        }
        case 'table': {
          const table = await api.getTable(node.catalog, node.schema, node.table);
          return (table.columns ?? []).map((column) => ({ ...node, kind: 'column', column }));
        }
      }
    } catch (err) {
      const friendly = explainError(err, connection.authMode);
      return [{ kind: 'message', parentId: nodeId(node), text: friendly.message, detail: [friendly.hint, friendly.detail].filter(Boolean).join('\n\n'), error: true }];
    }
  }
}
