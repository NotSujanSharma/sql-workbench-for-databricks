import * as vscode from 'vscode';
import { contextLabel } from '../bindings';
import { HistoryEntry, QueryHistory } from '../history';

const ICONS: Record<HistoryEntry['status'], vscode.ThemeIcon> = {
  ok: new vscode.ThemeIcon('pass', new vscode.ThemeColor('testing.iconPassed')),
  error: new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed')),
  cancelled: new vscode.ThemeIcon('circle-slash'),
};

function when(ms: number): string {
  const date = new Date(ms);
  const today = new Date().toDateString() === date.toDateString();
  return today ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/** The Query History view: queries run from the editor, newest first. */
export class HistoryTree implements vscode.TreeDataProvider<HistoryEntry>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<HistoryEntry | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly subscription: { dispose(): void };

  constructor(private readonly history: QueryHistory) {
    this.subscription = history.onDidChange(() => this.changed.fire(undefined));
  }

  async getChildren(entry?: HistoryEntry): Promise<HistoryEntry[]> {
    if (entry) {
      return [];
    }
    await this.history.load();
    return this.history.list();
  }

  getTreeItem(entry: HistoryEntry): vscode.TreeItem {
    const firstLine = entry.sql.replace(/^\s*(--[^\n]*\n\s*)+/, '').replace(/\s+/g, ' ').trim();
    const item = new vscode.TreeItem(firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine || '(empty)');
    item.id = entry.id;
    const where = [entry.connectionName, contextLabel(entry.catalog, entry.schema)].filter(Boolean).join(' / ');
    item.description = `${where} · ${entry.summary} · ${when(entry.startedAt)}`;
    item.iconPath = ICONS[entry.status];
    item.contextValue = 'historyEntry';
    const tooltip = new vscode.MarkdownString();
    tooltip.appendCodeblock(entry.sql.length > 3000 ? `${entry.sql.slice(0, 3000)}\n-- …` : entry.sql, 'sql');
    tooltip.appendMarkdown(
      `\n${entry.status === 'ok' ? '✓' : entry.status === 'error' ? '✗' : '⊘'} ${entry.summary.replace(/[\\`*_[\]<>]/g, '\\$&')}  \n` +
        `${where}${entry.warehouseName ? ` · ${entry.warehouseName}` : ''} · ${new Date(entry.startedAt).toLocaleString()} · ${entry.durationMs} ms`,
    );
    item.tooltip = tooltip;
    item.command = { command: 'dbsqlWorkbench.openHistoryEntry', title: 'Open in Editor', arguments: [entry] };
    return item;
  }

  dispose(): void {
    this.subscription.dispose();
    this.changed.dispose();
  }
}
