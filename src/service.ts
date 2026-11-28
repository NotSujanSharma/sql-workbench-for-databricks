import * as os from 'node:os';
import { createAuthProvider } from './auth';
import { AuthDeps, AuthProvider } from './auth/types';
import { ConnectionConfig, ConnectionStore, modeNeedsSecret } from './connections';
import { DatabricksApi, FetchFn, Identity } from './databricksApi';
import { errorText } from './errors';
import { createHttpsFetch } from './net';
import { sharedTrust, TlsSettings } from './tls';

export interface ServiceSettings {
  tls: TlsSettings;
  databricksCliPath: string;
}

export interface ServiceDeps {
  store: ConnectionStore;
  settings: () => ServiceSettings;
  getMicrosoftSession: AuthDeps['getMicrosoftSession'];
  runCli: AuthDeps['runCli'];
  log: (line: string) => void;
  fetchFn?: FetchFn;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  now?: () => number;
}

interface Runtime {
  key: string;
  connection: ConnectionConfig;
  auth: AuthProvider;
  api: DatabricksApi;
  identity?: Identity;
  username?: string;
}

export interface SignInResult {
  auth: AuthProvider;
  identity?: Identity;
  username: string;
  /** Set when the identity does not look like what the connection is meant to sign in as. */
  warning?: string;
}

export interface RuntimeInfo {
  authSummary: string;
  expectedPrincipal: string;
  host: string;
  identity?: Identity;
  username?: string;
  databricksTokenExpiresAt?: number;
}

/** Compares who we actually signed in as with what the connection expects. */
export function identityWarning(auth: AuthProvider, connection: ConnectionConfig, identity: Identity): string | undefined {
  if (auth.expectedPrincipal === 'service-principal') {
    if (!identity.isServicePrincipal) {
      return (
        `Signed in as "${identity.userName}", which looks like a person, but this connection is set up for a service principal. ` +
        'Something fell back to a personal login (for example azure-cli auth or an environment variable).'
      );
    }
    const clientId = connection.authMode === 'databricks-cli' ? undefined : connection.clientId;
    if (clientId && identity.userName.toLowerCase() !== clientId.toLowerCase()) {
      return `Signed in as service principal "${identity.userName}", but this connection's client ID is "${clientId}".`;
    }
  }
  if (auth.expectedPrincipal === 'user' && identity.isServicePrincipal) {
    return `Signed in as service principal "${identity.userName}", but this connection is meant to sign in as you.`;
  }
  return undefined;
}

/** Holds sign-in state and a REST client for each saved connection. */
export class WorkspaceService {
  private readonly runtimes = new Map<string, Runtime>();
  /** Secrets typed into the connection form before the connection is saved. */
  private readonly draftSecrets = new Map<string, string>();
  private readonly env: NodeJS.ProcessEnv;
  private readonly homeDir: string;
  private readonly now: () => number;
  private readonly fetchFn: FetchFn;

  constructor(private readonly deps: ServiceDeps) {
    this.env = deps.env ?? process.env;
    this.homeDir = deps.homeDir ?? os.homedir();
    this.now = deps.now ?? Date.now;
    this.fetchFn = deps.fetchFn ?? createHttpsFetch(() => this.httpCa());
  }

  /** CA certificates for HTTPS: built-in roots plus the corporate certificate and the OS store, when configured. */
  httpCa(): string[] | undefined {
    return sharedTrust.get(this.deps.settings().tls, this.env, this.homeDir).ca;
  }

