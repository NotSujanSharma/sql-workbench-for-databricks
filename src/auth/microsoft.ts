import { AuthMode } from '../connections';
import { CachedToken, jwtExpiry } from '../tokenCache';
import { lookUpUserName } from './azure';
import { AuthDeps, AuthProvider, AZURE_DATABRICKS_SCOPE, PrincipalKind, TokenOptions } from './types';

/** Mode C: the user's own Microsoft account, through VS Code's built-in Microsoft sign-in. */
export class VscodeMicrosoftAuth implements AuthProvider {
  readonly mode: AuthMode = 'vscode-microsoft';
  readonly expectedPrincipal: PrincipalKind = 'user';
  readonly summary: string;
  private readonly cache: CachedToken;
  private interactive = true;
  private userName?: string;
  private accountLabel?: string;

  constructor(
    readonly host: string,
    tenantId: string | undefined,
    private readonly deps: Pick<AuthDeps, 'getMicrosoftSession' | 'fetchFn' | 'now'>,
  ) {
    this.summary = `Microsoft account in VS Code${tenantId ? ` (tenant ${tenantId})` : ''}`;
    // VSCODE_TENANT is a special scope understood by VS Code's Microsoft sign-in.
    const scopes = [AZURE_DATABRICKS_SCOPE, ...(tenantId ? [`VSCODE_TENANT:${tenantId}`] : [])];
    this.cache = new CachedToken(
      async () => {
        const session = await deps.getMicrosoftSession(scopes, this.interactive);
        this.accountLabel = session.accountLabel;
        return { token: session.accessToken, expiresAt: jwtExpiry(session.accessToken) ?? deps.now() + 10 * 60_000 };
      },
      undefined,
      deps.now,
    );
  }

  get tokenExpiresAt(): number | undefined {
    return this.cache.expiresAt;
  }

  getDatabricksToken(options?: TokenOptions): Promise<string> {
    this.interactive = options?.interactive ?? true;
    return this.cache.get(options?.force);
  }

  async getUserName(): Promise<string> {
    if (!this.userName) {
      try {
        this.userName = await lookUpUserName(this, this.deps);
      } catch (err) {
        // The account label is normally the UPN; good enough if SCIM is unavailable.
        if (this.accountLabel?.includes('@')) {
          this.userName = this.accountLabel;
        } else {
          throw err;
        }
      }
    }
    return this.userName;
  }
}
