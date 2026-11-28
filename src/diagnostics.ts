import * as os from 'node:os';
import { overridingEnvVars } from './auth/databrickscfg';
import { isAzureHost } from './auth/types';
import { AUTH_MODE_LABELS, ConnectionConfig } from './connections';
import { warehouseDescription } from './databricksApi';
import { explainError } from './errors';
import { checkHttpsTls, describeChain, TlsCheck } from './net';
import { WorkspaceService } from './service';
import { executeSql } from './statements';
import { TlsSettings, trustSetup } from './tls';

const EXTRA_ENV_VARS = [
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'SSL_CERT_FILE',
  'REQUESTS_CA_BUNDLE',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
];

/** Names (never values) of environment variables that can affect sign-in or TLS. */
export function relevantEnvVars(env: NodeJS.ProcessEnv): string[] {
  const names = Object.keys(env).filter(
    (name) => /^(DATABRICKS_|ARM_|AZURE_)/i.test(name) || EXTRA_ENV_VARS.includes(name.toUpperCase()),
  );
  return [...new Set(names)].sort();
}

function minutesLeft(epochMs: number): string {
  const minutes = Math.round((epochMs - Date.now()) / 60_000);
  return minutes >= 0 ? `in ${minutes} min` : `${-minutes} min ago`;
}

const ENTRA_HOST = 'login.microsoftonline.com';

/** Prints one certificate check, with advice when the chain comes from a TLS-inspecting proxy. */
export function printTlsCheck(out: (line: string) => void, check: TlsCheck): void {
  if (check.ok) {
    out(`  ✓ ${check.target}: certificate trusted${check.chain.length ? ` (${describeChain(check.chain)})` : ''}`);
    return;
  }
  out(`  ✗ ${check.target}: ${check.problem}`);
  if (check.chain.length) {
    out(`    Certificate chain presented: ${describeChain(check.chain)}`);
    const top = check.chain[check.chain.length - 1].issuer;
    out(
      `    What to try: your network presents a certificate issued by "${top}", which is not trusted yet. ` +
        `Run "Databricks SQL: Set Up Corporate Certificate" and pick the "${top}" certificate file (.crt/.pem/.cer), ` +
        'or ask IT to install it in this computer\'s certificate store.',
    );
  }
}

/**
 * Certificate checks for a connection: the workspace, and Microsoft sign-in for Azure SPNs.
 * Returns false if any failed.
 */
export async function runCertificateChecks(connection: ConnectionConfig, deps: { out: (line: string) => void; ca: string[] | undefined }): Promise<boolean> {
  const checks: Promise<TlsCheck>[] = [];
  if (connection.host) {
    checks.push(checkHttpsTls(new URL(connection.host).hostname, Number(new URL(connection.host).port) || 443, deps.ca));
  }
  if (connection.authMode === 'azure-spn') {
    checks.push(checkHttpsTls(ENTRA_HOST, 443, deps.ca));
  }
  const results = await Promise.all(checks);
  for (const check of results) {
    printTlsCheck(deps.out, check);
  }
  return results.every((r) => r.ok);
}

export interface DiagnosticsDeps {
  service: WorkspaceService;
  out: (line: string) => void;
  env: NodeJS.ProcessEnv;
  tls: TlsSettings;
  /** Catalog and schema to run the test query in; default to the connection's. */
  catalog?: string;
  schema?: string;
}

