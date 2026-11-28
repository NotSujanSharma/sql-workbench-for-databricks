import { TrustCache, TrustSettings } from './certs';

export type TlsSettings = TrustSettings;

export interface TrustSetup {
  /** CA list for HTTPS, or undefined when Node's built-in list is enough. */
  ca?: string[];
  /** What was applied, for diagnostics. */
  notes: string[];
}

export const sharedTrust = new TrustCache();

/** The certificates HTTPS calls trust. Certificate and host name checks are always on. */
export function trustSetup(settings: TlsSettings, env: NodeJS.ProcessEnv, homeDir: string, cache = sharedTrust): TrustSetup {
  const trust = cache.get(settings, env, homeDir);
  return { ca: trust.ca, notes: [...trust.notes, 'Certificate and host name checks: on'] };
}
