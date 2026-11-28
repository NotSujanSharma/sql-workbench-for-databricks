import * as vscode from 'vscode';
import { DatabricksSqlMcpServer } from './mcpServer';
import { AiContext, callTool, TOOLS } from './tools';

export const MCP_PROVIDER_ID = 'dbsqlWorkbench.mcp';
const FALLBACK_CONTEXT_KEY = 'dbsqlWorkbench.lmToolsFallback';

// The MCP provider API is newer than the VS Code version this extension supports
// (engines ^1.95), so it is typed and feature-detected here.
interface McpApi {
  lm: {
    registerMcpServerDefinitionProvider?: (
      id: string,
      provider: {
        onDidChangeMcpServerDefinitions?: vscode.Event<void>;
        provideMcpServerDefinitions(token: vscode.CancellationToken): vscode.ProviderResult<unknown[]>;
        resolveMcpServerDefinition?(server: unknown, token: vscode.CancellationToken): vscode.ProviderResult<unknown>;
      },
    ) => vscode.Disposable;
  };
  McpHttpServerDefinition?: new (label: string, uri: vscode.Uri, headers?: Record<string, string>, version?: string) => unknown;
}

export type AiMode = 'mcp' | 'language-model-tools' | 'unavailable';

export interface AiRegistration {
  mode: AiMode;
  enabled: () => boolean;
  server?: DatabricksSqlMcpServer;
}

/**
 * Registers the MCP server with VS Code so Copilot finds it without any mcp.json editing.
 * On VS Code versions without the MCP provider API, the same tools are registered as
 * Language Model Tools instead.
 */
export function registerAi(context: vscode.ExtensionContext, ctx: AiContext, enabled: () => boolean): AiRegistration {
  const api = vscode as unknown as McpApi;
  const version = String(context.extension.packageJSON.version ?? '0.0.0');

  if (typeof api.lm?.registerMcpServerDefinitionProvider === 'function' && api.McpHttpServerDefinition) {
    const Definition = api.McpHttpServerDefinition;
    const server = new DatabricksSqlMcpServer(ctx, version);
    const changed = new vscode.EventEmitter<void>();
    context.subscriptions.push(
      changed,
      api.lm.registerMcpServerDefinitionProvider(MCP_PROVIDER_ID, {
        onDidChangeMcpServerDefinitions: changed.event,
        provideMcpServerDefinitions: async () => {
          if (!enabled()) {
            return [];
          }
          const url = await server.start();
          return [new Definition('Databricks SQL', vscode.Uri.parse(url), { Authorization: `Bearer ${server.token}` }, version)];
        },
        resolveMcpServerDefinition: async (definition) => {
          if (!enabled()) {
            return undefined;
          }
          await server.start();
          return definition;
        },
      }),
      vscode.workspace.onDidChangeConfiguration(async (e) => {
        if (e.affectsConfiguration('dbsqlWorkbench.mcp.enabled')) {
          if (!enabled()) {
            await server.stop();
          }
          changed.fire();
        }
      }),
      { dispose: () => void server.stop() },
    );
    return { mode: 'mcp', enabled, server };
  }

  if (typeof vscode.lm?.registerTool === 'function') {
    for (const tool of TOOLS) {
      context.subscriptions.push(
        vscode.lm.registerTool(`dbsql_${tool.name}`, {
          invoke: async (options) => {
            if (!enabled()) {
              throw new Error('Databricks SQL AI tools are turned off (dbsqlWorkbench.mcp.enabled).');
            }
            const result = await callTool(tool.name, options.input, ctx, 'Copilot tool');
            return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(result.isError ? `Error: ${result.text}` : result.text)]);
          },
        }),
      );
    }
    const updateContext = () => vscode.commands.executeCommand('setContext', FALLBACK_CONTEXT_KEY, enabled());
    void updateContext();
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('dbsqlWorkbench.mcp.enabled')) {
          void updateContext();
        }
      }),
    );
    return { mode: 'language-model-tools', enabled };
  }

  return { mode: 'unavailable', enabled };
}