/** Prints a step-by-step check of a connection. Never prints secrets or tokens. */
export async function runDiagnostics(connection: ConnectionConfig, deps: DiagnosticsDeps): Promise<boolean> {
  const { service, out, env } = deps;
  const catalog = deps.catalog ?? connection.catalog;
  const schema = deps.schema ?? connection.schema;
  let ok = true;
  const fail = (step: string, err: unknown) => {
    ok = false;
    const friendly = explainError(err, connection.authMode);
    out(`  ✗ ${step} failed: ${friendly.message}`);
    if (friendly.hint) {
      out(`    What to try: ${friendly.hint}`);
    }
    out(`    Details: ${friendly.detail}`);
  };

  out('');
  out(`=== Databricks SQL diagnostics for "${connection.name}" (${new Date().toLocaleString()}) ===`);
  out(`Sign-in mode:      ${AUTH_MODE_LABELS[connection.authMode]}`);
  if (connection.authMode === 'databricks-cli') {
    out(`Profile:           ${connection.profile ?? '(none)'}`);
  }
  out(`Databricks host:   ${connection.host || '(from profile)'}`);
  out(`SQL warehouse:     ${connection.warehouseName ? `${connection.warehouseName} (ID ${connection.warehouseId})` : (connection.warehouseId ?? '(not chosen)')}`);
  out(`Catalog / schema:  ${catalog ?? '(workspace default)'} / ${schema ?? '(default)'}`);
  out(`VS Code platform:  ${os.platform()} ${os.release()}, Node ${process.versions.node}`);

  const envNames = relevantEnvVars(env);
  out(`Environment variables that can affect sign-in or TLS (names only): ${envNames.length ? envNames.join(', ') : 'none'}`);
  const overrides = overridingEnvVars(env);
  if (overrides.length && connection.authMode === 'databricks-cli') {
    out(`  ! ${overrides.join(', ')} can override the Databricks CLI profile. Unset them if the identity below is not what you expect.`);
  }
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    out('  ! NODE_TLS_REJECT_UNAUTHORIZED=0 turns off certificate checks for HTTPS calls in this VS Code window.');
  }
  if (connection.host && ['azure-spn', 'vscode-microsoft', 'azure-cli'].includes(connection.authMode) && !isAzureHost(connection.host)) {
    out('  ! This sign-in mode uses Microsoft Entra ID, which only works with Azure Databricks workspaces (*.azuredatabricks.net).');
  }

  out('');
  out('1. Certificates');
  let ca: string[] | undefined;
  try {
    const setup = trustSetup(deps.tls, env, os.homedir());
    ca = setup.ca;
    for (const note of setup.notes) {
      out(`  · ${note}`);
    }
  } catch (err) {
    fail('Certificate setup', err);
    return false;
  }
  if (!(await runCertificateChecks(connection, { out, ca }))) {
    ok = false;
  }

  out('');
  out('2. Sign in to Databricks');
  try {
    const signIn = await service.signIn(connection, true, true);
    out(`  ✓ Method: ${signIn.auth.summary}`);
    out(`  ✓ Workspace: ${signIn.auth.host}`);
    if (signIn.identity) {
      out(`  ✓ Signed in as: ${signIn.identity.userName}${signIn.identity.displayName ? ` (${signIn.identity.displayName})` : ''} — ${signIn.identity.isServicePrincipal ? 'service principal' : 'user'}`);
    } else {
      out('  ? Could not look up the signed-in identity (SCIM Me).');
    }
    if (signIn.warning) {
      ok = false;
      out(`  !!! ${signIn.warning}`);
    }
    if (signIn.auth.tokenExpiresAt) {
      out(`  ✓ Databricks token expires ${minutesLeft(signIn.auth.tokenExpiresAt)}`);
    }
  } catch (err) {
    fail('Sign-in', err);
    return false;
  }

  out('');
  out('3. Unity Catalog');
  let api;
  try {
    api = await service.api(connection);
    const catalogs = await api.listCatalogs();
    out(`  ✓ ${catalogs.length} catalog${catalogs.length === 1 ? '' : 's'} visible${catalogs.length ? `: ${catalogs.slice(0, 10).map((c) => c.name).join(', ')}${catalogs.length > 10 ? ', …' : ''}` : ''}`);
  } catch (err) {
    fail('Listing catalogs', err);
  }

  out('');
  out('4. SQL warehouse');
  if (!connection.warehouseId || !api) {
    ok = false;
    out('  ✗ No SQL warehouse chosen. Run "Databricks SQL: Choose Warehouse".');
  } else {
    try {
      const warehouse = await api.getWarehouse(connection.warehouseId);
      out(`  ✓ ${warehouse.name}: ${warehouseDescription(warehouse)}`);
      if (warehouse.state !== 'RUNNING') {
        out('  · It is not running, so no test query is sent (that would start it). It starts by itself when you run a query.');
      } else {
        out('');
        out('5. Run SELECT current_user(), current_catalog(), current_schema()');
        const result = await executeSql(api, 'SELECT current_user() AS user, current_catalog() AS catalog, current_schema() AS schema', {
          warehouseId: warehouse.id,
          catalog,
          schema,
          maxRows: 1,
          timeoutSeconds: 120,
        });
        const [user, currentCatalog, currentSchema] = (result.rows[0] ?? []) as string[];
        out(`  ✓ current_user: ${user}`);
        out(`  ✓ current catalog and schema: ${currentCatalog}.${currentSchema}`);
      }
    } catch (err) {
      fail('SQL warehouse', err);
    }
  }

  out('');
  out(ok ? '=== All checks passed ===' : '=== Some checks failed; see above ===');
  return ok;
}
