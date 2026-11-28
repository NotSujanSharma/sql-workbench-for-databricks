import assert from 'node:assert/strict';
import { promises as fs, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tls from 'node:tls';
import { test } from 'node:test';
import { certificateWarnings, CertificateFileError, loadCertificateFile, parseCertificates, TrustCache } from '../src/certs';
import { explainError } from '../src/errors';
import { describeChain } from '../src/net';
import { trustSetup } from '../src/tls';

const fixtures = path.join(__dirname, '..', '..', 'test', 'fixtures');
const fixture = (name: string) => path.join(fixtures, name);
const home = os.homedir();

test('reads a PEM root certificate and describes it', () => {
  const { pems, certs } = loadCertificateFile(fixture('corp-root.pem'));
  assert.equal(pems.length, 1);
  assert.equal(certs[0].commonName, 'Example Corp Root CA');
  assert.equal(certs[0].isCA, true);
  assert.equal(certs[0].selfSigned, true);
  assert.equal(certs[0].expired, false);
  assert.deepEqual(certificateWarnings(certs), []);
});

test('reads DER (binary) .crt files, as exported by Windows', () => {
  const der = loadCertificateFile(fixture('corp-root.der.crt'));
  const pem = loadCertificateFile(fixture('corp-root.pem'));
  assert.equal(der.certs[0].fingerprint256, pem.certs[0].fingerprint256);
  assert.match(der.pems[0], /^-----BEGIN CERTIFICATE-----/);
});

test('reads PEM files with a byte order mark and Windows line endings', () => {
  assert.equal(loadCertificateFile(fixture('corp-root-windows.crt')).certs[0].commonName, 'Example Corp Root CA');
});

test('reads bundles with several certificates', () => {
  const { certs } = loadCertificateFile(fixture('corp-bundle.pem'));
  assert.deepEqual(certs.map((c) => c.commonName), ['Example Corp Root CA', 'Example Corp Inspection CA']);
  assert.deepEqual(certs.map((c) => c.selfSigned), [true, false]);
});

test('warns about files without a root, or with no CA certificate at all', () => {
  assert.match(certificateWarnings(loadCertificateFile(fixture('corp-intermediate.pem')).certs)[0], /no root/);
  assert.match(certificateWarnings(loadCertificateFile(fixture('server-leaf.pem')).certs)[0], /None of these is a CA/);
});

test('files that are not certificates give a clear, friendly error', () => {
  assert.throws(() => parseCertificates(Buffer.from('hello')), CertificateFileError);
  const err = (() => {
    try {
      loadCertificateFile(fixture('garbage.crt'));
    } catch (e) {
      return e;
    }
  })();
  const friendly = explainError(err);
  assert.equal(friendly.kind, 'config');
  assert.match(friendly.message, /Base-64/);
  assert.match(friendly.hint ?? '', /Set Up Corporate Certificate/);
  assert.throws(() => loadCertificateFile(fixture('missing.crt')), /Could not read the certificate file/);
});

test('trust: no certificate file and no OS store means Node defaults', () => {
  const trust = new TrustCache().get({ caFile: '', useSystemCertificates: false }, {}, home);
  assert.equal(trust.ca, undefined);
  assert.match(trust.notes.join('\n'), /not set/);
});

test('trust: the corporate certificate is added to the built-in roots', () => {
  const trust = new TrustCache().get({ caFile: fixture('corp-root.der.crt'), useSystemCertificates: false }, {}, home);
  const corp = loadCertificateFile(fixture('corp-root.pem')).pems[0];
  assert.ok(trust.ca);
  assert.equal(trust.ca.length, tls.rootCertificates.length + 1);
  assert.ok(trust.ca.includes(corp));
  assert.equal(trust.corporate[0].commonName, 'Example Corp Root CA');
});

test('trust: NODE_EXTRA_CA_CERTS is included too', () => {
  const trust = new TrustCache().get({ caFile: '', useSystemCertificates: false }, { NODE_EXTRA_CA_CERTS: fixture('corp-bundle.pem') }, home);
  assert.equal(trust.ca?.length, tls.rootCertificates.length + 2);
});

test('trust is cached, and reloaded when the file changes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbc-'));
  try {
    const file = path.join(dir, 'corp.crt');
    await fs.copyFile(fixture('corp-root.pem'), file);
    const cache = new TrustCache();
    const settings = { caFile: file, useSystemCertificates: false };
    const first = cache.get(settings, {}, home);
    assert.equal(cache.get(settings, {}, home), first, 'same object while nothing changed');
    await new Promise((r) => setTimeout(r, 20));
    await fs.writeFile(file, readFileSync(fixture('corp-bundle.pem')));
    const second = cache.get(settings, {}, home);
    assert.notEqual(second, first);
    assert.equal(second.corporate.length, 2);
    await fs.rm(file);
    assert.throws(() => cache.get(settings, {}, home), CertificateFileError);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('trust: the OS store is used when available', { skip: typeof (tls as { getCACertificates?: unknown }).getCACertificates !== 'function' && 'needs Node 22.15+' }, () => {
  const trust = new TrustCache().get({ caFile: '', useSystemCertificates: true }, {}, home);
  assert.ok(trust.ca && trust.ca.length >= tls.rootCertificates.length);
});

test('trust setup: the corporate file is added to the CA list, and checks are always on', () => {
  const withFile = trustSetup({ caFile: fixture('corp-root.pem'), useSystemCertificates: false }, {}, home);
  assert.ok(Array.isArray(withFile.ca));
  assert.match(withFile.notes.join('\n'), /checks: on/);
  assert.equal(trustSetup({ caFile: '', useSystemCertificates: false }, {}, home).ca, undefined, "Node's own list is enough without extras");
});

test('certificate chains are described leaf first', () => {
  assert.equal(
    describeChain([
      { subject: 'adb-1.azuredatabricks.net', issuer: 'Zscaler Intermediate', validTo: '' },
      { subject: 'Zscaler Intermediate', issuer: 'Zscaler Root CA', validTo: '' },
    ]),
    'adb-1.azuredatabricks.net ← Zscaler Intermediate (top issued by "Zscaler Root CA")',
  );
});
