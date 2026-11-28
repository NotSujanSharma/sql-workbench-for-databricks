import { execFile } from 'node:child_process';
import * as vscode from 'vscode';
import { registerAi } from './ai/register';
import { CliResult, MicrosoftSession } from './auth/types';
import { FileBindings } from './bindings';
import { Controller } from './commands';
import { ConnectionStore } from './connections';
import { historyFile, QueryHistory } from './history';
import { Log } from './log';
import { SchemaCache } from './schemaCache';
import { WorkspaceService } from './service';
import { readSettings } from './settings';
import { StatusBar } from './statusBar';
import { ConnectionsTree, TreeNode } from './views/connectionsTree';
import { HistoryTree } from './views/historyTree';
import { ResultsView } from './views/resultsView';
import { SqlAssistProvider, SqlCodeLens } from './views/sqlEditor';

let controller: Controller | undefined;
let service: WorkspaceService | undefined;

async function getMicrosoftSession(scopes: string[], interactive: boolean): Promise<MicrosoftSession> {
  const session = interactive
    ? await vscode.authentication.getSession('microsoft', scopes, { createIfNone: true })
    : await vscode.authentication.getSession('microsoft', scopes, { silent: true });
  if (!session) {
    throw new Error('Not signed in to Microsoft in VS Code. Run "Databricks SQL: Sign In" to sign in.');
  }
  return { accessToken: session.accessToken, accountLabel: session.account.label };
}

function runCli(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { env, timeout: 60_000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(Object.assign(err, { stdout, stderr }));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

/** Only under extension tests (--extensionTestsPath): lets UI tests add sample connections. */
export interface TestApi {
  store: ConnectionStore;
  history: QueryHistory;
  tree: ConnectionsTree;
  connectionsView: vscode.TreeView<TreeNode>;
}

export function activate(context: vscode.ExtensionContext): TestApi | undefined {
  const log = new Log();
  const store = new ConnectionStore(context.globalState, context.secrets);
  service = new WorkspaceService({
    store,
    settings: () => {
      const s = readSettings();
      return { tls: s.tls, databricksCliPath: s.databricksCliPath };
    },
    getMicrosoftSession,
    runCli,
    log: (line) => log.info(line),
  });
  const workspace = service;
  const statusBar = new StatusBar(workspace);
  const bindings = new FileBindings(context.workspaceState);
  const history = new QueryHistory(historyFile(context.globalStorageUri.fsPath), () => readSettings().historyMaxEntries);
  const schemaCache = new SchemaCache(async (connectionId) => {
    const connection = store.get(connectionId);
    if (!connection) {
      throw new Error('The connection no longer exists.');
    }
    return workspace.api(connection);
  });
  const ctl = new Controller({ context, store, service: workspace, log, statusBar, bindings, history, schemaCache });
  controller = ctl;

  const tree = new ConnectionsTree({ store, service: workspace, allowedConnections: () => readSettings().ai.allowedConnections });
  const results = new ResultsView(context.extensionUri, {
    copyCsv: (index) => void ctl.copyResultCsvAt(index),
    cancel: () => void ctl.cancelGridQuery(),
  });
  // No Run links on SQL files until there is a connection to run them on.
  const codeLens = new SqlCodeLens((document) => ctl.targetLabel(document), () => readSettings().codeLens && store.list().length > 0);
  const assist = new SqlAssistProvider((document) => ctl.catalogFor(document), () => readSettings().autocomplete);
  const connectionsView = vscode.window.createTreeView('dbsqlWorkbench.connections', { treeDataProvider: tree, showCollapseAll: true });
  const historyTree = new HistoryTree(history);
  const diagnostics = vscode.languages.createDiagnosticCollection('databricks-sql');
  const sql: vscode.DocumentSelector = { language: 'sql' };
  context.subscriptions.push(
    tree,
    results,
    codeLens,
    historyTree,
    diagnostics,
    connectionsView,
    tree.attach(connectionsView),
    vscode.window.createTreeView('dbsqlWorkbench.history', { treeDataProvider: historyTree }),
    vscode.window.registerWebviewViewProvider(ResultsView.viewId, results, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.languages.registerCodeLensProvider(sql, codeLens),
    vscode.languages.registerCompletionItemProvider(sql, assist, '.', ' '),
    vscode.languages.registerHoverProvider(sql, assist),
  );
  ctl.attachViews({ tree, results, codeLens, diagnostics });
  ctl.register();
  ctl.setAiRegistration(registerAi(context, ctl.aiContext(), () => readSettings().mcpEnabled));
  context.subscriptions.push(log, statusBar);
  return context.extensionMode === vscode.ExtensionMode.Test ? { store, history, tree, connectionsView } : undefined;
}

export async function deactivate(): Promise<void> {
  await controller?.dispose();
  await service?.dispose();
}
