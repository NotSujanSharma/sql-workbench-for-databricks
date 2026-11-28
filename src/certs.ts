import { X509Certificate } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as tls from 'node:tls';

export interface TrustSettings {
  /** The corporate root certificate file (PEM or DER, may hold several certificates). */
  caFile: string;
  /** Also trust the operating system's certificate store. */
  useSystemCertificates: boolean;
}

export interface CertInfo {
  subject: string;
  commonName: string;
  issuer: string;
  validTo: string;
  expired: boolean;
  isCA: boolean;
  selfSigned: boolean;
  fingerprint256: string;
}

export interface Trust {
  /** Changes whenever the effective certificate list changes. */
  key: string;
  /** CA list for HTTPS, or undefined when Node's built-in list is enough. */
  ca?: string[];
  /** Certificates from dbsqlWorkbench.tls.caFile. */
  corporate: CertInfo[];
  /** What was applied, for diagnostics. */
  notes: string[];
}

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

export function expandHome(file: string, homeDir: string): string {
  return path.resolve(file.trim().replace(/^~(?=$|[/\\])/, homeDir));
}

function firstValue(dn: string, key: string): string | undefined {
  return dn
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith(`${key}=`))
    ?.slice(key.length + 1);
}

export function describeCert(cert: X509Certificate, now = Date.now()): CertInfo {
  return {
    subject: cert.subject.split('\n').join(', '),
    commonName: firstValue(cert.subject, 'CN') ?? firstValue(cert.subject, 'O') ?? cert.subject.split('\n')[0],
    issuer: cert.issuer.split('\n').join(', '),
    validTo: new Date(cert.validTo).toISOString().slice(0, 10),
    expired: Date.parse(cert.validTo) < now,
    isCA: cert.ca,
    selfSigned: cert.subject === cert.issuer && cert.checkIssued(cert),
    fingerprint256: cert.fingerprint256,
  };
}

export class CertificateFileError extends Error {
  override name = 'CertificateFileError';
}

/** Reads certificates from PEM text (one or many) or a single DER certificate, as exported by Windows or macOS. */
export function parseCertificates(data: Buffer): { pems: string[]; certs: CertInfo[] } {
  const text = data.toString('utf8');
  const blocks = text.match(PEM_BLOCK);
  let x509s: X509Certificate[];
  try {
    x509s = blocks ? blocks.map((block) => new X509Certificate(block)) : [new X509Certificate(data)];
  } catch {
    throw new CertificateFileError(
      'No certificate could be read from this file. Export it as "Base-64 encoded X.509 (.cer/.crt)" or "DER encoded binary X.509", or use a PEM file.',
    );
  }
  return { pems: x509s.map((c) => c.toString()), certs: x509s.map((c) => describeCert(c)) };
}

export function loadCertificateFile(file: string): { pems: string[]; certs: CertInfo[] } {
  let data: Buffer;
  try {
    data = fs.readFileSync(file);
  } catch (err) {
    throw new CertificateFileError(`Could not read the certificate file ${file}: ${(err as Error).message}`);
  }
  return parseCertificates(data);
}

/** Problems worth telling the user about before they save a certificate file. */
export function certificateWarnings(certs: CertInfo[]): string[] {
  const warnings: string[] = [];
  for (const c of certs.filter((c) => c.expired)) {
    warnings.push(`"${c.commonName}" expired on ${c.validTo}.`);
  }
  if (!certs.some((c) => c.isCA)) {
    warnings.push('None of these is a CA certificate. You probably need your company\'s root CA certificate instead.');
  } else if (!certs.some((c) => c.selfSigned)) {
    warnings.push('This file has no root (self-signed) certificate. If checks still fail, add the root CA certificate as well.');
  }
  return warnings;
}

