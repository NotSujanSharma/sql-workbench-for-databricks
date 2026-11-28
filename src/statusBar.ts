import * as vscode from 'vscode';
import { contextLabel } from './bindings';
import { AUTH_MODE_LABELS, ConnectionConfig } from './connections';
import { WorkspaceService } from './service';

export interface StatusInfo {
  /** The connection the active SQL file (or, without one, the last one used) runs against. */
  connection?: ConnectionConfig;
  catalog?: string;
  schema?: string;
  /** True when the file has its own connection; false when it uses the last one used. */
  bound: boolean;
  /** True when a SQL file is the active editor. */
  sqlEditor: boolean;
  running: boolean;
  /** What the running query is waiting for, if anything ("warehouse starting"). */
  runningNote?: string;
}

export class StatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('dbsqlWorkbench.status', vscode.StatusBarAlignment.Left, 50);

  constructor(private readonly service: WorkspaceService) {
    this.item.name = 'Databricks SQL';
    this.update({ bound: false, sqlEditor: false, running: false });
    this.item.show();
  }

  update(info: StatusInfo): void {
    const { connection } = info;
    if (!connection) {
      this.item.text = info.sqlEditor ? '$(plug) Databricks SQL: choose connection' : '$(plug) Databricks SQL';
      this.item.tooltip = info.sqlEditor ? 'Choose the Databricks SQL connection for this file' : 'Click for Databricks SQL actions';
      this.item.command = info.sqlEditor ? 'dbsqlWorkbench.chooseConnection' : 'dbsqlWorkbench.statusMenu';
      return;
    }
    const signedIn = this.service.isSignedIn(connection.id);
    const where = contextLabel(info.catalog, info.schema);
    const icon = info.running ? '$(sync~spin)' : signedIn ? '$(database)' : '$(debug-disconnect)';
    this.item.text = `${icon} ${connection.name}${where ? ` / ${where}` : ''}${info.running && info.runningNote ? ` (${info.runningNote})` : ''}`;
    this.item.command = 'dbsqlWorkbench.statusMenu';
    const tooltip = new vscode.MarkdownString(undefined, true);
    tooltip.appendMarkdown(`**${connection.name}**${where ? ` / \`${where}\`` : ' (default catalog and schema)'}\n\n`);
    if (info.sqlEditor) {
      tooltip.appendMarkdown(info.bound ? 'This file runs here.\n\n' : 'This file has no connection of its own, so it uses the last one you used.\n\n');
    }
    tooltip.appendMarkdown(`SQL warehouse: ${connection.warehouseName ?? connection.warehouseId ?? 'not chosen'}\n\n`);
    tooltip.appendMarkdown(`Sign-in mode: ${AUTH_MODE_LABELS[connection.authMode]}\n\n`);
    const runtime = this.service.info(connection.id);
    if (signedIn && runtime) {
      tooltip.appendMarkdown(`Signed in as: \`${runtime.identity?.userName ?? runtime.username ?? 'unknown'}\`\n\n`);
    } else {
      tooltip.appendMarkdown('Not signed in yet: it signs in when you run a query.\n\n');
    }
    tooltip.appendMarkdown(info.running ? `$(sync~spin) Query running${info.runningNote ? ` (${info.runningNote})` : ''}…` : 'Click for Databricks SQL actions');
    this.item.tooltip = tooltip;
  }

  dispose(): void {
    this.item.dispose();
  }
}
