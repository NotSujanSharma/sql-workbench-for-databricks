import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabricksApiError } from '../src/databricksApi';
import { explainError } from '../src/errors';
import { SqlError } from '../src/statements';
import { fakeJwt } from './helpers';

test('AADSTS7000215 in Mode A suggests the Databricks OAuth mode', () => {
  const err = new Error('AADSTS7000215: Invalid client secret provided. Ensure the secret being sent in the request is the client secret value.');
  const f = explainError(err, 'azure-spn');
  assert.equal(f.kind, 'bad-secret');
  assert.match(f.hint ?? '', /Databricks service principal \(OAuth secret\)/);
});

test('invalid_client in Mode B suggests the Azure SPN mode', () => {
  const f = explainError(new Error('Databricks OAuth token request failed (HTTP 401 invalid_client): Client authentication failed'), 'databricks-m2m');
  assert.equal(f.kind, 'bad-secret');
  assert.match(f.hint ?? '', /Azure service principal \(client secret\)/);
});

test('expired Azure secret is called out', () => {
  assert.match(explainError(new Error('AADSTS7000222: The provided client secret keys are expired.'), 'azure-spn').message, /expired/);
});

test('consent errors in Mode C suggest Azure CLI login', () => {
  const f = explainError(new Error('AADSTS65001: The user or administrator has not consented to use the application'), 'vscode-microsoft');
  assert.equal(f.kind, 'consent');
  assert.match(f.hint ?? '', /az login/);
  assert.equal(explainError(new Error('Need admin approval'), 'vscode-microsoft').kind, 'consent');
});

test('the user closing the VS Code sign-in dialog is not an error', () => {
  assert.equal(explainError(new Error('User did not consent to login.'), 'vscode-microsoft').kind, 'cancelled');
});

test('SQL errors keep their own message', () => {
  const err = new SqlError("[TABLE_OR_VIEW_NOT_FOUND] The table or view `x` cannot be found.\nVerify the spelling. SQLSTATE: 42P01; line 1 pos 14", '42P01');
  const f = explainError(err);
  assert.equal(f.kind, 'sql');
  assert.match(f.message, /^\[TABLE_OR_VIEW_NOT_FOUND\]/);
  assert.equal(err.errorClass, 'TABLE_OR_VIEW_NOT_FOUND');
});

test('TLS errors (including fetch causes) give the corporate certificate advice', () => {
  const direct = Object.assign(new Error('self-signed certificate in certificate chain'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' });
  assert.equal(explainError(direct).kind, 'tls');
  const viaFetch = new Error('fetch failed', { cause: Object.assign(new Error('unable to get local issuer certificate'), { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' }) });
  const f = explainError(viaFetch);
  assert.equal(f.kind, 'tls');
  assert.match(f.hint ?? '', /Set Up Corporate Certificate/);
  assert.match(f.hint ?? '', /installed on this computer/);
});

test('DNS and network errors', () => {
  assert.equal(explainError(new Error('x', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND foo'), { code: 'ENOTFOUND' }) })).kind, 'network');
  assert.equal(explainError(Object.assign(new Error('connect ETIMEDOUT 1.2.3.4:443'), { code: 'ETIMEDOUT' })).kind, 'network');
});

test('Databricks API status codes', () => {
  assert.equal(explainError(new DatabricksApiError('nope', 404, 'NOT_FOUND', '/api/2.1/unity-catalog/tables/x')).kind, 'not-found');
  const warehouse = explainError(new DatabricksApiError('nope', 403, 'PERMISSION_DENIED', '/api/2.0/sql/statements'));
  assert.equal(warehouse.kind, 'permission');
  assert.match(warehouse.hint ?? '', /CAN USE/);
  assert.match(explainError(new DatabricksApiError('nope', 403, 'PERMISSION_DENIED', '/api/2.1/unity-catalog/schemas')).hint ?? '', /USE CATALOG/);
  const stopped = explainError(new DatabricksApiError('Databricks API POST /api/2.0/sql/statements failed (HTTP 400 INVALID_PARAMETER_VALUE): Warehouse abc is deleted', 400, 'INVALID_PARAMETER_VALUE', '/api/2.0/sql/statements'));
  assert.equal(stopped.kind, 'warehouse');
  const unauthorized = explainError(new DatabricksApiError('nope', 401, undefined, '/x'), 'azure-cli');
  assert.equal(unauthorized.kind, 'auth');
  assert.match(unauthorized.hint ?? '', /Azure Databricks/);
});

test('CLI login problems', () => {
  assert.equal(explainError(new Error("Please run 'az login' from a command prompt to authenticate before using this credential."), 'azure-cli').kind, 'cli');
  assert.equal(explainError(new Error('Azure CLI could not be found.'), 'azure-cli').kind, 'cli');
  const cli = explainError(new Error('databricks auth token -p dev failed: Error: cannot load token: refresh token is invalid'), 'databricks-cli');
  assert.equal(cli.kind, 'cli');
  assert.match(cli.hint ?? '', /databricks auth login/);
});

test('details never contain tokens', () => {
  const token = fakeJwt(1, { sub: '1234567890' });
  const f = explainError(new Error(`server said: Bearer ${token} is bad; password=hunter2hunter2`));
  assert.ok(!f.detail.includes(token));
  assert.ok(!f.detail.includes('hunter2hunter2'));
});

test('CLI certificate failures explain that the CLI needs its own setting', () => {
  const az = explainError(new Error('AzureCliCredential: ERROR: HTTPSConnectionPool: SSLError(SSLCertVerificationError(1, "[SSL: CERTIFICATE_VERIFY_FAILED]"))'), 'azure-cli');
  assert.equal(az.kind, 'tls');
  assert.match(az.hint ?? '', /REQUESTS_CA_BUNDLE/);
  const dbx = explainError(new Error('databricks auth token -p dev failed: Error: Get "https://adb-1/oidc": tls: failed to verify certificate: x509: certificate signed by unknown authority'), 'databricks-cli');
  assert.equal(dbx.kind, 'tls');
  assert.match(dbx.hint ?? '', /certificate store|SSL_CERT_FILE/);
  assert.equal(explainError(new Error('endpoints_resolution_error: See https://aka.ms/msal.js.errors'), 'azure-spn').kind, 'network');
});
