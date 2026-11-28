import { isAzureHost } from './auth/types';
import { AuthMode, ConnectionConfig, modeNeedsSecret, NewConnection, normalizeHost } from './connections';

/** What the connection form holds. Everything is text, as typed. */
export interface FormValues {
  name: string;
  authMode: AuthMode;
  host: string;
  tenantId: string;
  clientId: string;
  /** Only set when the user typed a new secret. */
  secret: string;
  profile: string;
  /** A warehouse ID, or its HTTP path or JDBC URL (the ID is taken from it). */
  warehouseId: string;
  /** Set by Browse, for display. */
  warehouseName: string;
  catalog: string;
  schema: string;
  allowAi: boolean;
}

export type FormField = keyof FormValues;

export interface ProfileChoice {
  name: string;
  host: string;
  kind: string;
  file: string;
}

export interface FormContext {
  validateName(name: string): string | undefined;
  /** The saved connection being edited, if any. */
  editing?: ConnectionConfig;
  hasSavedSecret: boolean;
  profiles: ProfileChoice[];
}

/** What a button needs: sign in only (Browse), sign in and connect (Test), or everything (Save). */
export type FormScope = 'signin' | 'test' | 'save';

export interface FormCheck {
  errors: Partial<Record<FormField, string>>;
  warnings: Partial<Record<FormField, string>>;
  /** Set when there are no errors. */
  connection?: NewConnection;
  /** The secret to use: the new one typed, else undefined (keep the saved one). */
  secret?: string;
}

/** Which fields each sign-in mode uses. */
export const MODE_FIELDS: Record<AuthMode, FormField[]> = {
  'azure-spn': ['host', 'tenantId', 'clientId', 'secret'],
  'databricks-m2m': ['host', 'clientId', 'secret'],
  'vscode-microsoft': ['host', 'tenantId'],
  'azure-cli': ['host', 'tenantId'],
  'databricks-cli': ['profile'],
};

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const AZURE_MODES: AuthMode[] = ['azure-spn', 'vscode-microsoft', 'azure-cli'];

export function emptyForm(): FormValues {
  return {
    name: '',
    authMode: 'azure-spn',
    host: '',
    tenantId: '',
    clientId: '',
    secret: '',
    profile: '',
    warehouseId: '',
    warehouseName: '',
    catalog: '',
    schema: '',
    allowAi: false,
  };
}

export function formFromConnection(c: ConnectionConfig, allowAi: boolean): FormValues {
  return {
    name: c.name,
    authMode: c.authMode,
    host: c.host,
    tenantId: c.tenantId ?? '',
    clientId: c.clientId ?? '',
    secret: '',
    profile: c.profile ?? '',
    warehouseId: c.warehouseId ?? '',
    warehouseName: c.warehouseName ?? '',
    catalog: c.catalog ?? '',
    schema: c.schema ?? '',
    allowAi,
  };
}

/**
 * A warehouse ID as typed or pasted: the ID itself, the warehouse's HTTP path
 * (/sql/1.0/warehouses/<id>) or a JDBC URL containing it. Undefined when it is not one.
 */
export function parseWarehouseId(value: string): string | undefined {
  const trimmed = value.trim();
  const fromPath = /\/warehouses\/([0-9A-Za-z]+)/.exec(trimmed);
  const id = fromPath ? fromPath[1] : trimmed;
  return /^[0-9A-Za-z]{6,64}$/.test(id) ? id : undefined;
}

