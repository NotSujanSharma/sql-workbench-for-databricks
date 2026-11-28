import * as os from 'node:os';
import * as vscode from 'vscode';
import { isConnectionAllowed } from './ai/guard';
import { AiRegistration } from './ai/register';
import { ActiveTarget, AiContext } from './ai/tools';
import { Binding, contextLabel, FileBindings } from './bindings';
import { qualifiedName, quoteIdent } from './catalog';
import { setUpCorporateCertificate } from './certificateSetup';
import { AUTH_MODE_LABELS, ConnectionConfig, ConnectionStore } from './connections';
import { runCertificateChecks, runDiagnostics } from './diagnostics';
import { explainError, formatFriendly } from './errors';
import { HistoryEntry, HistoryStatus, QueryHistory } from './history';
import { Log } from './log';
import { pickCatalogSchema, pickConnection, pickWarehouse } from './pickers';
import { formatStatementResult, StatementResult, toCsv, toStatementView } from './results';
import { SchemaCache } from './schemaCache';
import { WorkspaceService } from './service';
import { readSettings, setAllowedConnections } from './settings';
import { CatalogView } from './sqlAssist';
import { errorOffset, parseUse, splitStatements, statementAt } from './sqlText';
import { executeSql, SqlError, StatementCancelledError } from './statements';
import { StatusBar } from './statusBar';
import { trustSetup } from './tls';
import { FormDeps, openConnectionForm } from './views/connectionForm';
import { ConnectionsTree, TreeNode } from './views/connectionsTree';
import { ResultsState, ResultsView } from './views/resultsView';
import { SqlCodeLens, TargetLabel } from './views/sqlEditor';

const RULE = '─'.repeat(72);
const NEW_FILE_TEXT =
  '-- Ctrl+Enter (Cmd+Enter on macOS) runs the statement under the cursor; Ctrl+Shift+Enter runs the whole file.\n\nSELECT current_user(), current_catalog(), current_schema();\n';
/** First keywords after which cached Unity Catalog names may be out of date. */
const DDL = new Set(['CREATE', 'DROP', 'ALTER', 'COMMENT', 'UNDROP', 'RESTORE', 'MSCK', 'REFRESH']);

function progress<T>(title: string, task: (p: vscode.Progress<{ message?: string }>) => Promise<T>): Thenable<T> {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, task);
}

function isSql(document: vscode.TextDocument | undefined): document is vscode.TextDocument {
  return document?.languageId === 'sql';
}

function firstLine(sql: string): string {
  return sql.replace(/^\s*(--[^\n]*\n\s*)+/, '').replace(/\s+/g, ' ').trim();
}

/** The catalog and schema a binding runs in: its own, else the connection's defaults. */
export function contextOf(binding: Binding, connection: ConnectionConfig): { catalog?: string; schema?: string } {
  if (binding.catalog) {
    return { catalog: binding.catalog, schema: binding.schema };
  }
  return { catalog: connection.catalog, schema: binding.schema ?? connection.schema };
}

/** "catalog.schema" for a binding, or "" when it uses the defaults. */
function whereOf(binding: Binding, connection: ConnectionConfig): string {
  const context = contextOf(binding, connection);
  return contextLabel(context.catalog, context.schema);
}

/** A running query, keyed by the document (or preview) it came from. */
interface Run {
  connectionId: string;
  label: string;
  abort: AbortController;
  /** What it is waiting for, for the status bar. */
  note?: string;
}

export interface ControllerDeps {
  context: vscode.ExtensionContext;
  store: ConnectionStore;
  service: WorkspaceService;
  log: Log;
  statusBar: StatusBar;
  bindings: FileBindings;
  history: QueryHistory;
  schemaCache: SchemaCache;
}

export interface ControllerViews {
  tree: ConnectionsTree;
  results: ResultsView;
  codeLens: SqlCodeLens;
  diagnostics: vscode.DiagnosticCollection;
}

