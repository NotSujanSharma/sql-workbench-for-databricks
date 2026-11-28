import { AuthMode } from '../connections';
import { redact, registerSecret } from '../redact';
import { CachedToken } from '../tokenCache';
import { AuthDeps, AuthProvider, PrincipalKind, TokenOptions } from './types';

export class OAuthError extends Error {
  constructor(
    message: string,
    readonly errorCode: string | undefined,
    readonly status: number,
  ) {
    super(message);
    this.name = 'OAuthError';
  }
}

/** Mode B: Databricks service principal with a Databricks-generated OAuth secret (client credentials, M2M). */
export class DatabricksM2mAuth implements AuthProvider {
  readonly mode: AuthMode;
  readonly expectedPrincipal: PrincipalKind = 'service-principal';
  readonly summary: string;
  private readonly cache: CachedToken;

  constructor(
    readonly host: string,
    private readonly clientId: string,
    clientSecret: string,
    deps: Pick<AuthDeps, 'fetchFn' | 'now'>,
    mode: AuthMode = 'databricks-m2m',
  ) {
    registerSecret(clientSecret);
    this.mode = mode;
    this.summary = `Databricks service principal ${clientId} (OAuth M2M)`;
    this.cache = new CachedToken(
      async () => {
        const response = await deps.fetchFn(new URL('/oidc/v1/token', host), {
          method: 'POST',
          headers: {
            Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'all-apis' }).toString(),
          signal: AbortSignal.timeout(30_000),
        });
        const text = await response.text();
        let json: { access_token?: string; expires_in?: number; error?: string; error_description?: string } = {};
        try {
          json = JSON.parse(text);
        } catch {
          // Reported below.
        }
        if (!response.ok || !json.access_token) {
          const detail = json.error_description ?? json.error ?? text.slice(0, 300);
          throw new OAuthError(
            redact(`Databricks OAuth token request failed (HTTP ${response.status}${json.error ? ` ${json.error}` : ''}): ${detail}`),
            json.error,
            response.status,
          );
        }
        return { token: json.access_token, expiresAt: deps.now() + (json.expires_in ?? 3600) * 1000 };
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
    return this.clientId;
  }
}
