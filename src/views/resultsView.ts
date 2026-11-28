import * as vscode from 'vscode';
import { StatementView } from '../results';
import { webviewHtml } from './webview';

export type ResultsState =
  | { status: 'empty' }
  | { status: 'running'; title: string; subtitle: string; startedAt: number; cancellable: boolean }
  | { status: 'done'; title: string; subtitle: string; elapsedMs: number; statements: StatementView[] }
  | { status: 'error'; title: string; subtitle: string; elapsedMs: number; error: string; hint?: string };

export interface ResultsHandlers {
  copyCsv(index: number): void;
  cancel(): void;
}

/** The "Databricks SQL Results" view in the bottom panel. */
export class ResultsView implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = 'dbsqlWorkbench.results';
  private view?: vscode.WebviewView;
  private state: ResultsState & { runId?: number } = { status: 'empty' };
  private runs = 0;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly handlers: ResultsHandlers,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')] };
    view.webview.html = webviewHtml(view.webview, this.extensionUri, 'results', 'Databricks SQL Results');
    this.disposables.push(
      view.webview.onDidReceiveMessage((message: { type: string; index?: number }) => {
        if (message.type === 'ready') {
          void view.webview.postMessage({ type: 'state', state: this.state });
        } else if (message.type === 'copyCsv' && typeof message.index === 'number') {
          this.handlers.copyCsv(message.index);
        } else if (message.type === 'cancel') {
          this.handlers.cancel();
        }
      }),
      view.onDidDispose(() => {
        this.view = undefined;
      }),
    );
  }

  /** Shows the view without taking focus from the editor. */
  async reveal(): Promise<void> {
    if (this.view) {
      this.view.show(true);
      return;
    }
    const editor = vscode.window.activeTextEditor;
    await vscode.commands.executeCommand(`${ResultsView.viewId}.focus`);
    if (editor) {
      await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preserveFocus: false });
    }
  }

  /** Each call is a new run for the grid (tab and sort reset), except re-sends after the view reloads. */
  setState(state: ResultsState): void {
    this.state = { ...state, runId: ++this.runs };
    void this.view?.webview.postMessage({ type: 'state', state: this.state });
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