/** Implements every Databricks SQL command, and keeps the status bar, sidebar and CodeLens in step. */
export class Controller implements vscode.Disposable {
  /** Every statement result of the last run, in order (also what the grid shows). */
  private lastResults: StatementResult[] = [];
  private readonly runs = new Map<string, Run>();
  /** The run the results grid shows, for its Cancel button. */
  private gridRun?: string;
  /** Where the last query ran: files without a connection of their own use it. */
  private lastTarget?: Binding;
  private readonly notAllowedNotified = new Set<string>();
  private ai?: AiRegistration;
  private views?: ControllerViews;
  private readonly flashDecoration = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('editor.rangeHighlightBackground'),
  });

  private readonly context: vscode.ExtensionContext;
  private readonly store: ConnectionStore;
  private readonly service: WorkspaceService;
  private readonly log: Log;
  private readonly bindings: FileBindings;
  private readonly history: QueryHistory;

  constructor(private readonly deps: ControllerDeps) {
    this.context = deps.context;
    this.store = deps.store;
    this.service = deps.service;
    this.log = deps.log;
    this.bindings = deps.bindings;
    this.history = deps.history;
  }

  setAiRegistration(ai: AiRegistration): void {
    this.ai = ai;
  }

  attachViews(views: ControllerViews): void {
    this.views = views;
  }

  register(): void {
    const commands: Record<string, (...args: unknown[]) => unknown> = {
      'dbsqlWorkbench.addConnection': () => this.addConnection(),
      'dbsqlWorkbench.editConnection': (target) => this.editConnection(target),
      'dbsqlWorkbench.deleteConnection': (target) => this.deleteConnection(target),
      'dbsqlWorkbench.connect': (target) => this.connect(this.resolveConnection(target)),
      'dbsqlWorkbench.disconnect': (target) => this.disconnect(target),
      'dbsqlWorkbench.chooseConnection': () => this.chooseConnection(),
      'dbsqlWorkbench.setCatalogSchema': () => this.setCatalogSchema(),
      'dbsqlWorkbench.chooseWarehouse': (target) => this.chooseWarehouse(target),
      'dbsqlWorkbench.startWarehouse': (target) => this.startWarehouse(target),
      'dbsqlWorkbench.newSqlFile': (target) => this.newSqlFile(target),
      'dbsqlWorkbench.runQuery': () => this.runFromEditor(false),
      'dbsqlWorkbench.runAll': () => this.runFromEditor(true),
      'dbsqlWorkbench.runStatement': (uri, start, end) => this.runStatement(uri, start, end),
      'dbsqlWorkbench.cancelQuery': () => this.cancelQuery(),
      'dbsqlWorkbench.showDiagnostics': (target) => this.showDiagnostics(target),
      'dbsqlWorkbench.setUpCertificate': () => this.setUpCertificate(),
      'dbsqlWorkbench.copyResultCsv': () => this.copyResultCsv(),
      'dbsqlWorkbench.manageAiAccess': () => this.manageAiAccess(),
      'dbsqlWorkbench.showMcpStatus': () => this.showMcpStatus(),
      'dbsqlWorkbench.statusMenu': () => this.statusMenu(),
      'dbsqlWorkbench.refreshConnections': () => this.refresh(),
      'dbsqlWorkbench.useCatalogSchema': (node) => this.useCatalogSchema(node as TreeNode),
      'dbsqlWorkbench.previewTable': (node) => this.previewTable(node as TreeNode),
      'dbsqlWorkbench.newQueryForTable': (node) => this.newQueryForTable(node as TreeNode),
      'dbsqlWorkbench.showTableDdl': (node) => this.showTableDdl(node as TreeNode),
      'dbsqlWorkbench.copyName': (node) => this.copyName(node as TreeNode),
      'dbsqlWorkbench.openHistoryEntry': (entry) => this.openHistoryEntry(entry),
      'dbsqlWorkbench.rerunHistoryEntry': (entry) => this.rerunHistoryEntry(entry),
      'dbsqlWorkbench.copyHistoryEntry': (entry) => this.copyHistoryEntry(entry),
      'dbsqlWorkbench.deleteHistoryEntry': (entry) => this.deleteHistoryEntry(entry),
      'dbsqlWorkbench.clearHistory': () => this.clearHistory(),
      'dbsqlWorkbench.searchHistory': () => this.searchHistory(),
    };
    for (const [id, handler] of Object.entries(commands)) {
      this.context.subscriptions.push(
        vscode.commands.registerCommand(id, async (...args: unknown[]) => {
          try {
            await handler(...args);
          } catch (err) {
            this.showError('Databricks SQL', err);
          }
        }),
      );
    }
    const lenses = () => this.views?.codeLens.refresh();
    this.context.subscriptions.push(
      this.flashDecoration,
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('dbsqlWorkbench.mcp.allowedConnections')) {
          this.views?.tree.refresh();
        }
        if (e.affectsConfiguration('dbsqlWorkbench.codeLens')) {
          lenses();
        }
      }),
      this.store.onDidChange(() => {
        this.views?.tree.refresh();
        lenses();
        this.updateStatus();
      }),
      this.bindings.onDidChange(() => {
        lenses();
        this.updateStatus();
      }),
      vscode.window.onDidChangeActiveTextEditor(() => this.updateStatus()),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (this.views?.diagnostics.has(e.document.uri)) {
          this.views.diagnostics.delete(e.document.uri);
        }
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        if (document.uri.scheme === 'untitled' && this.bindings.get(document.uri.toString())) {
          void this.bindings.set(document.uri.toString(), undefined);
        }
      }),
      vscode.workspace.onDidRenameFiles(async (e) => {
        for (const file of e.files) {
          await this.bindings.move(file.oldUri.toString(), file.newUri.toString());
        }
      }),
    );
    void this.bindings.pruneUntitled((uri) => vscode.workspace.textDocuments.some((d) => d.uri.toString() === uri));
    this.updateStatus();
  }

  // ---- shared helpers -------------------------------------------------------------

  private formDeps(): FormDeps {
    return {
      extensionUri: this.context.extensionUri,
      store: this.store,
      service: this.service,
      env: process.env,
      log: (line) => this.log.info(line),
      mcpEnabled: () => readSettings().mcpEnabled,
      isAiAllowed: (name) => isConnectionAllowed(name, readSettings().ai.allowedConnections),
      setAiAllowed: (name, allowed, previousName) => this.setAiAllowed(name, allowed, previousName),
      onSaved: (connection, options) => this.afterSave(connection, options),
    };
  }

  /** A command's target: a connection id, a sidebar item, or a connection object. */
  private resolveConnection(target: unknown): ConnectionConfig | undefined {
    if (typeof target === 'string') {
      return this.store.get(target);
    }
    if (target && typeof target === 'object') {
      if ('connectionId' in target) {
        return this.store.get(String((target as { connectionId: unknown }).connectionId));
      }
      if ('id' in target && 'authMode' in target) {
        return this.store.get((target as ConnectionConfig).id) ?? (target as ConnectionConfig);
      }
    }
    return undefined;
  }

  async setAiAllowed(name: string, allowed: boolean, previousName?: string): Promise<void> {
    const drop = new Set([name.toLowerCase(), (previousName ?? name).toLowerCase()]);
    const list = readSettings().ai.allowedConnections.filter((n) => !drop.has(n.trim().toLowerCase()));
    if (allowed) {
      list.push(name);
    }
    await setAllowedConnections(list);
  }

  private showError(prefix: string, err: unknown, connection?: ConnectionConfig): void {
    const friendly = explainError(err, connection?.authMode);
    if (friendly.kind === 'cancelled') {
      this.log.info(`${prefix}: sign-in was cancelled.`);
      return;
    }
    this.log.info(`${prefix}: ${friendly.message}`);
    if (friendly.hint) {
      this.log.line(`    What to try: ${friendly.hint}`);
    }
    this.log.line(`    Details: ${friendly.detail}`);
    const actions = connection ? ['Show Diagnostics', 'Edit Connection', 'Show Log'] : ['Show Log'];
    if (friendly.kind === 'tls') {
      actions.unshift('Set Up Corporate Certificate');
    }
    void vscode.window.showErrorMessage(`${prefix}: ${formatFriendly(friendly)}`, ...actions).then(async (choice) => {
      if (choice === 'Set Up Corporate Certificate') {
        await vscode.commands.executeCommand('dbsqlWorkbench.setUpCertificate');
      } else if (choice === 'Show Diagnostics' && connection) {
        await vscode.commands.executeCommand('dbsqlWorkbench.showDiagnostics', connection.id);
      } else if (choice === 'Edit Connection') {
        await vscode.commands.executeCommand('dbsqlWorkbench.editConnection', connection?.id);
      } else if (choice === 'Show Log') {
        this.log.show(false);
      }
    });
  }

  /**
   * Where a document runs: its own connection (and catalog and schema) if it has one, otherwise
   * where the last query ran. Non-SQL documents always use the last target.
   */
  private targetFor(document?: vscode.TextDocument): { binding: Binding; bound: boolean } | undefined {
    if (isSql(document)) {
      const binding = this.bindings.get(document.uri.toString());
      if (binding && this.store.get(binding.connectionId)) {
        return { binding, bound: true };
      }
    }
    const last = this.lastTarget && this.store.get(this.lastTarget.connectionId) ? this.lastTarget : undefined;
    if (last) {
      return { binding: last, bound: false };
    }
    // With a single connection there is nothing to choose.
    const all = this.store.list();
    return all.length === 1 ? { binding: { connectionId: all[0].id }, bound: false } : undefined;
  }

  /** The connection, catalog and schema the UI is on: the active file's, else the last used. */
  currentTarget(): ActiveTarget | undefined {
    const target = this.targetFor(vscode.window.activeTextEditor?.document);
    const connection = target && this.store.get(target.binding.connectionId);
    return target && connection ? { connection, ...contextOf(target.binding, connection) } : undefined;
  }

  /** The first-line CodeLens of a SQL file. */
  targetLabel(document: vscode.TextDocument): TargetLabel {
    const target = this.targetFor(document);
    const connection = target && this.store.get(target.binding.connectionId);
    if (!target || !connection) {
      return { title: '$(plug) Choose a Databricks SQL connection', tooltip: 'Pick the connection (and catalog and schema) this file runs against' };
    }
    const where = whereOf(target.binding, connection);
    return {
      title: `$(database) ${connection.name}${where ? ` / ${where}` : ''}${target.bound ? '' : ' (last used)'}`,
      tooltip: `${target.bound ? 'This file runs on' : 'This file has no connection of its own, so it uses'} ${connection.name}${
        where ? ` in ${where}` : ' (default catalog and schema)'
      }, on ${connection.warehouseName ?? 'its SQL warehouse'}. Click to change.`,
    };
  }

  /** Unity Catalog names for autocomplete and hover, only for connections that signed in (typing never signs in). */
  catalogFor(document: vscode.TextDocument): CatalogView | undefined {
    if (!readSettings().autocomplete) {
      return undefined;
    }
    const target = this.targetFor(document);
    const connection = target && this.store.get(target.binding.connectionId);
    if (!target || !connection || !this.service.isSignedIn(connection.id)) {
      return undefined;
    }
    return this.deps.schemaCache.view(connection.id, () => {
      // Read the binding again: USE statements change it while the file is open.
      const latest = this.targetFor(document)?.binding ?? target.binding;
      const current = this.store.get(latest.connectionId) ?? connection;
      return contextOf(latest, current);
    });
  }

  private updateStatus(): void {
    const editor = vscode.window.activeTextEditor;
    const sqlEditor = isSql(editor?.document);
    const target = this.targetFor(sqlEditor ? editor!.document : undefined);
    const connection = target ? this.store.get(target.binding.connectionId) : undefined;
    const run = editor ? this.runs.get(editor.document.uri.toString()) : undefined;
    const where = target && connection ? contextOf(target.binding, connection) : {};
    this.deps.statusBar.update({ connection, ...where, bound: !!target?.bound, sqlEditor, running: !!run, runningNote: run?.note });
    void vscode.commands.executeCommand('setContext', 'dbsqlWorkbench.signedIn', this.store.list().some((c) => this.service.isSignedIn(c.id)));
    void vscode.commands.executeCommand('setContext', 'dbsqlWorkbench.queryRunning', !!run);
  }

  /** After signing in or out: status bar, sidebar and CodeLens. */
  private signInChanged(): void {
    this.updateStatus();
    this.views?.tree.refresh();
    this.views?.codeLens.refresh();
  }

  private refresh(): void {
    this.deps.schemaCache.invalidate();
    this.views?.tree.refresh();
  }

  // ---- signing in ------------------------------------------------------------------

  /** Signs a connection in (once per VS Code session). False when it failed or was cancelled. */
  private async ensureSignedIn(connection: ConnectionConfig): Promise<boolean> {
    if (this.service.isSignedIn(connection.id)) {
      return true;
    }
    try {
      const signIn = await progress(`Signing in to "${connection.name}"…`, () => this.service.signIn(connection, true));
      const who = signIn.identity?.userName ?? signIn.username;
      this.log.info(`Signed in to "${connection.name}" as ${who}.`);
      if (signIn.warning) {
        this.log.info(`!!! ${signIn.warning}`);
        void vscode.window.showWarningMessage(signIn.warning, 'Show Diagnostics').then((c) => {
          if (c) {
            void vscode.commands.executeCommand('dbsqlWorkbench.showDiagnostics', connection.id);
          }
        });
      } else {
        vscode.window.setStatusBarMessage(`$(check) Signed in to ${connection.name} as ${who}`, 5000);
      }
      this.signInChanged();
      return true;
    } catch (err) {
      this.showError(`Could not sign in to "${connection.name}"`, err, connection);
      return false;
    }
  }

  /** The connection's SQL warehouse, asking for one (and saving it) when it has none. */
  private async ensureWarehouse(connection: ConnectionConfig): Promise<ConnectionConfig | undefined> {
    if (connection.warehouseId) {
      return connection;
    }
    const picked = await pickWarehouse(`SQL warehouse for "${connection.name}"`, await this.service.api(connection));
    if (!picked) {
      return undefined;
    }
    const updated = { ...connection, warehouseId: picked.id, warehouseName: picked.name };
    await this.store.update(updated);
    this.views?.tree.setWarehouse(connection.id, picked);
    return this.store.get(connection.id) ?? updated;
  }

  async connect(given?: ConnectionConfig): Promise<boolean> {
    const connection =
      given ??
      (await pickConnection(this.store, 'Sign in to which connection?', this.currentTarget()?.connection.id, (c) =>
        this.service.isSignedIn(c.id) ? 'signed in' : undefined,
      ));
    if (!connection || !(await this.ensureSignedIn(connection))) {
      return false;
    }
    // Signing in with a SQL file open, which has no connection yet, gives it this one.
    const document = vscode.window.activeTextEditor?.document;
    if (isSql(document) && !this.bindings.get(document.uri.toString())) {
      await this.bindings.set(document.uri.toString(), { connectionId: connection.id });
    }
    this.lastTarget ??= { connectionId: connection.id };
    return true;
  }

  private async disconnect(target?: unknown): Promise<void> {
    let connection = this.resolveConnection(target);
    if (!connection) {
      const signedIn = this.store.list().filter((c) => this.service.isSignedIn(c.id));
      if (signedIn.length === 0) {
        void vscode.window.showInformationMessage('No connection is signed in.');
        return;
      }
      connection =
        signedIn.length === 1
          ? signedIn[0]
          : (await vscode.window.showQuickPick(signedIn.map((c) => ({ label: c.name, connection: c })), { placeHolder: 'Sign out of which connection?' }))?.connection;
      if (!connection) {
        return;
      }
    }
    await this.signOut(connection);
  }

  private async signOut(connection: ConnectionConfig): Promise<void> {
    for (const run of this.runs.values()) {
      if (run.connectionId === connection.id) {
        run.abort.abort();
      }
    }
    const wasSignedIn = this.service.isSignedIn(connection.id);
    await this.service.forget(connection.id);
    this.deps.schemaCache.invalidate(connection.id);
    this.signInChanged();
    if (wasSignedIn) {
      this.log.info(`Signed out of "${connection.name}".`);
    }
  }

  // ---- connections ---------------------------------------------------------------

  private addConnection(): void {
    openConnectionForm(this.formDeps());
  }

  private async editConnection(target?: unknown): Promise<void> {
    const connection = this.resolveConnection(target) ?? (await pickConnection(this.store, 'Edit which connection?', this.currentTarget()?.connection.id));
    if (connection) {
      openConnectionForm(this.formDeps(), connection);
    }
  }

  private async afterSave(connection: ConnectionConfig, options: { connect: boolean; previous?: ConnectionConfig }): Promise<void> {
    this.deps.schemaCache.invalidate(connection.id);
    this.signInChanged();
    if (options.connect || (options.previous && this.service.isSignedIn(connection.id))) {
      await this.connect(connection);
      return;
    }
    const choice = await vscode.window.showInformationMessage(`Saved "${connection.name}".`, 'Sign In');
    if (choice) {
      await this.connect(connection);
    }
  }

  private async deleteConnection(target?: unknown): Promise<void> {
    const connection = this.resolveConnection(target) ?? (await pickConnection(this.store, 'Delete which connection?'));
    if (!connection) {
      return;
    }
    const choice = await vscode.window.showWarningMessage(
      `Delete the connection "${connection.name}"?`,
      { modal: true, detail: 'Its saved secret is deleted from your credential store too. This cannot be undone.' },
      'Delete',
    );
    if (choice !== 'Delete') {
      return;
    }
    await this.signOut(connection);
    await this.store.delete(connection.id);
    await this.bindings.removeConnection(connection.id);
    if (this.lastTarget?.connectionId === connection.id) {
      this.lastTarget = undefined;
    }
    if (readSettings().ai.allowedConnections.some((n) => n.toLowerCase() === connection.name.toLowerCase())) {
      await this.setAiAllowed(connection.name, false);
    }
    this.log.info(`Deleted connection "${connection.name}".`);
    void vscode.window.showInformationMessage(`Deleted "${connection.name}".`);
  }

  // ---- warehouses ------------------------------------------------------------------

  private async connectionFor(target: unknown, placeHolder: string): Promise<ConnectionConfig | undefined> {
    return this.resolveConnection(target) ?? this.currentTarget()?.connection ?? (await pickConnection(this.store, placeHolder));
  }

  private async chooseWarehouse(target?: unknown): Promise<void> {
    const connection = await this.connectionFor(target, 'Choose the SQL warehouse for which connection?');
    if (!connection || !(await this.ensureSignedIn(connection))) {
      return;
    }
    const picked = await pickWarehouse(`SQL warehouse for "${connection.name}"`, await this.service.api(connection), connection.warehouseId);
    if (!picked || picked.id === connection.warehouseId) {
      return;
    }
    await this.store.update({ ...connection, warehouseId: picked.id, warehouseName: picked.name });
    this.views?.tree.setWarehouse(connection.id, picked);
    this.log.info(`"${connection.name}" now runs queries on the SQL warehouse ${picked.name} (${picked.id}).`);
  }

  private async startWarehouse(target?: unknown): Promise<void> {
    const connection = await this.connectionFor(target, 'Start the SQL warehouse of which connection?');
    if (!connection || !(await this.ensureSignedIn(connection))) {
      return;
    }
    const withWarehouse = await this.ensureWarehouse(connection);
    if (!withWarehouse?.warehouseId) {
      return;
    }
    const api = await this.service.api(withWarehouse);
    await api.startWarehouse(withWarehouse.warehouseId);
    const warehouse = await api.getWarehouse(withWarehouse.warehouseId).catch(() => undefined);
    this.views?.tree.setWarehouse(connection.id, warehouse);
    this.log.info(`Starting the SQL warehouse ${warehouse?.name ?? withWarehouse.warehouseId}.`);
    vscode.window.setStatusBarMessage(`$(server-process) Starting ${warehouse?.name ?? 'the SQL warehouse'}… (queries wait for it)`, 6000);
    // Show "running" once it is up, without polling forever.
    const check = async (attempt: number) => {
      const state = await api.getWarehouse(withWarehouse.warehouseId!).catch(() => undefined);
      this.views?.tree.setWarehouse(connection.id, state);
      if (state?.state === 'STARTING' && attempt < 20) {
        setTimeout(() => void check(attempt + 1), 15_000);
      }
    };
    setTimeout(() => void check(1), 15_000);
  }

  /** Keeps the sidebar's warehouse state current after a query (which starts a stopped warehouse). */
  private refreshWarehouseState(connection: ConnectionConfig): void {
    const known = this.views?.tree.warehouseOf(connection.id);
    if (!connection.warehouseId || known?.state === 'RUNNING') {
      return;
    }
    void this.service
      .api(connection)
      .then((api) => api.getWarehouse(connection.warehouseId!))
      .then((w) => this.views?.tree.setWarehouse(connection.id, w))
      .catch(() => undefined);
  }

  // ---- which connection, catalog and schema a file uses ------------------------------

  /** Asks for a connection, then a catalog and schema, and gives them to the document. */
  private async chooseTarget(document: vscode.TextDocument | undefined): Promise<Binding | undefined> {
    const current = document ? this.bindings.get(document.uri.toString()) : undefined;
    const connection = await pickConnection(
      this.store,
      document ? 'Which connection should this file use?' : 'Which connection?',
      current?.connectionId ?? this.lastTarget?.connectionId,
      (c) => (this.service.isSignedIn(c.id) ? 'signed in' : undefined),
    );
    if (!connection || !(await this.ensureSignedIn(connection))) {
      return undefined;
    }
    const start = current?.connectionId === connection.id ? contextOf(current, connection) : { catalog: connection.catalog, schema: connection.schema };
    const picked = await pickCatalogSchema(`Catalog and schema on ${connection.name}`, await this.service.api(connection), start);
    if (!picked) {
      return undefined;
    }
    const binding: Binding = { connectionId: connection.id, ...picked };
    if (isSql(document)) {
      await this.bindings.set(document.uri.toString(), binding);
    }
    return binding;
  }

  private async chooseConnection(): Promise<void> {
    const document = vscode.window.activeTextEditor?.document;
    if (!isSql(document)) {
      void vscode.window.showInformationMessage('Open a SQL file first, then choose its connection.');
      return;
    }
    const binding = await this.chooseTarget(document);
    const connection = binding && this.store.get(binding.connectionId);
    if (binding && connection) {
      const where = whereOf(binding, connection);
      vscode.window.setStatusBarMessage(`$(check) This file now runs on ${connection.name}${where ? ` / ${where}` : ''}`, 4000);
    }
  }

  private async setCatalogSchema(): Promise<void> {
    const document = vscode.window.activeTextEditor?.document;
    const sqlFile = isSql(document) ? document : undefined;
    const target = this.targetFor(sqlFile);
    const connection = target && this.store.get(target.binding.connectionId);
    if (!target || !connection) {
      await this.chooseConnection();
      return;
    }
    if (!(await this.ensureSignedIn(connection))) {
      return;
    }
    const picked = await pickCatalogSchema(`Catalog and schema on ${connection.name}`, await this.service.api(connection), contextOf(target.binding, connection));
    if (!picked) {
      return;
    }
    const binding: Binding = { connectionId: connection.id, ...picked };
    if (sqlFile) {
      await this.bindings.set(sqlFile.uri.toString(), binding);
    } else {
      this.lastTarget = binding;
      this.updateStatus();
    }
    const where = contextLabel(picked.catalog, picked.schema) || 'the default catalog and schema';
    this.log.info(`${sqlFile ? 'This file now uses' : 'Now using'} ${where} on "${connection.name}".`);
  }

  private async useCatalogSchema(node: TreeNode): Promise<void> {
    if (node?.kind !== 'catalog' && node?.kind !== 'schema') {
      return;
    }
    const connection = this.store.get(node.connectionId);
    if (!connection) {
      return;
    }
    const binding: Binding = { connectionId: connection.id, catalog: node.catalog, schema: node.kind === 'schema' ? node.schema : undefined };
    const where = contextLabel(binding.catalog, binding.schema);
    const document = vscode.window.activeTextEditor?.document;
    if (isSql(document)) {
      await this.bindings.set(document.uri.toString(), binding);
      vscode.window.setStatusBarMessage(`$(check) This file now runs on ${connection.name} / ${where}`, 4000);
    } else {
      this.lastTarget = binding;
      this.updateStatus();
      vscode.window.setStatusBarMessage(`$(check) New SQL files now use ${connection.name} / ${where}`, 4000);
    }
  }

  // ---- running SQL -----------------------------------------------------------------

  /** True when results go to the results grid (otherwise only the text output). */
  private useGrid(): boolean {
    return !!this.views && readSettings().resultsView === 'grid';
  }

  private showInGrid(state: ResultsState): void {
    if (this.useGrid()) {
      this.views!.results.setState(state);
    }
  }

  /** Ctrl+Enter runs the selection or the statement under the cursor; Ctrl+Shift+Enter (all) runs the file. */
  private async runFromEditor(all: boolean): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showInformationMessage('Open a SQL file first ("Databricks SQL: New SQL File").');
      return;
    }
    const document = editor.document;
    const whole = new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length));
    let range: vscode.Range;
    if (all) {
      range = whole;
    } else if (!editor.selection.isEmpty) {
      range = editor.selection;
    } else if (readSettings().runWithoutSelection === 'file') {
      range = whole;
    } else {
      const statement = statementAt(document.getText(), document.offsetAt(editor.selection.active));
      if (!statement) {
        void vscode.window.showInformationMessage('There is no SQL to run.');
        return;
      }
      range = new vscode.Range(document.positionAt(statement.start), document.positionAt(statement.end));
    }
    await this.runRange(document, range, editor);
  }

  /** From the "▶ Run" CodeLens. */
  private async runStatement(uri: unknown, start: unknown, end: unknown): Promise<void> {
    if (typeof uri !== 'string' || typeof start !== 'number' || typeof end !== 'number') {
      return;
    }
    const document = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri);
    if (!document) {
      return;
    }
    const editor = vscode.window.visibleTextEditors.find((e) => e.document === document);
    // The lens may be a moment older than the last edit: find the statement at its start again.
    const statement = statementAt(document.getText(), Math.min(start, document.getText().length));
    const [from, to] = statement ? [statement.start, statement.end] : [start, end];
    await this.runRange(document, new vscode.Range(document.positionAt(from), document.positionAt(to)), editor);
  }

  private flash(editor: vscode.TextEditor, range: vscode.Range): void {
    editor.setDecorations(this.flashDecoration, [range]);
    setTimeout(() => editor.setDecorations(this.flashDecoration, []), 700);
  }

  /** Underlines where Databricks reports the error ("line 1, pos 7"), relative to the statement at `statementOffset`. */
  private markError(document: vscode.TextDocument, statementOffset: number, statementText: string, err: SqlError): void {
    const offset = errorOffset(statementText, err.message);
    if (!this.views || offset === undefined) {
      return;
    }
    const at = document.positionAt(statementOffset + offset);
    const word = document.getWordRangeAtPosition(at) ?? document.validateRange(new vscode.Range(at, at.translate(0, 1)));
    const diagnostic = new vscode.Diagnostic(word, err.message.split('\n')[0], vscode.DiagnosticSeverity.Error);
    diagnostic.source = 'Databricks SQL';
    diagnostic.code = err.errorClass ?? err.sqlState;
    this.views.diagnostics.set(document.uri, [diagnostic]);
  }

  private async runRange(document: vscode.TextDocument, range: vscode.Range, editor?: vscode.TextEditor): Promise<void> {
    const sql = document.getText(range);
    const statements = splitStatements(sql);
    if (statements.length === 0) {
      void vscode.window.showInformationMessage('There is no SQL to run.');
      return;
    }
    const key = document.uri.toString();
    if (this.runs.has(key)) {
      void vscode.window.showWarningMessage('A query from this file is still running. Use "Databricks SQL: Cancel Query" to stop it.');
      return;
    }
    const target = this.targetFor(document)?.binding ?? (await this.chooseTarget(document));
    let connection = target && this.store.get(target.connectionId);
    if (!target || !connection || !(await this.ensureSignedIn(connection))) {
      return;
    }
    connection = await this.ensureWarehouse(connection);
    if (!connection?.warehouseId) {
      return;
    }
    // The file remembers where it ran.
    if (isSql(document) && !this.bindings.get(key)) {
      await this.bindings.set(key, target);
    }
    this.lastTarget = this.bindings.get(key) ?? target;
    let context = contextOf(target, connection);
    const settings = readSettings();
    const warehouse = connection.warehouseName ?? connection.warehouseId;
    const title = `${connection.name}${contextLabel(context.catalog, context.schema) ? ` / ${contextLabel(context.catalog, context.schema)}` : ''}`;
    const subtitle = `on ${warehouse} · ${new Date().toLocaleTimeString()}`;
    this.log.line('');
    this.log.line(RULE);
    this.log.line(`▶ [${new Date().toLocaleTimeString()}] ${title} (warehouse ${warehouse})`);
    this.log.line(sql.length > 4000 ? `${sql.slice(0, 4000)}\n…` : sql.trim());
    this.log.line(RULE);
    this.views?.diagnostics.delete(document.uri);
    if (editor) {
      this.flash(editor, range);
    }
    const started = Date.now();
    const run: Run = { connectionId: connection.id, label: title, abort: new AbortController() };
    this.runs.set(key, run);
    this.gridRun = key;
    if (this.useGrid()) {
      this.showInGrid({ status: 'running', title, subtitle, startedAt: started, cancellable: true });
      void this.views!.results.reveal();
    } else {
      this.log.show(true);
    }
    this.updateStatus();
    let status: HistoryStatus = 'ok';
    let summary = '';
    const results: StatementResult[] = [];
    const api = await this.service.api(connection);
    const rangeStart = document.offsetAt(range.start);
    let index = 0;
    try {
      for (; index < statements.length; index++) {
        const statement = statements[index];
        const result = await executeSql(api, statement.text, {
          warehouseId: connection.warehouseId,
          catalog: context.catalog,
          schema: context.schema,
          maxRows: settings.maxRows,
          timeoutSeconds: settings.queryTimeoutSeconds,
          signal: run.abort.signal,
          onState: (state) => {
            const note = state === 'PENDING' ? 'waiting for the warehouse' : undefined;
            if (note !== run.note) {
              run.note = note;
              this.updateStatus();
              if (this.gridRun === key) {
                this.showInGrid({
                  status: 'running',
                  title,
                  subtitle: note ? `Waiting for the SQL warehouse ${warehouse} (it may be starting)…` : subtitle,
                  startedAt: started,
                  cancellable: true,
                });
              }
            }
          },
        });
        results.push(result);
        if (statements.length > 1) {
          this.log.line(`-- Result ${index + 1} of ${statements.length}`);
        }
        this.log.line(formatStatementResult(result));
        this.log.line('');
        // USE CATALOG / USE SCHEMA only last for one call, so the file keeps track of them.
        const use = parseUse(statement.text);
        if (use) {
          context = use.catalog ? { catalog: use.catalog, schema: use.schema } : { ...context, schema: use.schema };
          await this.bindings.set(key, { connectionId: connection.id, ...context });
          this.lastTarget = { connectionId: connection.id, ...context };
        }
      }
      const elapsed = Date.now() - started;
      this.log.line(`✓ Done in ${elapsed} ms`);
      this.lastResults = results;
      summary = results.length === 1 ? toStatementView(results[0]).summary : `${results.length} statements`;
      if (this.gridRun === key) {
        this.showInGrid({ status: 'done', title, subtitle, elapsedMs: elapsed, statements: results.map(toStatementView) });
      }
      if (results.some((r) => DDL.has(r.command))) {
        // The schema changed: forget cached names and reload what the sidebar shows.
        this.deps.schemaCache.invalidate(connection.id);
        this.views?.tree.refresh();
      }
    } catch (err) {
      const elapsed = Date.now() - started;
      let text: string;
      let hint: string | undefined;
      status = 'error';
      const where = statements.length > 1 ? `Statement ${index + 1} of ${statements.length} failed${index > 0 ? `; the ${index === 1 ? 'one' : `${index}`} before it ran` : ''}.` : undefined;
      if (err instanceof SqlError) {
        text = err.message;
        summary = err.message.split('\n')[0];
        hint = where;
        this.markError(document, rangeStart + statements[index].start, statements[index].text, err);
      } else if (err instanceof StatementCancelledError) {
        status = err.reason === 'timeout' ? 'error' : 'cancelled';
        text = err.message;
        summary = err.reason === 'timeout' ? 'timed out' : 'cancelled';
        hint = err.reason === 'timeout' ? `dbsqlWorkbench.queryTimeoutSeconds is ${settings.queryTimeoutSeconds} s.` : where;
      } else {
        const friendly = explainError(err, connection.authMode);
        text = friendly.message;
        summary = friendly.message;
        hint = [where, friendly.hint, `Details: ${friendly.detail}`].filter(Boolean).join('\n');
      }
      for (const [i, result] of results.entries()) {
        this.log.line(`-- Result ${i + 1}`);
        this.log.line(formatStatementResult(result));
      }
      this.log.line(text);
      if (hint) {
        this.log.line(hint);
      }
      this.log.line(`✗ ${status === 'cancelled' ? 'Cancelled' : 'Failed'} after ${elapsed} ms`);
      if (results.length) {
        this.lastResults = results;
      }
      if (this.gridRun === key) {
        this.showInGrid({ status: 'error', title, subtitle, elapsedMs: elapsed, error: text, hint });
      }
    } finally {
      this.runs.delete(key);
      this.updateStatus();
      this.refreshWarehouseState(connection);
      this.history
        .add({
          connectionId: connection.id,
          connectionName: connection.name,
          ...contextOf(target, connection),
          warehouseName: warehouse,
          sql,
          startedAt: started,
          durationMs: Date.now() - started,
          status,
          summary,
        })
        .catch((err) => this.log.info(`Could not save query history: ${(err as Error).message}`));
    }
  }

  private async cancelQuery(): Promise<void> {
    const own = vscode.window.activeTextEditor ? this.runs.get(vscode.window.activeTextEditor.document.uri.toString()) : undefined;
    const running = [...this.runs.values()];
    let run = own ?? (running.length === 1 ? running[0] : undefined);
    if (!run && running.length > 1) {
      run = (await vscode.window.showQuickPick(running.map((r) => ({ label: r.label, run: r })), { placeHolder: 'Cancel which query?' }))?.run;
    }
    if (!run) {
      if (running.length === 0) {
        void vscode.window.showInformationMessage('No query is running.');
      }
      return;
    }
    run.abort.abort();
    this.log.info(`Cancel requested for the query on ${run.label}.`);
  }

  /** The results grid's Cancel button: the query it shows. */
  async cancelGridQuery(): Promise<void> {
    const run = this.gridRun ? this.runs.get(this.gridRun) : undefined;
    if (run) {
      run.abort.abort();
      this.log.info(`Cancel requested for the query on ${run.label}.`);
    } else {
      await this.cancelQuery();
    }
  }

  // ---- files and sidebar actions ------------------------------------------------------

  /** A new SQL file, for the connection, catalog or schema it was started from (or the last one used). */
  private async newSqlFile(target?: unknown): Promise<void> {
    const node = target as TreeNode | undefined;
    let binding: Binding | undefined;
    if (node && typeof node === 'object' && 'kind' in node && (node.kind === 'catalog' || node.kind === 'schema')) {
      binding = { connectionId: node.connectionId, catalog: node.catalog, schema: node.kind === 'schema' ? node.schema : undefined };
    } else {
      const connection = this.resolveConnection(target);
      binding = connection ? { connectionId: connection.id } : this.targetFor(undefined)?.binding;
    }
    await this.openSqlDocument(NEW_FILE_TEXT, binding);
  }

  private async openSqlDocument(content: string, binding: Binding | undefined): Promise<vscode.TextEditor> {
    const document = await vscode.workspace.openTextDocument({ language: 'sql', content });
    if (binding && this.store.get(binding.connectionId)) {
      await this.bindings.set(document.uri.toString(), binding);
    }
    return vscode.window.showTextDocument(document);
  }

  /** Runs one statement for the sidebar (preview, DDL) and returns its result, shown in the grid. */
  private async runForSidebar(connectionId: string, sql: string, title: string, subtitle: string): Promise<StatementResult | undefined> {
    let connection = this.store.get(connectionId);
    if (!connection || !(await this.ensureSignedIn(connection))) {
      return undefined;
    }
    connection = await this.ensureWarehouse(connection);
    if (!connection?.warehouseId) {
      return undefined;
    }
    const key = `sidebar:${connectionId}`;
    this.runs.get(key)?.abort.abort();
    const run: Run = { connectionId, label: title, abort: new AbortController() };
    this.runs.set(key, run);
    this.gridRun = key;
    const started = Date.now();
    this.log.info(`${subtitle}: ${sql}`);
    if (this.useGrid()) {
      this.showInGrid({ status: 'running', title, subtitle, startedAt: started, cancellable: true });
      void this.views!.results.reveal();
    } else {
      this.log.show(true);
    }
    try {
      const result = await executeSql(await this.service.api(connection), sql, {
        warehouseId: connection.warehouseId,
        maxRows: Math.min(100, readSettings().maxRows),
        timeoutSeconds: readSettings().queryTimeoutSeconds,
        signal: run.abort.signal,
      });
      this.lastResults = [result];
      this.log.line(formatStatementResult(result));
      if (this.gridRun === key) {
        this.showInGrid({ status: 'done', title, subtitle, elapsedMs: Date.now() - started, statements: [toStatementView(result)] });
      }
      return result;
    } catch (err) {
      const friendly = explainError(err, connection.authMode);
      const text = err instanceof SqlError || err instanceof StatementCancelledError ? err.message : friendly.message;
      this.log.line(text);
      if (this.gridRun === key) {
        this.showInGrid({ status: 'error', title, subtitle, elapsedMs: Date.now() - started, error: text, hint: err instanceof SqlError ? undefined : friendly.hint });
      }
      return undefined;
    } finally {
      if (this.runs.get(key) === run) {
        this.runs.delete(key);
      }
      this.refreshWarehouseState(connection);
    }
  }

  /** SELECT * … LIMIT 100 on the table, shown in the grid. */
  private async previewTable(node: TreeNode): Promise<void> {
    if (node?.kind !== 'table') {
      return;
    }
    const connection = this.store.get(node.connectionId);
    const name = qualifiedName(node.catalog, node.schema, node.table);
    const limit = Math.min(100, readSettings().maxRows);
    await this.runForSidebar(node.connectionId, `SELECT * FROM ${name} LIMIT ${limit}`, `${connection?.name ?? ''} / ${node.catalog}.${node.schema}`, `${node.table} · first ${limit} rows`);
  }

  private async newQueryForTable(node: TreeNode): Promise<void> {
    if (node?.kind !== 'table') {
      return;
    }
    await this.openSqlDocument(`SELECT *\nFROM ${qualifiedName(node.catalog, node.schema, node.table)}\nLIMIT 100;\n`, {
      connectionId: node.connectionId,
      catalog: node.catalog,
      schema: node.schema,
    });
  }

  /** SHOW CREATE TABLE, opened as a SQL file. */
  private async showTableDdl(node: TreeNode): Promise<void> {
    if (node?.kind !== 'table') {
      return;
    }
    const connection = this.store.get(node.connectionId);
    const result = await this.runForSidebar(
      node.connectionId,
      `SHOW CREATE TABLE ${qualifiedName(node.catalog, node.schema, node.table)}`,
      `${connection?.name ?? ''} / ${node.catalog}.${node.schema}`,
      `${node.table} · DDL`,
    );
    const ddl = result?.rows.map((r) => String(r[0] ?? '')).join('\n');
    if (ddl) {
      await this.openSqlDocument(ddl.endsWith('\n') ? ddl : `${ddl}\n`, { connectionId: node.connectionId, catalog: node.catalog, schema: node.schema });
    }
  }

  private async copyName(node: TreeNode): Promise<void> {
    let name: string | undefined;
    switch (node?.kind) {
      case 'catalog':
        name = quoteIdent(node.catalog);
        break;
      case 'schema':
        name = qualifiedName(node.catalog, node.schema);
        break;
      case 'table':
        name = qualifiedName(node.catalog, node.schema, node.table);
        break;
      case 'column':
        name = quoteIdent(node.column.name);
        break;
    }
    if (name) {
      await vscode.env.clipboard.writeText(name);
      vscode.window.setStatusBarMessage(`$(check) Copied ${name}`, 3000);
    }
  }

  // ---- query history ----------------------------------------------------------------

  private historyEntry(arg: unknown): HistoryEntry | undefined {
    const id = arg && typeof arg === 'object' && 'id' in arg ? String((arg as { id: unknown }).id) : undefined;
    return id ? this.history.get(id) : undefined;
  }

  private bindingOf(entry: HistoryEntry): Binding | undefined {
    return this.store.get(entry.connectionId) ? { connectionId: entry.connectionId, catalog: entry.catalog, schema: entry.schema } : undefined;
  }

  private async openHistoryEntry(arg: unknown): Promise<void> {
    const entry = this.historyEntry(arg);
    if (entry) {
      await this.openSqlDocument(`${entry.sql}\n`, this.bindingOf(entry));
    }
  }

  private async rerunHistoryEntry(arg: unknown): Promise<void> {
    const entry = this.historyEntry(arg);
    if (!entry) {
      return;
    }
    if (!this.store.get(entry.connectionId)) {
      void vscode.window.showWarningMessage(`The connection "${entry.connectionName}" no longer exists. Choose another one to run this query.`);
    }
    const editor = await this.openSqlDocument(`${entry.sql}\n`, this.bindingOf(entry));
    const document = editor.document;
    await this.runRange(document, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), editor);
  }

  private async copyHistoryEntry(arg: unknown): Promise<void> {
    const entry = this.historyEntry(arg);
    if (entry) {
      await vscode.env.clipboard.writeText(entry.sql);
      vscode.window.setStatusBarMessage('$(check) Copied the SQL', 3000);
    }
  }

  private async deleteHistoryEntry(arg: unknown): Promise<void> {
    const entry = this.historyEntry(arg);
    if (entry) {
      await this.history.remove(entry.id);
    }
  }

  private async clearHistory(): Promise<void> {
    await this.history.load();
    const count = this.history.list().length;
    if (count === 0) {
      void vscode.window.showInformationMessage('Query history is already empty.');
      return;
    }
    const choice = await vscode.window.showWarningMessage(
      `Clear all ${count} queries from the query history?`,
      { modal: true, detail: 'This cannot be undone. Your SQL files are not affected.' },
      'Clear History',
    );
    if (choice === 'Clear History') {
      await this.history.clear();
    }
  }

  private async searchHistory(): Promise<void> {
    await this.history.load();
    const entries = this.history.list();
    if (entries.length === 0) {
      void vscode.window.showInformationMessage('No queries in the history yet. Run SQL with Ctrl+Enter (Cmd+Enter on macOS).');
      return;
    }
    const picked = await vscode.window.showQuickPick(
      entries.map((entry) => {
        const oneLine = firstLine(entry.sql);
        const where = [entry.connectionName, contextLabel(entry.catalog, entry.schema)].filter(Boolean).join(' / ');
        return {
          label: `${entry.status === 'ok' ? '$(pass)' : entry.status === 'error' ? '$(error)' : '$(circle-slash)'} ${oneLine.slice(0, 100)}`,
          description: `${where} · ${entry.summary}`,
          detail: `${new Date(entry.startedAt).toLocaleString()} · ${entry.durationMs} ms${oneLine.length > 100 ? ` · ${oneLine.slice(100, 300)}` : ''}`,
          entry,
        };
      }),
      { placeHolder: 'Search query history (SQL, connection or result)', matchOnDescription: true, matchOnDetail: true },
    );
    if (picked) {
      await this.openSqlDocument(`${picked.entry.sql}\n`, this.bindingOf(picked.entry));
    }
  }

  // ---- diagnostics and helpers -------------------------------------------------------

  private async showDiagnostics(target?: unknown): Promise<void> {
    const current = this.currentTarget();
    const connection =
      this.resolveConnection(target) ?? (await pickConnection(this.store, 'Run diagnostics for which connection?', current?.connection.id));
    if (!connection) {
      return;
    }
    this.log.show(false);
    const here = current?.connection.id === connection.id ? current : undefined;
    const ok = await progress(`Diagnosing "${connection.name}"…`, () =>
      runDiagnostics(connection, {
        service: this.service,
        out: (line) => this.log.line(line),
        env: process.env,
        tls: readSettings().tls,
        catalog: here?.catalog,
        schema: here?.schema,
      }),
    );
    // Diagnostics signs in, so the sidebar can show the catalogs now.
    this.signInChanged();
    if (!ok) {
      void vscode.window.showWarningMessage(`Some checks failed for "${connection.name}". See the Databricks SQL output for what to try.`);
    }
  }

  private async setUpCertificate(): Promise<void> {
    await setUpCorporateCertificate({ log: (line) => this.log.info(line), checkConnection: () => this.checkCertificates() });
  }

  /** Certificate checks only (no sign-in needed), printed to the output channel. */
  private async checkCertificates(): Promise<void> {
    const connection = await pickConnection(this.store, 'Check the certificates for which connection?', this.currentTarget()?.connection.id);
    if (!connection) {
      return;
    }
    this.log.show(false);
    this.log.line('');
    this.log.line(`=== Certificate check for "${connection.name}" (${new Date().toLocaleString()}) ===`);
    let ca: string[] | undefined;
    try {
      const setup = trustSetup(readSettings().tls, process.env, os.homedir());
      ca = setup.ca;
      for (const note of setup.notes) {
        this.log.line(`  · ${note}`);
      }
    } catch (err) {
      this.showError('Certificate setup', err);
      return;
    }
    const ok = await progress(`Checking certificates for "${connection.name}"…`, () => runCertificateChecks(connection, { out: (line) => this.log.line(line), ca }));
    this.log.line(ok ? '=== Certificates OK ===' : '=== Some certificates are not trusted; see above ===');
    if (!ok) {
      void vscode.window.showWarningMessage('Some certificates are not trusted. See the Databricks SQL output for the chain each server presented.', 'Set Up Corporate Certificate').then((c) => {
        if (c) {
          void vscode.commands.executeCommand('dbsqlWorkbench.setUpCertificate');
        }
      });
    } else {
      void vscode.window.showInformationMessage(`Certificates for "${connection.name}" are trusted.`);
    }
  }

  /** Copy one statement's rows from the grid. */
  async copyResultCsvAt(index: number): Promise<void> {
    const result = this.lastResults[index];
    if (!result || result.fields.length === 0) {
      return;
    }
    await vscode.env.clipboard.writeText(toCsv(result.fields, result.rows));
    vscode.window.setStatusBarMessage(`$(check) Copied ${result.rows.length} rows as CSV${result.truncated ? ' (only the rows fetched)' : ''}`, 4000);
  }

  private async copyResultCsv(): Promise<void> {
    const withRows = this.lastResults.filter((r) => r.fields.length > 0);
    if (withRows.length === 0) {
      void vscode.window.showInformationMessage('Run a query that returns rows first.');
      return;
    }
    let result = withRows[withRows.length - 1];
    if (withRows.length > 1) {
      const picked = await vscode.window.showQuickPick(
        withRows.map((r, i) => ({ label: `Result ${i + 1}`, description: `${r.rows.length} rows · ${r.fields.map((f) => f.name).join(', ').slice(0, 80)}`, r })),
        { placeHolder: 'Copy which result?' },
      );
      if (!picked) {
        return;
      }
      result = picked.r;
    }
    await vscode.env.clipboard.writeText(toCsv(result.fields, result.rows));
    void vscode.window.showInformationMessage(
      `Copied ${result.rows.length} rows as CSV.${result.truncated ? ' Only the rows shown were copied (see dbsqlWorkbench.maxRows).' : ''}`,
    );
  }

  private async manageAiAccess(): Promise<void> {
    const connections = this.store.list();
    if (connections.length === 0) {
      void vscode.window.showInformationMessage('No Databricks SQL connections yet.');
      return;
    }
    const allowed = readSettings().ai.allowedConnections;
    const wildcard = allowed.some((n) => n.trim() === '*');
    const picked = await vscode.window.showQuickPick(
      connections.map((c) => ({
        label: c.name,
        description: AUTH_MODE_LABELS[c.authMode],
        picked: isConnectionAllowed(c.name, allowed),
        name: c.name,
      })),
      {
        canPickMany: true,
        placeHolder: wildcard
          ? 'Currently "*" allows every connection. Pick the ones AI agents may use (this replaces "*").'
          : 'Pick the connections AI agents (Copilot, MCP clients) may query. Leave production out unless you need it.',
      },
    );
    if (!picked) {
      return;
    }
    await setAllowedConnections(picked.map((p) => p.name));
    this.notAllowedNotified.clear();
    void vscode.window.showInformationMessage(
      picked.length ? `AI agents may now use: ${picked.map((p) => p.name).join(', ')}.` : 'AI agents may not use any connection.',
    );
  }

  private showMcpStatus(): void {
    const settings = readSettings();
    const current = this.currentTarget();
    const lines = [
      '',
      '=== Databricks SQL MCP status ===',
      `Enabled (dbsqlWorkbench.mcp.enabled): ${settings.mcpEnabled ? 'yes' : 'no'}`,
      `How Copilot sees the tools: ${
        this.ai?.mode === 'mcp'
          ? 'MCP server registered with VS Code (no mcp.json needed)'
          : this.ai?.mode === 'language-model-tools'
            ? 'Language Model Tools (this VS Code has no MCP provider API)'
            : 'not available in this VS Code version'
      }`,
    ];
    if (this.ai?.server) {
      lines.push(`Server: ${this.ai.server.url ?? 'not started yet (VS Code starts it when a chat needs it)'} (loopback only, bearer token protected)`);
      lines.push(`Requests served this session: ${this.ai.server.requestCount}`);
    }
    lines.push(`Writes allowed (dbsqlWorkbench.mcp.allowWrites): ${settings.ai.allowWrites ? 'yes, each write needs your confirmation' : 'no (read-only)'}`);
    lines.push(`Connections AI may use (dbsqlWorkbench.mcp.allowedConnections): ${settings.ai.allowedConnections.length ? settings.ai.allowedConnections.join(', ') : 'none'}`);
    lines.push(`Row limit / timeout / max result size: ${settings.ai.maxRows} rows / ${settings.ai.queryTimeoutSeconds} s / ${settings.ai.maxResultChars} chars`);
    lines.push(
      `Default connection for AI tools: ${current ? `${current.connection.name}${contextLabel(current.catalog, current.schema) ? ` / ${contextLabel(current.catalog, current.schema)}` : ''}` : 'none'}`,
    );
    for (const line of lines) {
      this.log.line(line);
    }
    this.log.show(false);
  }

  private async statusMenu(): Promise<void> {
    const document = vscode.window.activeTextEditor?.document;
    const sqlFile = isSql(document);
    const target = this.targetFor(sqlFile ? document : undefined);
    const connection = target && this.store.get(target.binding.connectionId);
    const where = target && connection ? whereOf(target.binding, connection) : '';
    const items: Array<vscode.QuickPickItem & { command: string }> = [];
    if (sqlFile) {
      items.push({
        label: '$(database) Choose Connection for This File',
        description: connection ? `${connection.name}${target!.bound ? '' : ' (last used)'}` : undefined,
        command: 'dbsqlWorkbench.chooseConnection',
      });
    }
    if (connection) {
      items.push(
        { label: '$(list-tree) Set Catalog and Schema', description: where || 'defaults', command: 'dbsqlWorkbench.setCatalogSchema' },
        { label: '$(server-process) Choose Warehouse', description: connection.warehouseName ?? connection.warehouseId, command: 'dbsqlWorkbench.chooseWarehouse' },
      );
    }
    items.push({ label: '$(new-file) New SQL File', command: 'dbsqlWorkbench.newSqlFile' }, { label: '$(sign-in) Sign In…', command: 'dbsqlWorkbench.connect' });
    if (this.store.list().some((c) => this.service.isSignedIn(c.id))) {
      items.push({ label: '$(sign-out) Sign Out…', command: 'dbsqlWorkbench.disconnect' });
    }
    items.push(
      { label: '$(history) Search Query History', command: 'dbsqlWorkbench.searchHistory' },
      { label: '$(add) Add Connection…', command: 'dbsqlWorkbench.addConnection' },
      { label: '$(pulse) Show Diagnostics', command: 'dbsqlWorkbench.showDiagnostics' },
      { label: '$(shield) Set Up Corporate Certificate', command: 'dbsqlWorkbench.setUpCertificate' },
      { label: '$(copilot) Show MCP Status', command: 'dbsqlWorkbench.showMcpStatus' },
    );
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: connection ? `Databricks SQL: ${connection.name}${where ? ` / ${where}` : ''}` : 'Databricks SQL',
    });
    if (picked) {
      await vscode.commands.executeCommand(picked.command);
    }
  }

  // ---- AI ----------------------------------------------------------------------------

  aiContext(): AiContext {
    return {
      store: this.store,
      service: this.service,
      active: () => this.currentTarget(),
      settings: () => readSettings().ai,
      log: (line) => this.log.info(line),
      confirmWrite: async ({ source, connection, warehouse, sql }) => {
        const who = source === 'MCP' ? 'An AI agent (via MCP)' : 'Copilot';
        const choice = await vscode.window.showWarningMessage(
          `${who} wants to run a statement that can change data or tables on "${connection}" (warehouse ${warehouse}). Run it?`,
          { modal: true, detail: sql },
          'Run Statement',
        );
        return choice === 'Run Statement';
      },
      onNotAllowed: (name) => {
        if (this.notAllowedNotified.has(name)) {
          return;
        }
        this.notAllowedNotified.add(name);
        void vscode.window
          .showInformationMessage(`An AI agent asked to use the connection "${name}", which is not on the AI allow list.`, 'Allow Read-Only AI Access')
          .then(async (choice) => {
            if (choice) {
              await this.setAiAllowed(name, true);
              this.log.info(`AI access allowed for "${name}".`);
            }
          });
      },
    };
  }

  async dispose(): Promise<void> {
    // Cancel what is still running, so it does not keep the warehouse busy.
    for (const run of this.runs.values()) {
      run.abort.abort();
    }
  }
}
