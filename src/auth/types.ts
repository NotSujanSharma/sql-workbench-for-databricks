import type { AuthMode } from '../connections';
import type { FetchFn } from '../databricksApi';

/** Application ID of the Azure Databricks resource in Microsoft Entra ID. */
export const AZURE_DATABRICKS_APP_ID = '2ff814a6-3304-4ab8-85cb-cd0e6f879c1d';
export const AZURE_DATABRICKS_SCOPE = `${AZURE_DATABRICKS_APP_ID}/.default`;

export type PrincipalKind = 'service-principal' | 'user' | 'unknown';

export interface TokenOptions {
  /** False for background callers (AI tools): never open a sign-in prompt. */
  interactive?: boolean;
  /** Skip any cached token. */
  force?: boolean;
}

/** Every sign-in mode ends in a Databricks access token and the user name it belongs to. */
export interface AuthProvider {
  readonly mode: AuthMode;
  /** Workspace URL the token is for. */
  readonly host: string;
  /** Who this mode is supposed to sign in as, used to spot silent fallbacks. */
  readonly expectedPrincipal: PrincipalKind;
  /** One line for diagnostics, without secrets. */
  readonly summary: string;
  getDatabricksToken(options?: TokenOptions): Promise<string>;
  /** The workspace user name (the application ID for a service principal). */
  getUserName(): Promise<string>;
  /** Token expiry when known (epoch ms). */
  readonly tokenExpiresAt?: number;
}

export interface MicrosoftSession {
  accessToken: string;
  accountLabel: string;
}

export interface CliResult {
  stdout: string;
  stderr: string;
}

export interface AuthDeps {
  fetchFn: FetchFn;
  now: () => number;
  /** VS Code's Microsoft sign-in. Injected so auth modules do not depend on the vscode module. */
  getMicrosoftSession: (scopes: string[], interactive: boolean) => Promise<MicrosoftSession>;
  runCli: (file: string, args: string[], env: NodeJS.ProcessEnv) => Promise<CliResult>;
  databricksCliPath: string;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  /** Extra CA certificates (corporate root) for HTTPS calls that do not go through fetchFn. */
  httpCa?: () => string[] | undefined;
}

export function isAzureHost(host: string): boolean {
  return /\.azuredatabricks\.net$/i.test(new URL(host).hostname);
}
