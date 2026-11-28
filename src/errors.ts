import type { AuthMode } from './connections';
import { DatabricksApiError } from './databricksApi';
import { redact } from './redact';

export type ErrorKind =
  | 'cancelled'
  | 'consent'
  | 'bad-secret'
  | 'auth'
  | 'cli'
  | 'sql'
  | 'warehouse'
  | 'tls'
  | 'network'
  | 'not-found'
  | 'permission'
  | 'config'
  | 'other';

export interface FriendlyError {
  kind: ErrorKind;
  /** Plain-language summary. */
  message: string;
  /** What to try next. */
  hint?: string;
  /** The original error text, with secrets removed. */
  detail: string;
}

const TLS_CODES = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_UNTRUSTED',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);
const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN']);
const NET_CODES = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'EPIPE']);

const TLS_HINT =
  'This usually means your company network inspects TLS traffic with its own root certificate. ' +
  'Run "Databricks SQL: Set Up Corporate Certificate" and pick that certificate file (the .crt/.pem/.cer your scripts use; it is saved as dbsqlWorkbench.tls.caFile), ' +
  'or use the certificates installed on this computer. "Databricks SQL: Show Diagnostics" shows which certificate each server presents.';

/** Error codes found on an error and its causes. */
export function errorCodes(err: unknown): string[] {
  const codes: string[] = [];
  let current: unknown = err;
  for (let depth = 0; current && depth < 5; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') {
      codes.push(code);
    }
    current = (current as { cause?: unknown }).cause;
  }
  return codes;
}

/** All the text of an error, including its causes, with secrets removed. */
export function errorText(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  for (let depth = 0; current && depth < 5; depth++) {
    if (current instanceof Error || typeof current === 'object') {
      const e = current as { message?: string; detail?: string; hint?: string; errorResponse?: { errorDescription?: string } };
      if (e.message) {
        parts.push(e.message);
      }
      if (e.errorResponse?.errorDescription && !e.message?.includes(e.errorResponse.errorDescription)) {
        parts.push(e.errorResponse.errorDescription);
      }
      if (e.detail) {
        parts.push(`Detail: ${e.detail}`);
      }
    } else {
      parts.push(String(current));
    }
    current = (current as { cause?: unknown }).cause;
  }
  return redact([...new Set(parts)].join(' | ') || 'Unknown error');
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/)[0];
  return line.length > 400 ? `${line.slice(0, 400)}…` : line;
}

