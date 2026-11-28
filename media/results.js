// Databricks SQL results grid. Runs inside a VS Code webview; data arrives by postMessage.
// Every value is inserted as text (never as HTML).
(function () {
  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');
  const MAX_RENDERED_ROWS = 10000;
  let state = { status: 'empty' };
  let ui = Object.assign({ runId: -1, tab: 0, sort: null }, vscode.getState() || {});
  let timer;

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || message.type !== 'state') {
      return;
    }
    state = message.state;
    if (state.runId !== ui.runId) {
      ui = { runId: state.runId, tab: 0, sort: null };
      vscode.setState(ui);
    }
    render();
  });
  vscode.postMessage({ type: 'ready' });

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'onclick') node.addEventListener('click', value);
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function setUi(changes) {
    ui = Object.assign({}, ui, changes);
    vscode.setState(ui);
    render();
  }

  function header(status) {
    return el(
      'div',
      { class: 'header' },
      el('span', { class: 'title' }, state.title),
      el('span', { class: 'subtitle' }, state.subtitle),
      el('span', { class: 'spacer' }),
      status,
    );
  }

  function render() {
    clearInterval(timer);
    app.replaceChildren();
    if (state.status === 'empty') {
      app.append(
        el(
          'div',
          { class: 'empty' },
          'Run SQL with Ctrl+Enter (Cmd+Enter on macOS), or preview a table from the Databricks SQL sidebar. Results appear here.',
        ),
      );
      return;
    }
    if (state.status === 'running') {
      const clock = el('span', { class: 'status' }, 'Running…');
      const tick = () => (clock.textContent = `Running… ${Math.floor((Date.now() - state.startedAt) / 1000)} s`);
      tick();
      timer = setInterval(tick, 1000);
      const cancel = state.cancellable ? el('button', { class: 'primary', onclick: () => vscode.postMessage({ type: 'cancel' }) }, 'Cancel') : null;
      app.append(header(el('span', { class: 'status-group' }, clock, cancel)));
      return;
    }
    if (state.status === 'error') {
      app.append(header(el('span', { class: 'status failed' }, `Failed after ${state.elapsedMs} ms`)), el('pre', { class: 'error' }, state.error));
      if (state.hint) {
        app.append(el('div', { class: 'hint' }, state.hint));
      }
      return;
    }
    const statements = state.statements || [];
    const count = statements.length;
    app.append(header(el('span', { class: 'status' }, `${count === 1 ? '1 statement' : `${count} statements`} · ${state.elapsedMs} ms`)));
    if (count === 0) {
      app.append(el('div', { class: 'empty' }, 'Nothing to run: the text only has comments.'));
      return;
    }
    const tab = Math.min(ui.tab, count - 1);
    if (count > 1) {
      app.append(
        el(
          'div',
          { class: 'tabs', role: 'tablist' },
          ...statements.map((s, i) =>
            el('button', { class: i === tab ? 'tab active' : 'tab', role: 'tab', 'aria-selected': i === tab ? 'true' : 'false', onclick: () => setUi({ tab: i, sort: null }) }, s.columns.length ? `${i + 1}. ${s.command} · ${s.summary}` : `${i + 1}. ${s.summary}`),
          ),
        ),
      );
    }
    app.append(renderStatement(statements[tab], tab));
  }

  function renderStatement(s, index) {
    const wrap = el('div', { class: 'statement' });
    if (!s.columns.length) {
      wrap.append(el('div', { class: 'message' }, s.summary));
      return wrap;
    }
    const shown = Math.min(s.rows.length, MAX_RENDERED_ROWS);
    wrap.append(
      el(
        'div',
        { class: 'toolbar' },
        el('span', {}, s.summary),
        s.truncated ? el('span', { class: 'note' }, 'More rows are available (limit: dbsqlWorkbench.maxRows).') : null,
        shown < s.rows.length ? el('span', { class: 'note' }, `Showing the first ${shown.toLocaleString()} here; Copy as CSV copies all ${s.rows.length.toLocaleString()}.`) : null,
        el('span', { class: 'spacer' }),
        el('button', { onclick: () => vscode.postMessage({ type: 'copyCsv', index }) }, 'Copy as CSV'),
      ),
      el('div', { class: 'grid-wrap' }, grid(s, shown)),
    );
    return wrap;
  }

  function compare(a, b, numeric) {
    if (a === b) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    if (numeric || (typeof a === 'number' && typeof b === 'number')) {
      const x = Number(a);
      const y = Number(b);
      if (!Number.isNaN(x) && !Number.isNaN(y)) return x - y;
    }
    return String(a).localeCompare(String(b), undefined, { numeric: true });
  }

  function grid(s, shown) {
    let order = s.rows.map((_, i) => i);
    if (ui.sort) {
      const { col, dir } = ui.sort;
      const numeric = s.columns[col] && s.columns[col].numeric;
      order.sort((i, j) => {
        const a = s.rows[i][col];
        const b = s.rows[j][col];
        // NULLs stay at the bottom in both directions.
        if (a === null || b === null) return (a === null) - (b === null) || i - j;
        return dir * compare(a, b, numeric) || i - j;
      });
    }
    order = order.slice(0, shown);
    const head = el(
      'tr',
      {},
      el('th', { class: 'rownum' }, '#'),
      ...s.columns.map((c, col) => {
        const sorted = ui.sort && ui.sort.col === col ? (ui.sort.dir > 0 ? ' ▲' : ' ▼') : '';
        return el(
          'th',
          {
            class: c.numeric ? 'num' : undefined,
            title: `${c.name} (${c.type}). Click to sort.`,
            onclick: () => setUi({ sort: ui.sort && ui.sort.col === col ? (ui.sort.dir > 0 ? { col, dir: -1 } : null) : { col, dir: 1 } }),
          },
          c.name,
          el('span', { class: 'type' }, c.type),
          sorted,
        );
      }),
    );
    const body = el('tbody');
    for (const r of order) {
      const row = s.rows[r];
      const tr = el('tr', {}, el('td', { class: 'rownum' }, r + 1));
      s.columns.forEach((c, col) => {
        const value = row[col];
        if (value === null) {
          tr.append(el('td', { class: c.numeric ? 'num' : undefined }, el('span', { class: 'null' }, 'NULL')));
          return;
        }
        const text = String(value);
        const display = text.replace(/\r?\n/g, '↵').replace(/\t/g, ' ');
        tr.append(el('td', { class: c.numeric || typeof value === 'number' ? 'num' : undefined, title: text.length > 60 || text !== display ? text.slice(0, 4000) : undefined }, display));
      });
      body.append(tr);
    }
    return el('table', {}, el('thead', {}, head), body);
  }
})();
