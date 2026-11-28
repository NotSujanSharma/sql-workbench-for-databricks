import { randomUUID } from 'node:crypto';

export type AuthMode =
  | 'azure-spn'
  | 'databricks-m2m'
  | 'vscode-microsoft'
  | 'azure-cli'
  | 'databricks-cli';

export interface ConnectionConfig {
  id: string;
  name: string;
  authMode: AuthMode;
  /** Workspace URL, for example https://adb-123.4.azuredatabricks.net. For databricks-cli it comes from the profile. */
  host: string;
  tenantId?: string;
  clientId?: string;
  profile?: string;
  /** The SQL warehouse statements run on. */
  warehouseId?: string;
  /** The warehouse's name when it was chosen, for display only. */
  warehouseName?: string;
  /** Default catalog for new SQL files; empty uses the workspace default. */
  catalog?: string;
  /** Default schema for new SQL files; empty uses the catalog's default. */
  schema?: string;
}

export const AUTH_MODE_LABELS: Record<AuthMode, string> = {
  'azure-spn': 'Azure service principal (client secret)',
  'databricks-m2m': 'Databricks service principal (OAuth secret)',
  'vscode-microsoft': 'Sign in as myself (Microsoft account in VS Code)',
  'azure-cli': 'My Azure CLI login (az login)',
  'databricks-cli': 'Databricks CLI profile',
};

/** Short labels for lists and the sidebar. */
export const AUTH_MODE_SHORT: Record<AuthMode, string> = {
  'azure-spn': 'Azure SPN',
  'databricks-m2m': 'Databricks SPN',
  'vscode-microsoft': 'Microsoft account',
  'azure-cli': 'Azure CLI',
  'databricks-cli': 'CLI profile',
};

/** Modes that need a secret in SecretStorage. */
export function modeNeedsSecret(mode: AuthMode): boolean {
  return mode === 'azure-spn' || mode === 'databricks-m2m';
}

// Minimal shapes of vscode.Memento and vscode.SecretStorage, so this module
// can be unit-tested without VS Code.
export interface StateStore {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): Thenable<void>;
}

export interface SecretStore {
  get(key: string): Thenable<string | undefined>;
  store(key: string, value: string): Thenable<void>;
  delete(key: string): Thenable<void>;
}

const STATE_KEY = 'dbsqlWorkbench.connections';

export function secretKey(connectionId: string): string {
  return `dbsqlWorkbench.secret.${connectionId}`;
}

export function normalizeHost(input: string): string {
  let value = input.trim();
  if (!value) {
    return '';
  }
  if (!/^https?:\/\//i.test(value)) {
    value = `https://${value}`;
  }
  const url = new URL(value);
  return `https://${url.host}`.toLowerCase();
}

export type NewConnection = Omit<ConnectionConfig, 'id'>;

export class ConnectionStore {
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly state: StateStore,
    private readonly secrets: SecretStore,
  ) {}

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  list(): ConnectionConfig[] {
    return this.state.get<ConnectionConfig[]>(STATE_KEY, []).map((c) => ({ ...c }));
  }

  get(id: string): ConnectionConfig | undefined {
    return this.list().find((c) => c.id === id);
  }

  findByName(name: string): ConnectionConfig | undefined {
    const wanted = name.trim().toLowerCase();
    return this.list().find((c) => c.name.toLowerCase() === wanted);
  }

  /** Returns an error message, or undefined when the name is usable. */
  validateName(name: string, exceptId?: string): string | undefined {
    const trimmed = name.trim();
    if (!trimmed) {
      return 'Enter a name.';
    }
    if (trimmed.length > 60) {
      return 'Use 60 characters or fewer.';
    }
    const clash = this.findByName(trimmed);
    if (clash && clash.id !== exceptId) {
      return `A connection named "${clash.name}" already exists.`;
    }
    return undefined;
  }

  async add(input: NewConnection, secret?: string): Promise<ConnectionConfig> {
    const error = this.validateName(input.name);
    if (error) {
      throw new Error(error);
    }
    const connection: ConnectionConfig = {
      ...input,
      id: randomUUID(),
      name: input.name.trim(),
      host: input.host ? normalizeHost(input.host) : '',
    };
    if (secret) {
      await this.secrets.store(secretKey(connection.id), secret);
    }
    await this.write([...this.list(), connection]);
    return connection;
  }

  async update(connection: ConnectionConfig, secret?: string): Promise<void> {
    const all = this.list();
    const index = all.findIndex((c) => c.id === connection.id);
    if (index < 0) {
      throw new Error(`Connection ${connection.name} no longer exists.`);
    }
    const error = this.validateName(connection.name, connection.id);
    if (error) {
      throw new Error(error);
    }
    all[index] = {
      ...connection,
      name: connection.name.trim(),
      host: connection.host ? normalizeHost(connection.host) : '',
    };
    if (secret !== undefined) {
      await this.secrets.store(secretKey(connection.id), secret);
    }
    if (!modeNeedsSecret(connection.authMode)) {
      await this.secrets.delete(secretKey(connection.id));
    }
    await this.write(all);
  }

  async delete(id: string): Promise<void> {
    await this.secrets.delete(secretKey(id));
    await this.write(this.list().filter((c) => c.id !== id));
  }

  getSecret(id: string): Thenable<string | undefined> {
    return this.secrets.get(secretKey(id));
  }

  private async write(connections: ConnectionConfig[]): Promise<void> {
    await this.state.update(STATE_KEY, connections);
    for (const listener of this.listeners) {
      listener();
    }
  }
}
