import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as vscode from 'vscode';
import { overridingEnvVars, profileAuthKind, readProfiles } from '../auth/databrickscfg';
import { AUTH_MODE_LABELS, AuthMode, ConnectionConfig, ConnectionStore } from '../connections';
import { warehouseDescription } from '../databricksApi';
import { explainError } from '../errors';
import { checkForm, emptyForm, FormCheck, FormContext, FormScope, formFromConnection, FormValues, ProfileChoice } from '../formModel';
import { pickCatalogSchema, pickWarehouse } from '../pickers';
import { WorkspaceService } from '../service';
import { executeSql } from '../statements';
import { webviewHtml } from './webview';

export interface FormDeps {
  extensionUri: vscode.Uri;
  store: ConnectionStore;
  service: WorkspaceService;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  mcpEnabled: () => boolean;
  isAiAllowed: (name: string) => boolean;
  setAiAllowed: (name: string, allowed: boolean, previousName?: string) => Promise<void>;
  /** After a save; `previous` is the connection as it was before an edit. */
  onSaved: (connection: ConnectionConfig, options: { connect: boolean; previous?: ConnectionConfig }) => Promise<void>;
}

const MODE_DETAILS: Record<AuthMode, string> = {
  'azure-spn': 'Tenant ID, client ID and client secret of a Microsoft Entra ID app. Azure Databricks only.',
  'databricks-m2m': 'Client ID and an OAuth secret generated in Databricks. Works on Azure, AWS and GCP.',
  'vscode-microsoft': 'The Microsoft account you sign in with in VS Code. Some organizations need admin approval for this.',
  'azure-cli': 'Your existing "az login". Usually works when the option above is blocked.',
  'databricks-cli': 'A profile from ~/.databrickscfg, for example from "databricks auth login".',
};

const KIND_LABELS: Record<string, string> = {
  'azure-client-secret': 'Azure service principal secret',
  'oauth-m2m': 'Databricks OAuth secret',
  pat: 'personal access token',
  'azure-cli': 'Azure CLI',
  cli: 'databricks auth login',
};

const openForms = new Map<string, vscode.WebviewPanel>();

/** Opens the Add (no connection) or Edit form, or brings an already open one to the front. */
export function openConnectionForm(deps: FormDeps, editing?: ConnectionConfig): void {
  const key = editing?.id ?? 'new';
  const existing = openForms.get(key);
  if (existing) {
    existing.reveal();
    return;
  }
  const title = editing ? `Edit: ${editing.name}` : 'Add Databricks SQL Connection';
  const panel = vscode.window.createWebviewPanel('dbsqlWorkbench.connectionForm', title, vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [vscode.Uri.joinPath(deps.extensionUri, 'media')],
  });
  panel.iconPath = vscode.Uri.joinPath(deps.extensionUri, 'media', 'icon.png');
  panel.webview.html = webviewHtml(panel.webview, deps.extensionUri, 'form', title);
  openForms.set(key, panel);
  const form = new ConnectionForm(panel, deps, editing);
  panel.onDidDispose(() => {
    openForms.delete(key);
    void form.dispose();
  });
}

type Incoming =
  | { type: 'ready' }
  | { type: 'refreshProfiles' }
  | { type: 'test'; values: FormValues }
  | { type: 'browse'; values: FormValues; target?: 'warehouse' | 'catalog' }
  | { type: 'save'; values: FormValues; connect?: boolean }
  | { type: 'cancel' }
  | { type: 'setUpCertificate' };

class ConnectionForm {
  private readonly draftId = `draft-${randomUUID()}`;
  private readonly subscription: vscode.Disposable;
  private busy = false;

  constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly deps: FormDeps,
    private readonly editing?: ConnectionConfig,
  ) {
    this.subscription = panel.webview.onDidReceiveMessage((message: Incoming) => {
      void this.handle(message).catch((err) => this.post({ type: 'result', ok: false, message: explainError(err).message, detail: explainError(err).detail }));
    });
  }

  async dispose(): Promise<void> {
    this.subscription.dispose();
    await this.deps.service.discardDraft(this.draftId);
  }

  private post(message: unknown): void {
    void this.panel.webview.postMessage(message);
  }

  private async profiles(): Promise<ProfileChoice[]> {
    return (await readProfiles(this.deps.env, os.homedir())).map((p) => ({
      name: p.name,
      host: p.values.host ?? '',
      kind: KIND_LABELS[profileAuthKind(p.values)],
      file: p.file,
    }));
  }

  private async context(): Promise<FormContext> {
    return {
      validateName: (name) => this.deps.store.validateName(name, this.editing?.id),
      editing: this.editing,
      hasSavedSecret: this.editing ? !!(await this.deps.store.getSecret(this.editing.id)) : false,
      profiles: await this.profiles(),
    };
  }

  private async handle(message: Incoming): Promise<void> {
    switch (message.type) {
      case 'ready': {
        const ctx = await this.context();
        this.post({
          type: 'init',
          editing: !!this.editing,
          values: this.editing ? formFromConnection(this.editing, this.deps.isAiAllowed(this.editing.name)) : emptyForm(),
          savedSecretMode: ctx.hasSavedSecret ? this.editing?.authMode : undefined,
          profiles: ctx.profiles,
          modes: (Object.keys(AUTH_MODE_LABELS) as AuthMode[]).map((id) => ({ id, label: AUTH_MODE_LABELS[id], detail: MODE_DETAILS[id] })),
          mcpEnabled: this.deps.mcpEnabled(),
          overrideVars: overridingEnvVars(this.deps.env),
        });
        return;
      }
      case 'refreshProfiles':
        this.post({ type: 'profiles', profiles: await this.profiles() });
        return;
      case 'cancel':
        this.panel.dispose();
        return;
      case 'setUpCertificate':
        await vscode.commands.executeCommand('dbsqlWorkbench.setUpCertificate');
        return;
      case 'test':
        return this.exclusive('test', () => this.test(message.values));
      case 'browse':
        return this.exclusive('browse', () => this.browse(message.values, message.target === 'catalog' ? 'catalog' : 'warehouse'));
      case 'save':
        return this.exclusive('save', () => this.save(message.values, !!message.connect));
    }
  }

  private async exclusive(what: string, task: () => Promise<void>): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    this.post({ type: 'busy', what });
    try {
      await task();
    } finally {
      this.busy = false;
      this.post({ type: 'busy', what: null });
    }
  }

  /** Validates for a button; sends field errors back and returns undefined if there are any. */
  private async check(values: FormValues, scope: FormScope): Promise<FormCheck | undefined> {
    const check = checkForm(values, await this.context(), scope);
    this.post({ type: 'fieldErrors', errors: check.errors, warnings: check.warnings });
    return Object.keys(check.errors).length ? undefined : check;
  }

  /** A not-yet-saved connection with the form's values, for signing in. */
  private async draft(values: FormValues, check: FormCheck): Promise<ConnectionConfig> {
    const keepSaved = !check.secret && this.editing && this.editing.authMode === values.authMode;
    const secret = check.secret ?? (keepSaved ? await this.deps.store.getSecret(this.editing!.id) : undefined);
    this.deps.service.setDraftSecret(this.draftId, secret);
    return { ...check.connection!, id: this.draftId, name: check.connection!.name || 'new connection' };
  }

  private reportError(err: unknown, mode: AuthMode, done: string[]): void {
    const friendly = explainError(err, mode);
    if (friendly.kind === 'cancelled') {
      this.post({ type: 'result', ok: false, lines: done, message: 'Sign-in was cancelled.' });
      return;
    }
    this.deps.log(`Connection form: ${friendly.message} ${friendly.detail}`);
    this.post({ type: 'result', ok: false, lines: done, message: friendly.message, hint: friendly.hint, detail: friendly.detail, tls: friendly.kind === 'tls' });
  }

  private async test(values: FormValues): Promise<void> {
    const check = await this.check(values, 'test');
    if (!check) {
      return;
    }
    const draft = await this.draft(values, check);
    const done: string[] = [];
    try {
      const signIn = await this.deps.service.signIn(draft, true, true);
      const who = signIn.identity
        ? `${signIn.identity.userName} (${signIn.identity.isServicePrincipal ? 'service principal' : 'user'})`
        : signIn.username;
      done.push(`Signed in to Databricks as ${who}`);
      const api = await this.deps.service.api(draft);
      const warehouse = await api.getWarehouse(draft.warehouseId!);
      done.push(`SQL warehouse: ${warehouse.name} (${warehouseDescription(warehouse)})`);
      if (draft.warehouseName !== warehouse.name) {
        this.post({ type: 'setValues', values: { warehouseName: warehouse.name } });
      }
      const catalogs = await api.listCatalogs().catch(() => undefined);
      if (catalogs) {
        done.push(`Unity Catalog: ${catalogs.length} catalog${catalogs.length === 1 ? '' : 's'} visible`);
      }
      if (warehouse.state === 'RUNNING') {
        const result = await executeSql(api, 'SELECT current_user() AS user, current_catalog() AS catalog, current_schema() AS schema', {
          warehouseId: warehouse.id,
          catalog: draft.catalog,
          schema: draft.schema,
          maxRows: 1,
          timeoutSeconds: 60,
        });
        const [user, catalog, schema] = (result.rows[0] ?? []) as string[];
        done.push(`Ran a test query as ${user}; current catalog and schema: ${catalog}.${schema}`);
      } else {
        done.push('The warehouse is not running, so no test query was sent (that would start it). It starts by itself when you run a query.');
      }
      this.post({ type: 'result', ok: true, lines: done, warning: signIn.warning });
    } catch (err) {
      this.reportError(err, values.authMode, done);
    }
  }

  private async browse(values: FormValues, target: 'warehouse' | 'catalog'): Promise<void> {
    const check = await this.check(values, 'signin');
    if (!check) {
      return;
    }
    const draft = await this.draft(values, check);
    try {
      await this.deps.service.signIn(draft, true, true);
      const api = await this.deps.service.api(draft);
      const title = this.editing ? `Edit: ${this.editing.name}` : 'Add Databricks SQL Connection';
      if (target === 'warehouse') {
        const picked = await pickWarehouse(title, api, draft.warehouseId);
        if (picked) {
          this.post({ type: 'setValues', values: { warehouseId: picked.id, warehouseName: picked.name } });
        }
      } else {
        const picked = await pickCatalogSchema(title, api, { catalog: draft.catalog, schema: draft.schema });
        if (picked) {
          this.post({ type: 'setValues', values: { catalog: picked.catalog ?? '', schema: picked.schema ?? '' } });
        }
      }
    } catch (err) {
      this.reportError(err, values.authMode, []);
      return;
    } finally {
      this.panel.reveal();
    }
  }

  private async save(values: FormValues, connect: boolean): Promise<void> {
    const check = await this.check(values, 'save');
    if (!check) {
      return;
    }
    let saved: ConnectionConfig;
    if (this.editing) {
      await this.deps.store.update({ ...check.connection!, id: this.editing.id }, check.secret);
      if (check.secret !== undefined) {
        // A new secret: sign in again with it. Other changes keep or replace the sign-in by themselves.
        await this.deps.service.forget(this.editing.id);
      }
      saved = this.deps.store.get(this.editing.id)!;
    } else {
      saved = await this.deps.store.add(check.connection!, check.secret);
    }
    if (this.deps.mcpEnabled()) {
      const wasAllowed = this.editing ? this.deps.isAiAllowed(this.editing.name) : false;
      if (values.allowAi !== wasAllowed || (values.allowAi && this.editing && this.editing.name !== saved.name)) {
        await this.deps.setAiAllowed(saved.name, values.allowAi, this.editing?.name);
      }
    }
    this.deps.log(`${this.editing ? 'Updated' : 'Saved'} connection "${saved.name}" (${AUTH_MODE_LABELS[saved.authMode]}).`);
    this.panel.dispose();
    await this.deps.onSaved(saved, { connect, previous: this.editing });
  }
}
