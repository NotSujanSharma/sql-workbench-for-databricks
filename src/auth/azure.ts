import { AzureCliCredential, ClientSecretCredential, TokenCredential } from '@azure/identity';
import { AuthMode } from '../connections';
import { DatabricksApi } from '../databricksApi';
import { errorText } from '../errors';
import { checkHttpsTls, describeChain } from '../net';
import { registerSecret } from '../redact';
import { CachedToken } from '../tokenCache';
import { AuthDeps, AuthProvider, AZURE_DATABRICKS_SCOPE, PrincipalKind, TokenOptions } from './types';

class EntraTokenAuth {
  private readonly cache: CachedToken;

  constructor(credential: () => TokenCredential, now: () => number, explain?: (err: unknown) => Promise<void>) {
    this.cache = new CachedToken(async () => {
      let token;
      try {
        token = await credential().getToken(AZURE_DATABRICKS_SCOPE);
      } catch (err) {
        await explain?.(err);
        throw err;
      }
      if (!token) {
        throw new Error('Microsoft Entra ID returned no token for Azure Databricks.');
      }
      return { token: token.token, expiresAt: token.expiresOnTimestamp };
    }, undefined, now);
  }

  get tokenExpiresAt(): number | undefined {
    return this.cache.expiresAt;
  }

  getDatabricksToken(options?: TokenOptions): Promise<string> {
    return this.cache.get(options?.force);
  }
}

/** Mode A: Azure service principal with a client secret. */
export class AzureSpnAuth extends EntraTokenAuth implements AuthProvider {
  readonly mode: AuthMode;
  readonly expectedPrincipal: PrincipalKind = 'service-principal';
  readonly summary: string;

  constructor(
    readonly host: string,
    tenantId: string,
    private readonly clientId: string,
    clientSecret: string,
    deps: Pick<AuthDeps, 'now' | 'httpCa'>,
    mode: AuthMode = 'azure-spn',
    authorityHost?: string,
  ) {
    let credential: ClientSecretCredential | undefined;
    let builtFor: string[] | undefined;
    super(() => {
      // Rebuilt when the corporate certificate changes; the Azure SDK takes it as tlsOptions.
      const ca = deps.httpCa?.();
      if (!credential || ca !== builtFor) {
        credential = new ClientSecretCredential(tenantId, clientId, clientSecret, {
          ...(ca ? { tlsOptions: { ca: ca.join('\n') } } : {}),
          ...(authorityHost ? { authorityHost, disableInstanceDiscovery: true } : {}),
        });
        builtFor = ca;
      }
      return credential;
    }, deps.now, (err) => explainUnreachableAuthority(err, authorityHost ?? 'https://login.microsoftonline.com', deps.httpCa?.()));
    registerSecret(clientSecret);
    this.mode = mode;
    this.summary = `Azure service principal ${clientId} in tenant ${tenantId}`;
  }

  async getUserName(): Promise<string> {
    // Databricks knows service principals by their application ID.
    return this.clientId;
  }
}

/** Mode D: the user's existing `az login`. */
export class AzureCliAuth extends EntraTokenAuth implements AuthProvider {
  readonly mode: AuthMode;
  readonly expectedPrincipal: PrincipalKind = 'user';
  readonly summary: string;
  private userName?: string;

  constructor(
    readonly host: string,
    tenantId: string | undefined,
    private readonly deps: Pick<AuthDeps, 'now' | 'fetchFn'>,
    mode: AuthMode = 'azure-cli',
  ) {
    const credential = new AzureCliCredential(tenantId ? { tenantId } : {});
    super(() => credential, deps.now);
    this.mode = mode;
    this.summary = `Azure CLI login${tenantId ? ` (tenant ${tenantId})` : ''}`;
  }

  async getUserName(): Promise<string> {
    this.userName ??= await lookUpUserName(this, this.deps);
    return this.userName;
  }
}

/**
 * MSAL reports an untrusted certificate only as "endpoints_resolution_error". When that
 * happens, look at the certificate Microsoft sign-in presents, so the user gets the real cause.
 */
async function explainUnreachableAuthority(err: unknown, authority: string, ca: string[] | undefined): Promise<void> {
  if (!/endpoints_resolution_error|network_error|network request failed/i.test(errorText(err))) {
    return;
  }
  const url = new URL(authority);
  const check = await checkHttpsTls(url.hostname, Number(url.port) || 443, ca);
  if (!check.ok && check.chain.length) {
    throw Object.assign(
      new Error(`Microsoft sign-in (${url.host}) presented a certificate that is not trusted (${check.problem}): ${describeChain(check.chain)}`, { cause: err }),
      { code: check.problem },
    );
  }
}

/** A signed-in human's Databricks user name (email or UPN). */
export async function lookUpUserName(
  auth: Pick<AuthProvider, 'host' | 'getDatabricksToken'>,
  deps: Pick<AuthDeps, 'fetchFn' | 'now'>,
): Promise<string> {
  // Non-interactive: by now the caller has signed in, and background callers must never see a prompt.
  const api = new DatabricksApi(auth.host, () => auth.getDatabricksToken({ interactive: false }), deps.fetchFn);
  const me = await api.me();
  if (!me.userName) {
    throw new Error('Databricks did not return a user name for the signed-in identity.');
  }
  return me.userName;
}