function systemCertificates(): string[] | undefined {
  // tls.getCACertificates exists from Node 22.15 / 23.5.
  const fn = (tls as unknown as { getCACertificates?: (type: string) => string[] }).getCACertificates;
  if (typeof fn !== 'function') {
    return undefined;
  }
  try {
    return fn('system');
  } catch {
    return undefined;
  }
}

/**
 * Certificates in the OS store that Node does not trust by default. On a corporate
 * machine these are usually the company's own roots (for example a TLS inspection proxy).
 */
export function extraSystemCertificates(): { available: boolean; total: number; extra: CertInfo[] } {
  const system = systemCertificates();
  if (!system) {
    return { available: false, total: 0, extra: [] };
  }
  const bundled = new Set(tls.rootCertificates.map((pem) => new X509Certificate(pem).fingerprint256));
  const extra: CertInfo[] = [];
  for (const pem of system) {
    try {
      const cert = new X509Certificate(pem);
      if (!bundled.has(cert.fingerprint256)) {
        extra.push(describeCert(cert));
      }
    } catch {
      // Skip anything the OS store returns that OpenSSL cannot parse.
    }
  }
  return { available: true, total: system.length, extra };
}

function fileStamp(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

/** Builds the certificate list used for HTTPS, cached until settings or files change. */
export class TrustCache {
  private cached?: Trust;

  get(settings: TrustSettings, env: NodeJS.ProcessEnv, homeDir: string): Trust {
    const caFile = settings.caFile.trim() ? expandHome(settings.caFile, homeDir) : '';
    const nodeExtra = env.NODE_EXTRA_CA_CERTS?.trim() ? expandHome(env.NODE_EXTRA_CA_CERTS, homeDir) : '';
    const key = JSON.stringify([caFile, caFile && fileStamp(caFile), nodeExtra, nodeExtra && fileStamp(nodeExtra), settings.useSystemCertificates]);
    if (this.cached?.key === key) {
      return this.cached;
    }
    this.cached = computeTrust(key, caFile, nodeExtra, settings.useSystemCertificates);
    return this.cached;
  }
}

function computeTrust(key: string, caFile: string, nodeExtra: string, useSystem: boolean): Trust {
  const notes: string[] = [];
  const extra: string[] = [];
  let corporate: CertInfo[] = [];

  if (caFile) {
    // A configured file that cannot be read is an error: silently ignoring it would only move the failure.
    const loaded = loadCertificateFile(caFile);
    extra.push(...loaded.pems);
    corporate = loaded.certs;
    notes.push(`Corporate certificate file: ${caFile} (${loaded.certs.map((c) => `"${c.commonName}", valid until ${c.validTo}`).join('; ')})`);
    for (const warning of certificateWarnings(loaded.certs)) {
      notes.push(`  ! ${warning}`);
    }
  } else {
    notes.push('Corporate certificate file: not set (run "Databricks SQL: Set Up Corporate Certificate" if your network inspects TLS)');
  }

  if (nodeExtra) {
    try {
      extra.push(...loadCertificateFile(nodeExtra).pems);
      notes.push(`NODE_EXTRA_CA_CERTS: ${nodeExtra}`);
    } catch (err) {
      notes.push(`NODE_EXTRA_CA_CERTS is set but could not be used (${nodeExtra}): ${(err as Error).message}`);
    }
  }

  let system: string[] = [];
  if (useSystem) {
    const found = systemCertificates();
    if (found) {
      system = found;
      notes.push(`Certificates installed on this computer: ${found.length} trusted`);
    } else {
      notes.push('Certificates installed on this computer: not available in this VS Code version (needs Node 22.15+)');
    }
  } else {
    notes.push('Certificates installed on this computer: not used (dbsqlWorkbench.tls.useSystemCertificates is off)');
  }

  // Passing `ca` replaces Node's built-in list, so the built-in roots are always included.
  const ca = extra.length || system.length ? [...tls.rootCertificates, ...system, ...extra] : undefined;
  return { key, ca, corporate, notes };
}
