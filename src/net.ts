import * as http from 'node:http';
import * as https from 'node:https';
import * as tls from 'node:tls';
import type { FetchFn } from './databricksApi';

/**
 * A fetch() built on Node's https module. VS Code's own fetch ignores custom CA
 * certificates, while https.request honors `ca` and still goes through VS Code's proxy
 * settings, so this is what lets a corporate root certificate work for Databricks calls.
 */
export function createHttpsFetch(getCa: () => string[] | undefined): FetchFn {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const body = init.body === undefined || init.body === null ? undefined : String(init.body);
    if (body !== undefined) {
      headers['content-length'] = String(Buffer.byteLength(body));
    }
    const ca = url.protocol === 'https:' ? getCa() : undefined;
    const transport = url.protocol === 'http:' ? http : https;
    return new Promise<Response>((resolve, reject) => {
      const req = transport.request(
        url,
        { method: init.method ?? 'GET', headers, signal: init.signal ?? undefined, ...(ca ? { ca } : {}) },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('error', reject);
          res.on('end', () => {
            const responseHeaders = new Headers();
            for (const [name, value] of Object.entries(res.headers)) {
              if (value !== undefined) {
                responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : value);
              }
            }
            const status = res.statusCode ?? 500;
            const noBody = status === 204 || status === 304;
            resolve(
              new Response(noBody ? null : Buffer.concat(chunks), {
                status: status >= 200 && status <= 599 ? status : 500,
                statusText: res.statusMessage,
                headers: responseHeaders,
              }),
            );
          });
        },
      );
      // Same shape as fetch errors, so error codes are found on `cause`.
      req.on('error', (err) => reject(new TypeError('fetch failed', { cause: err })));
      if (body !== undefined) {
        req.write(body);
      }
      req.end();
    });
  }) as FetchFn;
}

export interface ChainEntry {
  subject: string;
  issuer: string;
  validTo: string;
}

export interface TlsCheck {
  target: string;
  ok: boolean;
  /** Why the certificate was not accepted, for example UNABLE_TO_GET_ISSUER_CERT_LOCALLY. */
  problem?: string;
  /** Certificates the server presented, leaf first. */
  chain: ChainEntry[];
}

function cn(name: object | undefined): string {
  const dn = (name ?? {}) as Record<string, string | string[] | undefined>;
  const value = dn.CN ?? dn.O ?? Object.values(dn)[0];
  return Array.isArray(value) ? value.join(', ') : (value ?? '?');
}

function readChain(socket: tls.TLSSocket): ChainEntry[] {
  const chain: ChainEntry[] = [];
  let cert: tls.DetailedPeerCertificate | undefined = socket.getPeerCertificate(true);
  const seen = new Set<string>();
  while (cert && Object.keys(cert).length && !seen.has(cert.fingerprint256)) {
    seen.add(cert.fingerprint256);
    chain.push({ subject: cn(cert.subject), issuer: cn(cert.issuer), validTo: cert.valid_to });
    cert = cert.issuerCertificate;
  }
  return chain;
}

function verdict(target: string, socket: tls.TLSSocket, host: string): TlsCheck {
  const chain = readChain(socket);
  let problem = socket.authorized ? undefined : String(socket.authorizationError ?? 'not trusted');
  if (!problem) {
    const identityError = tls.checkServerIdentity(host, socket.getPeerCertificate());
    problem = identityError?.message;
  }
  return { target, ok: !problem, problem, chain };
}

/** TLS handshake with an HTTPS server, through VS Code's proxy settings like the real calls. */
export function checkHttpsTls(host: string, port: number, ca: string[] | undefined, timeoutMs = 10_000): Promise<TlsCheck> {
  const target = `${host}:${port} (HTTPS)`;
  return new Promise((resolve) => {
    const req = https.request(
      { host, port, method: 'HEAD', path: '/', servername: host, rejectUnauthorized: false, ...(ca ? { ca } : {}) },
      (res) => {
        const socket = res.socket as tls.TLSSocket;
        resolve(typeof socket.getPeerCertificate === 'function' ? verdict(target, socket, host) : { target, ok: true, chain: [] });
        res.resume();
        req.destroy();
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timed out after ${timeoutMs / 1000} s`)));
    req.on('error', (err) => resolve({ target, ok: false, problem: (err as NodeJS.ErrnoException).code ?? err.message, chain: [] }));
    req.end();
  });
}

export function describeChain(chain: ChainEntry[]): string {
  return chain.map((c) => c.subject).join(' ← ') + (chain.length ? ` (top issued by "${chain[chain.length - 1].issuer}")` : '');
}
