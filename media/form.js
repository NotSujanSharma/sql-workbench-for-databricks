// Databricks SQL connection form. Runs inside a VS Code webview; the extension does all
// validation, sign-in and saving. Values are inserted as text (never as HTML).
(function () {
  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');
  const MODE_FIELDS = {
    'azure-spn': ['host', 'tenantId', 'clientId', 'secret'],
    'databricks-m2m': ['host', 'clientId', 'secret'],
    'vscode-microsoft': ['host', 'tenantId'],
    'azure-cli': ['host', 'tenantId'],
    'databricks-cli': ['profile'],
  };
  const AUTH_FIELDS = ['host', 'tenantId', 'clientId', 'secret', 'profile'];
  const BUSY_TEXT = {
    test: 'Testing: signing in, checking the warehouse and Unity Catalog…',
    browse: 'Signing in… then pick from the list at the top of the window.',
    save: 'Saving…',
  };

  let init = null;
  let values = null;
  const fields = {};
  const buttons = [];
  let result;

  window.addEventListener('message', (event) => {
    const m = event.data || {};
    switch (m.type) {
      case 'init':
        init = m;
        values = Object.assign({}, m.values);
        build();
        break;
      case 'profiles':
        init.profiles = m.profiles;
        fillProfiles();
        break;
      case 'fieldErrors':
        showErrors(m.errors || {}, m.warnings || {});
        break;
      case 'result':
        showResult(m);
        break;
      case 'busy':
        setBusy(m.what);
        break;
      case 'setValues':
        Object.assign(values, m.values);
        Object.keys(m.values).forEach(clearMessages);
        syncInputs();
        update();
        break;
    }
  });
  vscode.postMessage({ type: 'ready' });

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function send(type, extra) {
    vscode.postMessage(Object.assign({ type, values: Object.assign({}, values) }, extra || {}));
  }

  function textInput(name, props) {
    const input = el('input', Object.assign({ id: name, name, type: 'text', autocomplete: 'off', spellcheck: 'false' }, props || {}));
    input.value = values[name] == null ? '' : String(values[name]);
    input.addEventListener('input', () => {
      values[name] = input.value;
      clearMessages(name);
      if (name === 'warehouseId' && values.warehouseName) {
        // A typed ID may be another warehouse: forget the name Browse filled in.
        values.warehouseName = '';
        update();
      }
    });
    return input;
  }

  function field(name, label, control, hint) {
    const labelEl = el('label', { for: name }, label);
    const hintEl = el('div', { class: 'hint', id: `${name}-hint` }, hint || '');
    const warning = el('div', { class: 'msg warning', id: `${name}-warning`, role: 'status' });
    const error = el('div', { class: 'msg error', id: `${name}-error`, role: 'alert' });
    const row = el('div', { class: 'field' }, labelEl, control, hintEl, warning, error);
    const input = control.matches('input, select') ? control : control.querySelector('input, select');
    if (input) input.setAttribute('aria-describedby', `${name}-hint ${name}-warning ${name}-error`);
    fields[name] = { row, labelEl, hintEl, warning, error, input };
    return row;
  }

  function button(label, kind, onclick) {
    const b = el('button', { type: 'button', class: kind, onclick }, label);
    buttons.push(b);
    return b;
  }

  function radios(name, options) {
    const group = el('div', { class: name === 'authMode' ? 'modes' : 'choice', role: 'radiogroup', 'aria-label': 'Sign-in mode' });
    for (const option of options) {
      const input = el('input', { type: 'radio', name, value: option.id });
      input.checked = values[name] === option.id;
      input.addEventListener('change', () => {
        values[name] = option.id;
        clearMessages(name);
        update();
      });
      group.append(
        el(
          'label',
          { class: name === 'authMode' ? 'mode' : 'option' },
          input,
          option.detail ? el('span', { class: 'text' }, el('span', { class: 'title' }, option.label), el('span', { class: 'detail' }, option.detail)) : option.label,
        ),
      );
    }
    fields[name] = { row: group, warning: el('div'), error: el('div', { class: 'msg error', role: 'alert' }) };
    return el('div', {}, group, fields[name].error);
  }

  function build() {
    app.replaceChildren();
    buttons.length = 0;
    const profileSelect = el('select', { id: 'profile', name: 'profile' });
    profileSelect.addEventListener('change', () => {
      values.profile = profileSelect.value;
      clearMessages('profile');
      update();
    });
    const allowAi = el('input', { type: 'checkbox', id: 'allowAi' });
    allowAi.checked = !!values.allowAi;
    allowAi.addEventListener('change', () => (values.allowAi = allowAi.checked));
    result = el('div', { class: 'result', hidden: true, 'aria-live': 'polite' });

    app.append(
      el(
        'div',
        { class: 'form' },
        el('h1', {}, init.editing ? `Edit ${values.name}` : 'Add Databricks SQL Connection'),
        el('p', { class: 'lead' }, 'Connection details are saved in VS Code. Secrets are stored only in your operating system\'s credential store.'),
        el('section', {}, field('name', 'Name', textInput('name', { placeholder: 'for example dev-spn or prod-me' }))),
        el(
          'section',
          {},
          el('h2', {}, 'Sign in to Databricks'),
          radios('authMode', init.modes),
          field('host', 'Workspace URL', textInput('host', { placeholder: 'https://adb-1234567890123456.7.azuredatabricks.net' })),
          field('tenantId', 'Tenant ID', textInput('tenantId', { placeholder: '00000000-0000-0000-0000-000000000000 or contoso.onmicrosoft.com' })),
          field('clientId', 'Client ID (application ID)', textInput('clientId', { placeholder: '00000000-0000-0000-0000-000000000000' })),
          field('secret', 'Client secret', textInput('secret', { type: 'password', autocomplete: 'new-password' })),
          field(
            'profile',
            'Databricks CLI profile',
            el('div', { class: 'inline' }, profileSelect, button('Reload', 'secondary', () => vscode.postMessage({ type: 'refreshProfiles' }))),
          ),
        ),
        el(
          'section',
          {},
          el('h2', {}, 'SQL warehouse'),
          field(
            'warehouseId',
            'Warehouse',
            el('div', { class: 'inline' }, textInput('warehouseId', { placeholder: 'Warehouse ID or HTTP path (/sql/1.0/warehouses/…)' }), button('Browse…', 'secondary', () => send('browse', { target: 'warehouse' }))),
            'Use Browse to pick one (signs in first). Queries run on this warehouse; a stopped warehouse starts when you run a query.',
          ),
        ),
        el(
          'section',
          {},
          el('h2', {}, 'Default catalog and schema'),
          el(
            'div',
            { class: 'two' },
            field('catalog', 'Catalog (optional)', textInput('catalog', { placeholder: 'workspace default' })),
            field('schema', 'Schema (optional)', textInput('schema', { placeholder: 'default' })),
          ),
          el('div', { class: 'inline' }, button('Browse Catalogs…', 'secondary', () => send('browse', { target: 'catalog' }))),
          el('p', { class: 'hint' }, 'New SQL files start here. Each file can switch with USE CATALOG / USE SCHEMA or "Set Catalog and Schema".'),
        ),
        init.mcpEnabled
          ? el(
              'section',
              {},
              el('h2', {}, 'AI agents'),
              el(
                'label',
                { class: 'checkbox', for: 'allowAi' },
                allowAi,
                el('span', {}, 'Let AI agents (GitHub Copilot and other MCP clients) query this connection. Queries are read-only unless you turn on AI writes. Leave this off for production.'),
              ),
            )
          : null,
        result,
        el(
          'div',
          { class: 'actions' },
          button('Save & Connect', 'primary', () => send('save', { connect: true })),
          button('Save', 'secondary', () => send('save', { connect: false })),
          button('Test Connection', 'secondary', () => send('test')),
          el('span', { class: 'spacer' }),
          button('Cancel', 'secondary', () => vscode.postMessage({ type: 'cancel' })),
        ),
      ),
    );
    fillProfiles();
    update();
    const first = init.editing ? null : fields.name.input;
    if (first) first.focus();
  }

  function fillProfiles() {
    const select = fields.profile && fields.profile.input;
    if (!select) return;
    select.replaceChildren(el('option', { value: '' }, init.profiles.length ? 'Choose a profile…' : 'No profiles found'));
    for (const p of init.profiles) {
      const option = el('option', { value: p.name }, `${p.name} — ${p.host || 'no host'} (${p.kind})`);
      option.selected = p.name === values.profile;
      select.append(option);
    }
    update();
  }

  /** Shows only the fields the chosen sign-in mode needs. */
  function update() {
    const used = MODE_FIELDS[values.authMode] || [];
    for (const name of AUTH_FIELDS) {
      fields[name].row.hidden = !used.includes(name);
    }
    fields.warehouseId.hintEl.textContent = values.warehouseName
      ? `${values.warehouseName}. Queries run on this warehouse; a stopped warehouse starts when you run a query.`
      : 'Use Browse to pick one (signs in first). Queries run on this warehouse; a stopped warehouse starts when you run a query.';

    const azureSpn = values.authMode === 'azure-spn';
    fields.tenantId.labelEl.textContent = azureSpn ? 'Tenant ID' : 'Tenant ID (optional)';
    fields.tenantId.hintEl.textContent = azureSpn ? 'The Directory (tenant) ID of the app registration.' : 'Leave empty to use your default tenant.';
    fields.secret.labelEl.textContent = azureSpn ? 'Client secret' : 'OAuth secret';
    const keep = init.savedSecretMode === values.authMode;
    fields.secret.input.placeholder = keep ? 'Saved. Leave empty to keep it.' : '';
    fields.secret.hintEl.textContent = azureSpn
      ? 'The secret VALUE from the Azure portal (Certificates & secrets), not its ID.'
      : 'A secret generated in Databricks for this service principal (often starts with "dose").';
    const profile = init.profiles.find((p) => p.name === values.profile);
    fields.profile.hintEl.textContent = profile ? `From ${profile.file}` : 'Profiles from ~/.databrickscfg, and DATABRICKS_CONFIG_FILE if set.';
    const overrides = init.overrideVars || [];
    fields.profile.warning.textContent = overrides.length
      ? `These environment variables are set in VS Code and can override the profile: ${overrides.join(', ')}. Test Connection shows who you really sign in as.`
      : '';
  }

  function syncInputs() {
    for (const [name, f] of Object.entries(fields)) {
      if (f.input && f.input.tagName === 'INPUT' && f.input.type !== 'radio' && f.input.type !== 'checkbox') {
        f.input.value = values[name] == null ? '' : String(values[name]);
      }
    }
  }

  function clearMessages(name) {
    const f = fields[name];
    if (!f) return;
    f.error.textContent = '';
    f.warning.textContent = '';
    if (f.input) f.input.removeAttribute('aria-invalid');
  }

  function showErrors(errors, warnings) {
    let first = null;
    for (const name of Object.keys(fields)) {
      clearMessages(name);
      const f = fields[name];
      if (errors[name]) {
        f.error.textContent = errors[name];
        if (f.input) f.input.setAttribute('aria-invalid', 'true');
        if (!first && !f.row.hidden) first = f;
      }
      if (warnings[name]) f.warning.textContent = warnings[name];
    }
    if (first) {
      const details = first.row.closest('details');
      if (details) details.open = true;
      first.row.scrollIntoView({ block: 'center' });
      if (first.input) first.input.focus();
    }
  }

  function setBusy(what) {
    for (const b of buttons) b.disabled = !!what;
    if (what) {
      result.hidden = false;
      result.className = 'result busy';
      result.replaceChildren(el('div', { class: 'line' }, BUSY_TEXT[what] || 'Working…'));
    } else if (result.classList.contains('busy')) {
      result.hidden = true;
    }
  }

  function showResult(m) {
    result.hidden = false;
    result.className = m.ok ? 'result ok' : 'result fail';
    const lines = (m.lines || []).map((line) => el('div', { class: 'line' }, `✓ ${line}`));
    result.replaceChildren(...lines);
    if (m.ok) {
      result.append(el('div', { class: 'line good' }, 'This connection works.'));
    } else {
      result.append(el('div', { class: 'line bad' }, `✗ ${m.message}`));
      if (m.hint) result.append(el('div', { class: 'line' }, m.hint));
      if (m.detail) result.append(el('details', {}, el('summary', {}, 'Details'), el('pre', {}, m.detail)));
      if (m.tls) result.append(el('div', { class: 'line' }, button('Set Up Corporate Certificate', 'secondary', () => vscode.postMessage({ type: 'setUpCertificate' }))));
    }
    if (m.warning) result.append(el('div', { class: 'line warn' }, `⚠ ${m.warning}`));
    result.scrollIntoView({ block: 'nearest' });
  }
})();
