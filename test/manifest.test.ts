import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { TOOLS } from '../src/ai/tools';

const root = path.join(__dirname, '..', '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

function normalize(schema: Record<string, unknown>): unknown {
  const { $schema: _s, additionalProperties: _a, ...rest } = schema;
  const props = (rest.properties ?? {}) as Record<string, Record<string, unknown>>;
  const properties = Object.fromEntries(
    Object.entries(props).map(([k, v]) => {
      const { minimum: _min, maximum: _max, ...p } = v;
      return [k, p];
    }),
  );
  const required = rest.required as string[] | undefined;
  return { type: 'object', properties, ...(required?.length ? { required: [...required].sort() } : {}) };
}

test('every MCP tool has a matching Language Model Tool in package.json with the same input schema', () => {
  const contributed = pkg.contributes.languageModelTools as Array<{ name: string; inputSchema: Record<string, unknown>; modelDescription: string }>;
  assert.equal(contributed.length, TOOLS.length);
  for (const tool of TOOLS) {
    const lm = contributed.find((t) => t.name === `dbsql_${tool.name}`);
    assert.ok(lm, `missing languageModelTools entry for ${tool.name}`);
    assert.equal(lm.modelDescription, tool.description, `${tool.name} description differs`);
    const fromZod = z.toJSONSchema(z.object(tool.inputSchema)) as Record<string, unknown>;
    assert.deepEqual(normalize(lm.inputSchema), normalize(fromZod), `${tool.name} schema differs`);
  }
});

test('every contributed command is registered, and every registered command is contributed', () => {
  const source = readFileSync(path.join(root, 'src', 'commands.ts'), 'utf8');
  const registered = new Set([...source.matchAll(/'(dbsqlWorkbench\.[A-Za-z]+)': \(/g)].map((m) => m[1]));
  const contributed = new Set((pkg.contributes.commands as Array<{ command: string }>).map((c) => c.command));
  assert.deepEqual([...registered].sort(), [...contributed].sort());
});

test('no setting can hold a secret, and security settings cannot be set by a workspace', () => {
  const props = pkg.contributes.configuration.properties as Record<string, { scope?: string }>;
  for (const key of Object.keys(props)) {
    assert.doesNotMatch(key, /secret|password|token/i, key);
  }
  for (const key of ['dbsqlWorkbench.mcp.allowWrites', 'dbsqlWorkbench.mcp.allowedConnections']) {
    assert.equal(props[key].scope, 'application', key);
  }
  for (const key of ['dbsqlWorkbench.databricksCliPath', 'dbsqlWorkbench.tls.caFile']) {
    assert.equal(props[key].scope, 'machine', key);
  }
});

test('cannot be published to npm by accident, and activates only on demand', () => {
  assert.equal(pkg.private, true);
  assert.deepEqual(pkg.activationEvents, []);
  assert.equal(pkg.contributes.mcpServerDefinitionProviders[0].id, 'dbsqlWorkbench.mcp');
});

test('has what the Marketplace needs', () => {
  assert.equal(pkg.publisher, 'notsujansharma');
  assert.equal(pkg.license, 'MIT');
  assert.match(pkg.repository.url, /^https:\/\/github\.com\//);
  assert.ok(readFileSync(path.join(root, pkg.icon)).length > 0);
  assert.ok(readFileSync(path.join(root, 'LICENSE'), 'utf8').startsWith('MIT License'));
});

test('every menu, view and welcome link points at a real command, and webview files exist', () => {
  const contributed = new Set((pkg.contributes.commands as Array<{ command: string }>).map((c) => c.command));
  for (const [menu, entries] of Object.entries(pkg.contributes.menus as Record<string, Array<{ command: string }>>)) {
    for (const entry of entries) {
      assert.ok(contributed.has(entry.command), `${menu} uses unknown command ${entry.command}`);
    }
  }
  for (const welcome of pkg.contributes.viewsWelcome as Array<{ contents: string }>) {
    for (const [, command] of welcome.contents.matchAll(/command:([\w.]+)/g)) {
      assert.ok(contributed.has(command), `welcome view links to unknown command ${command}`);
    }
  }
  const viewIds = Object.values(pkg.contributes.views as Record<string, Array<{ id: string }>>).flat().map((v) => v.id);
  assert.deepEqual(viewIds.sort(), ['dbsqlWorkbench.connections', 'dbsqlWorkbench.history', 'dbsqlWorkbench.results']);
  for (const file of ['media/sidebar.svg', 'media/results.js', 'media/results.css', 'media/form.js', 'media/form.css']) {
    assert.ok(readFileSync(path.join(root, file)).length > 0, file);
  }
  // Commands that need a sidebar item are hidden from the Command Palette.
  const hidden = new Set((pkg.contributes.menus.commandPalette as Array<{ command: string; when: string }>).filter((m) => m.when === 'false').map((m) => m.command));
  for (const id of ['useCatalogSchema', 'previewTable', 'newQueryForTable', 'showTableDdl', 'copyName']) {
    assert.ok(hidden.has(`dbsqlWorkbench.${id}`), id);
  }
});
