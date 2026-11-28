import * as vscode from 'vscode';
import { redact } from './redact';

/** The "Databricks SQL" output channel. Everything written here goes through redact(). */
export class Log implements vscode.Disposable {
  private readonly channel = vscode.window.createOutputChannel('Databricks SQL');

  line(text = ''): void {
    this.channel.appendLine(redact(text));
  }

  info(text: string): void {
    this.line(`[${new Date().toLocaleTimeString()}] ${text}`);
  }

  show(preserveFocus = true): void {
    this.channel.show(preserveFocus);
  }

  dispose(): void {
    this.channel.dispose();
  }
}