/** A catalog or schema name as typed: one name, optionally in backticks. */
function parseName(value: string): string | undefined {
  const trimmed = value.trim();
  const inner = /^`(.+)`$/.exec(trimmed)?.[1] ?? trimmed;
  return inner && !/[.\s`]/.test(inner) ? inner : undefined;
}

/** True when the form must have a newly typed secret (none saved for this mode). */
export function needsNewSecret(values: FormValues, ctx: FormContext): boolean {
  if (!modeNeedsSecret(values.authMode) || values.secret.trim()) {
    return false;
  }
  return !(ctx.editing && ctx.editing.authMode === values.authMode && ctx.hasSavedSecret);
}

/** Validates the form for a button and builds the connection to save or try. */
export function checkForm(values: FormValues, ctx: FormContext, scope: FormScope = 'save'): FormCheck {
  const errors: FormCheck['errors'] = {};
  const warnings: FormCheck['warnings'] = {};
  const v = values;
  const used = new Set(MODE_FIELDS[v.authMode] ?? []);
  if (!MODE_FIELDS[v.authMode]) {
    errors.authMode = 'Choose a sign-in mode.';
  }

  if (scope === 'save') {
    const nameError = ctx.validateName(v.name);
    if (nameError) {
      errors.name = nameError;
    }
  }

  let host = '';
  if (used.has('host')) {
    if (!v.host.trim()) {
      errors.host = 'Enter the workspace URL.';
    } else {
      try {
        host = normalizeHost(v.host);
        if (AZURE_MODES.includes(v.authMode) && !isAzureHost(host)) {
          warnings.host = 'This sign-in mode uses Microsoft Entra ID, which only works with Azure Databricks (*.azuredatabricks.net).';
        }
      } catch {
        errors.host = 'That is not a valid URL.';
      }
    }
  }
  if (used.has('tenantId')) {
    const tenant = v.tenantId.trim();
    if (!tenant && v.authMode === 'azure-spn') {
      errors.tenantId = 'Enter the tenant ID.';
    } else if (tenant && !GUID.test(tenant) && !DOMAIN.test(tenant)) {
      errors.tenantId = 'Use the tenant GUID or a domain such as contoso.onmicrosoft.com.';
    }
  }
  if (used.has('clientId') && !GUID.test(v.clientId.trim())) {
    errors.clientId = 'The client ID is a GUID like 00000000-0000-0000-0000-000000000000.';
  }
  if (used.has('secret') && needsNewSecret(v, ctx)) {
    errors.secret = ctx.editing && ctx.editing.authMode !== v.authMode ? 'Enter the secret for this sign-in mode.' : 'Enter the secret.';
  }
  let profileHost = '';
  if (used.has('profile')) {
    const profile = ctx.profiles.find((p) => p.name === v.profile);
    if (!v.profile) {
      errors.profile = ctx.profiles.length ? 'Choose a profile.' : 'No profiles found. Run "databricks auth login --host <workspace-url>" first.';
    } else if (!profile) {
      errors.profile = `Profile "${v.profile}" is not in your Databricks config file any more.`;
    } else if (!profile.host) {
      errors.profile = `Profile "${v.profile}" has no host.`;
    } else {
      try {
        profileHost = normalizeHost(profile.host);
      } catch {
        errors.profile = `Profile "${v.profile}" has an invalid host.`;
      }
    }
  }

  const warehouseId = parseWarehouseId(v.warehouseId ?? '');
  const catalog = v.catalog?.trim() ? parseName(v.catalog) : '';
  const schema = v.schema?.trim() ? parseName(v.schema) : '';
  if (scope !== 'signin') {
    if (!warehouseId) {
      errors.warehouseId = v.warehouseId?.trim()
        ? 'Use the warehouse ID (from its Connection details tab) or its HTTP path, /sql/1.0/warehouses/<id>.'
        : 'Choose a SQL warehouse, or use Browse.';
    }
    if (catalog === undefined) {
      errors.catalog = 'Enter one catalog name, such as main.';
    }
    if (schema === undefined) {
      errors.schema = 'Enter one schema name, such as default (without the catalog).';
    } else if (schema && !catalog) {
      warnings.schema = 'Without a default catalog, this schema is looked up in the workspace\'s default catalog.';
    }
  }

  if (Object.keys(errors).length) {
    return { errors, warnings };
  }
  const connection: FormCheck['connection'] = {
    name: v.name.trim(),
    authMode: v.authMode,
    host: used.has('profile') ? profileHost : host,
    tenantId: used.has('tenantId') && v.tenantId.trim() ? v.tenantId.trim() : undefined,
    clientId: used.has('clientId') ? v.clientId.trim() : undefined,
    profile: used.has('profile') ? v.profile : undefined,
    warehouseId: warehouseId || undefined,
    warehouseName: warehouseId && v.warehouseName?.trim() ? v.warehouseName.trim() : undefined,
    catalog: catalog || undefined,
    schema: schema || undefined,
  };
  return { errors, warnings, connection, secret: used.has('secret') && v.secret.trim() ? v.secret.trim() : undefined };
}
