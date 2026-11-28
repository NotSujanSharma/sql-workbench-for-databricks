import * as vscode from 'vscode';
import { CatalogView, completionContext, hoverText, nameAt, statementTokens, Suggestion, suggest, tableRefs } from '../sqlAssist';
import { splitStatements } from '../sqlText';

/** Files bigger than this get no CodeLens or autocomplete (they would slow typing down). */
const MAX_ANALYZED_CHARS = 1_000_000;

export interface TargetLabel {
  title: string;
  tooltip: string;
}

/** "▶ Run" above each statement, and the file's connection on the first line. */
export class SqlCodeLens implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;

  constructor(
    private readonly target: (document: vscode.TextDocument) => TargetLabel,
    private readonly enabled: () => boolean,
  ) {}

  refresh(): void {
    this.changed.fire();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (!this.enabled() || document.languageId !== 'sql' || document.getText().length > MAX_ANALYZED_CHARS) {
      return [];
    }
    const top = new vscode.Range(0, 0, 0, 0);
    const label = this.target(document);
    const lenses = [new vscode.CodeLens(top, { title: label.title, tooltip: label.tooltip, command: 'dbsqlWorkbench.chooseConnection' })];
    for (const statement of splitStatements(document.getText())) {
      const at = document.positionAt(statement.start);
      lenses.push(
        new vscode.CodeLens(new vscode.Range(at, at), {
          title: '$(play) Run',
          tooltip: 'Run this statement (or press Ctrl+Enter / Cmd+Enter with the cursor in it)',
          command: 'dbsqlWorkbench.runStatement',
          arguments: [document.uri.toString(), statement.start, statement.end],
        }),
      );
    }
    return lenses;
  }

  dispose(): void {
    this.changed.dispose();
  }
}

const KINDS: Record<Suggestion['kind'], vscode.CompletionItemKind> = {
  catalog: vscode.CompletionItemKind.Folder,
  schema: vscode.CompletionItemKind.Module,
  table: vscode.CompletionItemKind.Struct,
  view: vscode.CompletionItemKind.Interface,
  column: vscode.CompletionItemKind.Field,
  keyword: vscode.CompletionItemKind.Keyword,
};

/** Autocomplete and hover for SQL files, from Unity Catalog through the file's connection (only once it has signed in). */
export class SqlAssistProvider implements vscode.CompletionItemProvider, vscode.HoverProvider {
  constructor(
    private readonly catalogFor: (document: vscode.TextDocument) => CatalogView | undefined,
    private readonly enabled: () => boolean,
  ) {}

  async provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
    context: vscode.CompletionContext,
  ): Promise<vscode.CompletionList | undefined> {
    if (!this.enabled() || document.getText().length > MAX_ANALYZED_CHARS) {
      return undefined;
    }
    const catalog = this.catalogFor(document);
    if (!catalog) {
      return undefined;
    }
    const text = document.getText();
    const offset = document.offsetAt(position);
    const ctx = completionContext(text, offset);
    // A space only opens the list where a table name goes (after FROM, JOIN, …).
    if (ctx.kind === 'none' || (context.triggerCharacter === ' ' && ctx.kind !== 'table')) {
      return undefined;
    }
    try {
      const refs = tableRefs(text, statementTokens(text, offset).all);
      const suggestions = await suggest(ctx, refs, catalog);
      if (token.isCancellationRequested) {
        return undefined;
      }
      return new vscode.CompletionList(
        suggestions.map((s) => {
          const item = new vscode.CompletionItem({ label: s.label, description: s.detail }, KINDS[s.kind]);
          item.insertText = s.insertText;
          item.filterText = s.filterText;
          item.sortText = s.sortText;
          item.detail = s.detail;
          if (s.documentation) {
            item.documentation = new vscode.MarkdownString().appendCodeblock(s.documentation, 'text');
          }
          return item;
        }),
        false,
      );
    } catch {
      // Autocomplete is best effort: a failed lookup must never get in the way of typing.
      return undefined;
    }
  }

  async provideHover(document: vscode.TextDocument, position: vscode.Position): Promise<vscode.Hover | undefined> {
    if (!this.enabled() || document.getText().length > MAX_ANALYZED_CHARS) {
      return undefined;
    }
    const catalog = this.catalogFor(document);
    if (!catalog) {
      return undefined;
    }
    const text = document.getText();
    const offset = document.offsetAt(position);
    const target = nameAt(text, offset);
    if (!target) {
      return undefined;
    }
    try {
      const refs = tableRefs(text, statementTokens(text, offset).all);
      const markdown = await hoverText(target, refs, catalog);
      return markdown ? new vscode.Hover(new vscode.MarkdownString(markdown), new vscode.Range(document.positionAt(target.start), document.positionAt(target.end))) : undefined;
    } catch {
      return undefined;
    }
  }
}