  private async runtime(connection: ConnectionConfig): Promise<Runtime> {
    const key = JSON.stringify(connection);
    const existing = this.runtimes.get(connection.id);
    if (existing && existing.key === key) {
      return existing;
    }
    if (existing && sameAuth(existing.connection, connection)) {
      // Only the warehouse, catalog or schema changed: keep the sign-in and its cached token.
      const updated = { ...existing, key, connection };
      this.runtimes.set(connection.id, updated);
      return updated;
    }
    const secret = modeNeedsSecret(connection.authMode)
      ? (this.draftSecrets.get(connection.id) ?? (await this.deps.store.getSecret(connection.id)))
      : undefined;
    const auth = await createAuthProvider(connection, secret, {
      fetchFn: this.fetchFn,
      now: this.now,
      getMicrosoftSession: this.deps.getMicrosoftSession,
      runCli: this.deps.runCli,
      databricksCliPath: this.deps.settings().databricksCliPath,
      env: this.env,
      homeDir: this.homeDir,
      httpCa: () => this.httpCa(),
    });
    // Background API calls never open a sign-in prompt; signIn() does that up front.
    const api = new DatabricksApi(auth.host, () => auth.getDatabricksToken({ interactive: false }), this.fetchFn);
    const runtime: Runtime = { key, connection, auth, api };
    this.runtimes.set(connection.id, runtime);
    return runtime;
  }

  /** The Databricks REST client for a connection. Calls fail (without prompting) until signIn() succeeded once. */
  async api(connection: ConnectionConfig): Promise<DatabricksApi> {
    return (await this.runtime(connection)).api;
  }

  /** True when the connection has signed in during this VS Code session, with its current sign-in settings. */
  isSignedIn(connectionId: string): boolean {
    const rt = this.runtimes.get(connectionId);
    const current = this.deps.store.get(connectionId);
    return !!rt?.username && (!current || sameAuth(rt.connection, current));
  }

  /** Gets a Databricks token, then asks Databricks who it belongs to. */
  async signIn(connection: ConnectionConfig, interactive = true, force = false): Promise<SignInResult> {
    const rt = await this.runtime(connection);
    await rt.auth.getDatabricksToken({ interactive, force });
    let identityError: unknown;
    if (!rt.identity || force) {
      try {
        rt.identity = await rt.api.me();
      } catch (err) {
        identityError = err;
        this.deps.log(`Could not look up the signed-in identity (SCIM Me): ${errorText(err)}`);
      }
    }
    try {
      rt.username = rt.identity?.userName || rt.username || (await rt.auth.getUserName());
    } catch (err) {
      // For personal logins the user name comes from SCIM, so its error is the useful one.
      throw identityError ?? err;
    }
    const warning = rt.identity ? identityWarning(rt.auth, connection, rt.identity) : undefined;
    return { auth: rt.auth, identity: rt.identity, username: rt.username, warning };
  }

  info(connectionId: string): RuntimeInfo | undefined {
    const rt = this.runtimes.get(connectionId);
    if (!rt) {
      return undefined;
    }
    return {
      authSummary: rt.auth.summary,
      expectedPrincipal: rt.auth.expectedPrincipal,
      host: rt.auth.host,
      identity: rt.identity,
      username: rt.username,
      databricksTokenExpiresAt: rt.auth.tokenExpiresAt,
    };
  }

  /** Lets the connection form sign in with a connection that is not saved yet. */
  setDraftSecret(draftId: string, secret: string | undefined): void {
    this.runtimes.delete(draftId);
    if (secret === undefined) {
      this.draftSecrets.delete(draftId);
    } else {
      this.draftSecrets.set(draftId, secret);
    }
  }

  async discardDraft(draftId: string): Promise<void> {
    this.draftSecrets.delete(draftId);
    await this.forget(draftId);
  }

  /** Drop sign-in state (tokens, identity) for a connection. */
  async forget(connectionId: string): Promise<void> {
    this.runtimes.delete(connectionId);
  }

  async dispose(): Promise<void> {
    this.runtimes.clear();
  }
}

/** True when two versions of a connection sign in the same way (warehouse, catalog and schema may differ). */
function sameAuth(a: ConnectionConfig, b: ConnectionConfig): boolean {
  return (
    a.authMode === b.authMode &&
    a.host === b.host &&
    a.tenantId === b.tenantId &&
    a.clientId === b.clientId &&
    a.profile === b.profile
  );
}