/** Turns common sign-in, network, warehouse and permission errors into plain-language messages with a next step. */
export function explainError(err: unknown, mode?: AuthMode): FriendlyError {
  const detail = errorText(err);
  const codes = errorCodes(err);
  const has = (re: RegExp) => re.test(detail);
  const make = (kind: ErrorKind, message: string, hint?: string): FriendlyError => ({ kind, message, hint, detail });

  if ((has(/User did not consent to login/i) || (mode === 'vscode-microsoft' && has(/\bcancel(l)?ed\b/i))) && !has(/AADSTS/)) {
    return make('cancelled', 'Sign-in was cancelled.');
  }

  if (has(/AADSTS65001|AADSTS90094|AADSTS90008|AADSTS65004|admin consent|admin approval|consent_required|need admin/i)) {
    return make(
      'consent',
      'Your organization requires an admin to approve this sign-in for Azure Databricks.',
      mode === 'vscode-microsoft'
        ? 'Use "My Azure CLI login" instead: run "az login" in a terminal, then edit this connection and switch its sign-in mode.'
        : 'Ask your tenant admin for consent, or use a different sign-in mode.',
    );
  }

  if (has(/AADSTS53003|AADSTS53000|AADSTS50076|AADSTS50079|conditional access/i)) {
    return make(
      'auth',
      'Sign-in was blocked by your organization\'s Conditional Access policy (for example device or MFA rules).',
      mode === 'vscode-microsoft' ? 'Try "My Azure CLI login" instead, or ask IT which sign-in method is allowed.' : 'Ask IT which sign-in method is allowed.',
    );
  }

  if (has(/AADSTS7000222/)) {
    return make('bad-secret', 'The Azure client secret has expired.', 'Create a new client secret for the app registration, then run "Databricks SQL: Edit Connection" to save it.');
  }

  if (has(/AADSTS7000215|AADSTS7000216|invalid_client|invalid client secret/i)) {
    let hint = 'Check that you copied the secret value (not the secret ID) and that it belongs to this client ID.';
    if (mode === 'azure-spn') {
      hint +=
        ' If this is a secret generated in Databricks (it usually starts with "dose"), switch this connection to "Databricks service principal (OAuth secret)".';
    } else if (mode === 'databricks-m2m') {
      hint +=
        ' If this is an Azure (Microsoft Entra ID) client secret from the Azure portal, switch this connection to "Azure service principal (client secret)".';
    }
    return make('bad-secret', 'The client secret was rejected.', hint);
  }

  if (has(/AADSTS700016/)) {
    return make('auth', 'Microsoft Entra ID does not know this client ID in this tenant.', 'Check the client (application) ID and the tenant ID.');
  }

  if (has(/AADSTS90002|AADSTS900023|AADSTS90013/)) {
    return make('auth', 'The tenant was not found.', 'Check the tenant ID (a GUID, or a domain such as contoso.onmicrosoft.com).');
  }

  if (has(/Azure CLI could not be found|'az' is not recognized|az: command not found/i)) {
    return make('cli', 'The Azure CLI is not installed or not on the PATH.', 'Install the Azure CLI, run "az login", then restart VS Code.');
  }

  if (has(/az login|AADSTS70043|AADSTS700082|AADSTS50173/i)) {
    return make('cli', 'Your Azure CLI login is missing or has expired.', 'Run "az login" (add --tenant <tenant-id> if you have several tenants) in a terminal, then try again.');
  }

  if (codes.includes('ENOENT') && has(/Databricks CLI/)) {
    return make('cli', firstLine(detail), 'Install the Databricks CLI (https://docs.databricks.com/dev-tools/cli/install.html) or set "dbsqlWorkbench.databricksCliPath".');
  }

  if (has(/databricks auth (token|login)/) && has(/invalid_grant|refresh token|re-?authenticate|auth login|cannot (load|find)|token cache/i)) {
    return make('cli', 'Your Databricks CLI login for this profile is missing or has expired.', 'Run "databricks auth login -p <profile>" in a terminal, then try again.');
  }

  if (err instanceof Error && err.name === 'SqlError') {
    return make('sql', firstLine(err.message));
  }

  // The CLIs make their own HTTPS calls, so this extension's certificate setting does not reach them.
  if (has(/CERTIFICATE_VERIFY_FAILED|SSLCertVerificationError|SSLError/)) {
    return make(
      'tls',
      'The Azure CLI could not verify a TLS certificate.',
      'The Azure CLI makes its own HTTPS calls. Set the REQUESTS_CA_BUNDLE environment variable to a CA bundle that includes your corporate certificate (as you would for your scripts), restart VS Code, and check that "az account get-access-token" works in a terminal.',
    );
  }
  if (has(/x509: certificate (signed by unknown authority|is not trusted)/)) {
    return make(
      'tls',
      'The Databricks CLI could not verify a TLS certificate.',
      'The Databricks CLI makes its own HTTPS calls. Ask IT to install the corporate certificate in this computer\'s certificate store (Windows, macOS), or set SSL_CERT_FILE to a bundle that includes it (Linux), then restart VS Code.',
    );
  }

  if (
    codes.some((c) => TLS_CODES.has(c)) ||
    has(/self[- ]signed certificate|unable to verify the first certificate|unable to get local issuer certificate|certificate has expired|certificate that is not trusted/i)
  ) {
    return make('tls', 'The server\'s TLS certificate could not be verified.', TLS_HINT);
  }

  if (has(/endpoints_resolution_error/)) {
    return make(
      'network',
      'Could not reach Microsoft sign-in (login.microsoftonline.com).',
      'Check your network and VS Code\'s proxy setting (http.proxy). If your company inspects TLS, run "Databricks SQL: Set Up Corporate Certificate". "Databricks SQL: Show Diagnostics" shows the certificate Microsoft sign-in presents.',
    );
  }

  if (codes.some((c) => DNS_CODES.has(c))) {
    return make('network', 'The host name could not be found.', 'Check the workspace URL for typos, and check that you are on the company network or VPN.');
  }

  if (codes.some((c) => NET_CODES.has(c)) || has(/Connection terminated|timeout expired|connect ETIMEDOUT|fetch failed|socket hang up/i)) {
    return make(
      'network',
      'Could not reach the server.',
      'Check your VPN or network, and VS Code\'s proxy setting (http.proxy). Workspaces with private link are only reachable from the private network.',
    );
  }

  if (err instanceof DatabricksApiError) {
    if (err.status === 401) {
      const azureModes: AuthMode[] = ['azure-spn', 'vscode-microsoft', 'azure-cli'];
      return make(
        'auth',
        'Databricks rejected the access token.',
        mode && azureModes.includes(mode)
          ? 'Check the workspace host. Azure sign-in modes only work with Azure Databricks. For a service principal, make sure it has been added to this workspace.'
          : 'Make sure this identity has been added to the workspace and the host is right.',
      );
    }
    const onWarehouse = /\/sql\/(warehouses|statements)/.test(err.path);
    const inCatalog = err.path.includes('/unity-catalog/');
    if (err.status === 403) {
      return make(
        'permission',
        'This identity is not allowed to do that in Databricks.',
        onWarehouse
          ? 'Running SQL needs CAN USE permission on the SQL warehouse. Ask a workspace admin, or choose another warehouse.'
          : inCatalog
            ? 'Browsing Unity Catalog needs USE CATALOG and USE SCHEMA (and SELECT or BROWSE on the tables). Ask the catalog owner.'
            : 'Ask a workspace admin for access.',
      );
    }
    if (err.status === 404) {
      return make(
        'not-found',
        onWarehouse ? 'Databricks could not find that SQL warehouse.' : 'Databricks could not find that resource.',
        onWarehouse
          ? 'It may have been deleted, or this identity cannot see it. Choose another warehouse ("Databricks SQL: Choose Warehouse").'
          : 'Check the name, and that it is in this workspace.',
      );
    }
    if (err.status === 400 && onWarehouse && /warehouse/i.test(err.message)) {
      return make('warehouse', firstLine(err.message.replace(/^Databricks API [^:]+: /, '')), 'Check the connection\'s SQL warehouse ("Databricks SQL: Choose Warehouse").');
    }
  }

  if (err instanceof Error && err.name === 'CertificateFileError') {
    return make('config', err.message, 'Run "Databricks SQL: Set Up Corporate Certificate" to pick the certificate file again.');
  }

  if (err instanceof Error && err.name === 'MissingSettingError') {
    return make('config', err.message);
  }

  return make('other', firstLine(detail));
}

/** "message — hint" for notifications. */
export function formatFriendly(friendly: FriendlyError): string {
  return friendly.hint ? `${friendly.message} ${friendly.hint}` : friendly.message;
}
