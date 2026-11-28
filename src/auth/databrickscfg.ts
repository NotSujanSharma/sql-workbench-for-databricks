import { promises as fs } from 'node:fs';
import * as path from 'node:path';

export interface DatabricksProfile {
  name: string;
  /** The config file this profile was read from. */
  file: string;
  values: Record<string, string>;
}

/** Parses the INI-style ~/.databrickscfg file. */
export function parseDatabricksCfg(text: string, file: string): DatabricksProfile[] {
  const profiles: DatabricksProfile[] = [];
  let current: DatabricksProfile | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) {
      continue;
    }
    const section = /^\[(.+)\]$/.exec(line);
    if (section) {
      current = { name: section[1].trim(), file, values: {} };
      profiles.push(current);
      continue;
    }
    const eq = line.indexOf('=');
    if (current && eq > 0) {
      current.values[line.slice(0, eq).trim().toLowerCase()] = line.slice(eq + 1).trim();
    }
  }
  return profiles;
}

/** Config files to read: ~/.databrickscfg plus DATABRICKS_CONFIG_FILE when set. The env file wins on name clashes, as in the CLI. */
export function databricksCfgFiles(env: NodeJS.ProcessEnv, homeDir: string): string[] {
  const files: string[] = [];
  const fromEnv = env.DATABRICKS_CONFIG_FILE?.trim();
  if (fromEnv) {
    files.push(path.resolve(fromEnv.replace(/^~(?=$|[/\\])/, homeDir)));
  }
  const home = path.join(homeDir, '.databrickscfg');
  if (!files.includes(home)) {
    files.push(home);
  }
  return files;
}

export async function readProfiles(env: NodeJS.ProcessEnv, homeDir: string): Promise<DatabricksProfile[]> {
  const seen = new Set<string>();
  const result: DatabricksProfile[] = [];
  for (const file of databricksCfgFiles(env, homeDir)) {
    let text: string;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    for (const profile of parseDatabricksCfg(text, file)) {
      if (!seen.has(profile.name)) {
        seen.add(profile.name);
        result.push(profile);
      }
    }
  }
  return result;
}

export type ProfileAuthKind = 'azure-client-secret' | 'oauth-m2m' | 'pat' | 'azure-cli' | 'cli';

/** Works out how a profile authenticates, the way the Databricks SDKs do for the common cases. */
export function profileAuthKind(values: Record<string, string>): ProfileAuthKind {
  const authType = values.auth_type?.toLowerCase();
  if (authType === 'azure-cli') {
    return 'azure-cli';
  }
  if ((!authType || authType === 'azure-client-secret') && values.azure_client_id && values.azure_client_secret && values.azure_tenant_id) {
    return 'azure-client-secret';
  }
  if ((!authType || authType === 'oauth-m2m') && values.client_id && values.client_secret) {
    return 'oauth-m2m';
  }
  if ((!authType || authType === 'pat') && values.token) {
    return 'pat';
  }
  return 'cli';
}

/** Environment variables that can override a Databricks CLI profile. */
export const DATABRICKS_OVERRIDE_VARS = [
  'DATABRICKS_TOKEN',
  'DATABRICKS_HOST',
  'DATABRICKS_AUTH_TYPE',
  'DATABRICKS_CLIENT_ID',
  'DATABRICKS_CLIENT_SECRET',
  'DATABRICKS_CONFIG_PROFILE',
  'ARM_CLIENT_ID',
  'ARM_CLIENT_SECRET',
  'ARM_TENANT_ID',
  'ARM_USE_MSI',
];

export function overridingEnvVars(env: NodeJS.ProcessEnv): string[] {
  return DATABRICKS_OVERRIDE_VARS.filter((name) => env[name]);
}
