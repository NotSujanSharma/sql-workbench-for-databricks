import * as vscode from 'vscode';
import type { AiSettings } from './ai/tools';
import type { TlsSettings } from './tls';

export const SECTION = 'dbsqlWorkbench';

export interface Settings {
  maxRows: number;
  queryTimeoutSeconds: number;
  resultsView: 'grid' | 'outputChannel';
  runWithoutSelection: 'statement' | 'file';
  codeLens: boolean;
  autocomplete: boolean;
  historyMaxEntries: number;
  databricksCliPath: string;
  tls: TlsSettings;
  mcpEnabled: boolean;
  ai: AiSettings;
}

export function readSettings(): Settings {
  const c = vscode.workspace.getConfiguration(SECTION);
  return {
    maxRows: Math.max(1, Math.min(100_000, c.get<number>('maxRows', 1000))),
    queryTimeoutSeconds: Math.max(0, c.get<number>('queryTimeoutSeconds', 0)),
    resultsView: c.get<string>('resultsView', 'grid') === 'outputChannel' ? 'outputChannel' : 'grid',
    runWithoutSelection: c.get<string>('runWithoutSelection', 'statement') === 'file' ? 'file' : 'statement',
    codeLens: c.get<boolean>('codeLens', true),
    autocomplete: c.get<boolean>('autocomplete', true),
    historyMaxEntries: Math.max(0, Math.min(5000, c.get<number>('history.maxEntries', 500))),
    databricksCliPath: c.get<string>('databricksCliPath', 'databricks') || 'databricks',
    tls: {
      caFile: c.get<string>('tls.caFile', ''),
      useSystemCertificates: c.get<boolean>('tls.useSystemCertificates', true),
    },
    mcpEnabled: c.get<boolean>('mcp.enabled', true),
    ai: {
      allowWrites: c.get<boolean>('mcp.allowWrites', false),
      allowedConnections: c.get<string[]>('mcp.allowedConnections', []),
      maxRows: Math.max(1, c.get<number>('mcp.maxRows', 200)),
      queryTimeoutSeconds: Math.max(5, c.get<number>('mcp.queryTimeoutSeconds', 120)),
      maxResultChars: Math.max(2000, c.get<number>('mcp.maxResultChars', 60000)),
    },
  };
}

export async function setAllowedConnections(names: string[]): Promise<void> {
  await vscode.workspace.getConfiguration(SECTION).update('mcp.allowedConnections', names, vscode.ConfigurationTarget.Global);
}
