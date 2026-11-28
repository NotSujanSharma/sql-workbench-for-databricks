import { AUTH_MODE_LABELS, ConnectionConfig } from '../connections';
import { AzureCliAuth, AzureSpnAuth } from './azure';
import { createProfileAuth } from './databricksCli';
import { DatabricksM2mAuth } from './databricksM2m';
import { VscodeMicrosoftAuth } from './microsoft';
import { AuthDeps, AuthProvider } from './types';

export class MissingSettingError extends Error {
  constructor(connection: ConnectionConfig, field: string) {
    super(`Connection "${connection.name}" (${AUTH_MODE_LABELS[connection.authMode]}) is missing its ${field}. Run "Databricks SQL: Edit Connection".`);
    this.name = 'MissingSettingError';
  }
}

function need<T>(connection: ConnectionConfig, value: T | undefined, field: string): T {
  if (value === undefined || value === null || value === '') {
    throw new MissingSettingError(connection, field);
  }
  return value;
}

export async function createAuthProvider(
  connection: ConnectionConfig,
  secret: string | undefined,
  deps: AuthDeps,
): Promise<AuthProvider> {
  switch (connection.authMode) {
    case 'azure-spn':
      return new AzureSpnAuth(
        need(connection, connection.host, 'workspace host'),
        need(connection, connection.tenantId, 'tenant ID'),
        need(connection, connection.clientId, 'client ID'),
        need(connection, secret, 'client secret'),
        deps,
      );
    case 'databricks-m2m':
      return new DatabricksM2mAuth(
        need(connection, connection.host, 'workspace host'),
        need(connection, connection.clientId, 'client ID'),
        need(connection, secret, 'OAuth secret'),
        deps,
      );
    case 'vscode-microsoft':
      return new VscodeMicrosoftAuth(need(connection, connection.host, 'workspace host'), connection.tenantId, deps);
    case 'azure-cli':
      return new AzureCliAuth(need(connection, connection.host, 'workspace host'), connection.tenantId, deps);
    case 'databricks-cli':
      return createProfileAuth(need(connection, connection.profile, 'Databricks CLI profile'), deps);
  }
}
