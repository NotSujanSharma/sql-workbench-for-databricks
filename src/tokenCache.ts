import { registerSecret } from './redact';

export interface ExpiringToken {
  token: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export const DEFAULT_TOKEN_SKEW_MS = 5 * 60_000;

/**
 * Time at which a token should be replaced: `marginMs` before it expires, but
 * never later than halfway through its remaining life, so short-lived tokens
 * are not refreshed on every call.
 */
export function refreshTime(issuedAt: number, expiresAt: number, marginMs: number): number {
  const remaining = Math.max(0, expiresAt - issuedAt);
  return expiresAt - Math.min(marginMs, remaining / 2);
}

/** Caches one token in memory and fetches a new one when it gets close to expiry. */
export class CachedToken {
  private current?: ExpiringToken & { refreshAt: number };
  private pending?: Promise<ExpiringToken & { refreshAt: number }>;

  constructor(
    private readonly fetcher: () => Promise<ExpiringToken>,
    private readonly skewMs = DEFAULT_TOKEN_SKEW_MS,
    private readonly now: () => number = Date.now,
  ) {}

  async get(force = false): Promise<string> {
    if (!force && this.current && this.now() < this.current.refreshAt) {
      return this.current.token;
    }
    if (!this.pending) {
      const issuedAt = this.now();
      this.pending = this.fetcher()
        .then((token) => {
          registerSecret(token.token);
          this.current = { ...token, refreshAt: refreshTime(issuedAt, token.expiresAt, this.skewMs) };
          return this.current;
        })
        .finally(() => {
          this.pending = undefined;
        });
    }
    return (await this.pending).token;
  }

  get expiresAt(): number | undefined {
    return this.current?.expiresAt;
  }

  clear(): void {
    this.current = undefined;
  }
}

/** Reads the `exp` claim of a JWT. Returns undefined for anything that is not a readable JWT. */
export function jwtExpiry(token: string): number | undefined {
  const claims = jwtClaims(token);
  return typeof claims?.exp === 'number' ? claims.exp * 1000 : undefined;
}

export function jwtClaims(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return undefined;
  }
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
}

/** Parses RFC 3339 timestamps, including ones with more than millisecond precision. */
export function parseTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value) {
    return undefined;
  }
  const trimmed = value.replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? undefined : ms;
}
