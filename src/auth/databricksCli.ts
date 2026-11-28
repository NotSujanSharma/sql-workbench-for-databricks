import { AuthMode, normalizeHost } from '../connections';
import { redact, registerSecret } from '../redact';
import { CachedToken, jwtExpiry, parseTimestamp } from '../tokenCache';
import { AzureCliAuth, AzureSpnAuth, lookUpUserName } from './azure';
import { DatabricksM2mAuth } from './databricksM2m';
import { DatabricksProfile, profileAuthKind, readProfiles } from './databrickscfg';
import { AuthDeps, AuthProvider, PrincipalKind, TokenOptions } from './types';

export class CliError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'CliError';
  }
}

/** Parses the JSON printed by `databricks auth token`. */
export function parseCliToken(stdout: string, now: number): { token: string; expiresAt: number } {
  let json: { access_token?: string; expiry?: string };
  try {
    json = JSON.parse(stdout);
  } catch {
    throw new CliError(`The Databricks CLI did not print JSON: ${redact(stdout.slice(0, 300))}`);
  }
  if (!json.access_token) {
    throw new CliError('The Databricks CLI output has no access_token.');
  }
  return {
    token: json.access_token,
    expiresAt: parseTimestamp(json.expiry) ?? jwtExpiry(json.access_token) ?? now + 10 * 60_000,
  };
}

/** Gets tokens by running `databricks auth token -p <profile>`. */
class CliTokenAuth implements AuthProvider {
  readonly mode: AuthMode = 'databricks-cli';
  readonly expectedPrincipal: PrincipalKind = 'user';
  readonly summary: string;
  private readonly cache: CachedToken;
  private userName?: string;

  constructor(
    readonly host: string,
    profile: DatabricksProfile,
    private readonly deps: AuthDeps,
  ) {
    this.summary = `token from \`databricks auth token -p ${profile.name}\``;
    const env = { ...deps.env, DATABRICKS_CONFIG_FILE: profile.file };
    this.cache = new CachedToken(
      async () => {
        let result;
        try {
          result = await deps.runCli(deps.databricksCliPath, ['auth', 'token', '-p', profile.name], env);
        } catch (err) {
          const e = err as NodeJS.ErrnoException & { stderr?: string };
          if (e.code === 'ENOENT') {
            throw new CliError(
              `The Databricks CLI was not found at "${deps.databricksCliPath}". Install it, or set dbsqlWorkbench.databricksCliPath.`,
              'ENOENT',
            );
          }
          const stderr = (e.stderr ?? '').trim();
          throw new CliError(redact(`databricks auth token -p ${profile.name} failed: ${stderr || e.message}`));
        }
        return parseCliToken(result.stdout, deps.now());
      },
      undefined,
      deps.now,
    );
  }

  get tokenExpiresAt(): number | undefined {
    return this.cache.expiresAt;
  }

  getDatabricksToken(options?: TokenOptions): Promise<string> {
    return this.cache.get(options?.force);
  }

  async getUserName(): Promise<string> {
    this.userName ??= await lookUpUserName(this, this.deps);
    return this.userName;
  }
}

/** A personal access token stored in the profile. */
class PatAuth implements AuthProvider {
  readonly mode: AuthMode = 'databricks-cli';
  readonly expectedPrincipal: PrincipalKind = 'unknown';
  readonly summary = 'personal access token from the profile';
  private userName?: string;

  constructor(
    readonly host: string,
    private readonly token: string,
    private readonly deps: AuthDeps,
  ) {
    registerSecret(token);
  }

  async getDatabricksToken(): Promise<string> {
    return this.token;
  }

  async getUserName(): Promise<string> {
    this.userName ??= await lookUpUserName(this, this.deps);
    return this.userName;
  }
}

/** Mode E wrapper, so diagnostics always say which profile was used and how. */
class ProfileAuth implements AuthProvider {
  readonly mode: AuthMode = 'databricks-cli';

  constructor(
    private readonly profile: DatabricksProfile,
    private readonly inner: AuthProvider,
  ) {}

  get host(): string {
    return this.inner.host;
  }

  get expectedPrincipal(): PrincipalKind {
    return this.inner.expectedPrincipal;
  }

  get summary(): string {
    return `Databricks CLI profile "${this.profile.name}" (${this.profile.file}): ${this.inner.summary}`;
  }

  get tokenExpiresAt(): number | undefined {
    return this.inner.tokenExpiresAt;
  }

  getDatabricksToken(options?: TokenOptions): Promise<string> {
    return this.inner.getDatabricksToken(options);
  }

  getUserName(): Promise<string> {
    return this.inner.getUserName();
  }
}

/**
 * Mode E. Profiles that carry service principal credentials, a PAT or auth_type=azure-cli
 * are signed in directly, so a profile meant for an SPN cannot quietly fall back to
 * someone's personal login. Everything else (usually `databricks auth login`) goes
 * through `databricks auth token`.
 */
export async function createProfileAuth(profileName: string, deps: AuthDeps): Promise<AuthProvider> {
  const profiles = await readProfiles(deps.env, deps.homeDir);
  const profile = profiles.find((p) => p.name === profileName);
  if (!profile) {
    throw new CliError(
      `Profile "${profileName}" was not found in ${profiles.length ? [...new Set(profiles.map((p) => p.file))].join(' or ') : '~/.databrickscfg'}.`,
    );
  }
  const v = profile.values;
  if (!v.host) {
    throw new CliError(`Profile "${profileName}" has no host.`);
  }
  const host = normalizeHost(v.host);
  let inner: AuthProvider;
  switch (profileAuthKind(v)) {
    case 'azure-client-secret':
      inner = new AzureSpnAuth(host, v.azure_tenant_id, v.azure_client_id, v.azure_client_secret, deps, 'databricks-cli');
      break;
    case 'oauth-m2m':
      inner = new DatabricksM2mAuth(host, v.client_id, v.client_secret, deps, 'databricks-cli');
      break;
    case 'azure-cli':
      inner = new AzureCliAuth(host, v.azure_tenant_id, deps, 'databricks-cli');
      break;
    case 'pat':
      inner = new PatAuth(host, v.token, deps);
      break;
    default:
      inner = new CliTokenAuth(host, profile, deps);
  }
  return new ProfileAuth(profile, inner);
}
