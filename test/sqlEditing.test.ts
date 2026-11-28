import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogInfo, qualifiedName, quoteIdent, SchemaInfo, TableInfo } from '../src/catalog';
import { DatabricksApi } from '../src/databricksApi';
import { SchemaCache } from '../src/schemaCache';
import { CatalogView, completionContext, hoverText, nameAt, statementTokens, suggest, tableRefs } from '../src/sqlAssist';
import { splitStatements, statementAt, tokenize } from '../src/sqlText';

/** Text with a | marking the cursor. */
function at(textWithCursor: string): { text: string; offset: number } {
  const offset = textWithCursor.indexOf('|');
  return { text: textWithCursor.replace('|', ''), offset };
}

test('statements carry their offsets, from the first comment or code to just after the semicolon', () => {
  const sql = '-- users\nSELECT 1;\n\n  SELECT 2 -- two\n;\nSELECT 3';
  const s = splitStatements(sql);
  assert.deepEqual(
    s.map((x) => sql.slice(x.start, x.end)),
    ['-- users\nSELECT 1;', 'SELECT 2 -- two\n;', 'SELECT 3'],
  );
  assert.deepEqual(s.map((x) => x.text), ['-- users\nSELECT 1', 'SELECT 2 -- two', 'SELECT 3']);
});

test('statementAt: inside, right after the semicolon, in gaps, before the first and after the last', () => {
  const sql = 'SELECT 1;\nSELECT 2;   \n\nSELECT 3';
  const pick = (offset: number) => statementAt(sql, offset)?.code;
  assert.equal(pick(3), 'SELECT 1');
  assert.equal(pick(9), 'SELECT 1', 'just after ;');
  assert.equal(pick(sql.indexOf('2;') + 4), 'SELECT 2', 'trailing spaces on the same line');
  assert.equal(pick(sql.indexOf('\n\n') + 1), 'SELECT 3', 'blank line goes to the next statement');
  assert.equal(pick(sql.length), 'SELECT 3', 'end of a file without a final semicolon');
  assert.equal(statementAt('\n\n  SELECT 1;', 0)?.code, 'SELECT 1', 'before the first statement');
  assert.equal(statementAt('SELECT 1;\n-- the end\n', 15)?.code, 'SELECT 1', 'trailing comment');
  assert.equal(statementAt('-- nothing\n', 3), undefined);
  assert.equal(statementAt("SELECT ';'; SELECT 2", 4)?.code, "SELECT ';'", 'semicolons inside strings do not split');
});

test('every character belongs to one token', () => {
  const sql = "SELECT 'a\\'b', \"x;y\", `Q``x`, r'\\d+' -- c\n/* a /* b */ */ ;";
  const tokens = tokenize(sql);
  assert.equal(tokens[0].start, 0);
  for (let i = 1; i < tokens.length; i++) {
    assert.equal(tokens[i].start, tokens[i - 1].end);
  }
  assert.equal(tokens[tokens.length - 1].end, sql.length);
  assert.equal(tokens.filter((t) => t.type === 'semicolon').length, 1, 'only the last ; is real');
});

test('completion context: tables after FROM/JOIN/DESCRIBE, members after a dot, nothing in strings or comments', () => {
  const ctx = (s: string) => {
    const { text, offset } = at(s);
    return completionContext(text, offset);
  };
  assert.deepEqual(ctx('SELECT * FROM |'), { kind: 'table', prefix: '' });
  assert.deepEqual(ctx('SELECT * FROM tri|'), { kind: 'table', prefix: 'tri' });
  assert.deepEqual(ctx('SELECT * FROM a JOIN |'), { kind: 'table', prefix: '' });
  assert.deepEqual(ctx('SELECT * FROM a x, |'), { kind: 'table', prefix: '' });
  assert.deepEqual(ctx('DESCRIBE |'), { kind: 'table', prefix: '' });
  assert.deepEqual(ctx('OPTIMIZE |'), { kind: 'table', prefix: '' });
  assert.deepEqual(ctx('SELECT f(a, |'), { kind: 'any', prefix: '' }, 'a comma inside a function call is not a FROM list');
  assert.deepEqual(ctx('SELECT t.| FROM trips t'), { kind: 'member', qualifier: ['t'], prefix: '' });
  assert.deepEqual(ctx('SELECT * FROM samples.|'), { kind: 'member', qualifier: ['samples'], prefix: '' });
  assert.deepEqual(ctx('SELECT * FROM samples.nyctaxi.tr|'), { kind: 'member', qualifier: ['samples', 'nyctaxi'], prefix: 'tr' });
  assert.deepEqual(ctx('SELECT samples.nyctaxi.trips.| FROM x'), { kind: 'member', qualifier: ['samples', 'nyctaxi', 'trips'], prefix: '' });
  assert.deepEqual(ctx('SELECT `My Table`.|'), { kind: 'member', qualifier: ['My Table'], prefix: '' });
  assert.deepEqual(ctx("SELECT 'FROM |"), { kind: 'none' });
  assert.deepEqual(ctx('SELECT "FROM |'), { kind: 'none' }, 'double quotes are strings in Databricks SQL');
  assert.deepEqual(ctx('SELECT 1 -- FROM |'), { kind: 'none' });
  assert.deepEqual(ctx('SELECT na|'), { kind: 'any', prefix: 'na' });
  assert.deepEqual(ctx('SELECT 1; SELECT * FROM |'), { kind: 'table', prefix: '' }, 'only the current statement counts');
});

test('table references with aliases, three-part names, backticks, lists and MERGE', () => {
  const refs = (sql: string) => tableRefs(sql, tokenize(sql));
  assert.deepEqual(refs('SELECT * FROM trips t JOIN samples.nyctaxi.zones AS z ON z.id = t.zone'), [
    { table: 'trips', alias: 't' },
    { catalog: 'samples', schema: 'nyctaxi', table: 'zones', alias: 'z' },
  ]);
  assert.deepEqual(refs('select * from sales.orders, `my table` m where 1=1'), [
    { schema: 'sales', table: 'orders', alias: undefined },
    { table: 'my table', alias: 'm' },
  ]);
  assert.deepEqual(refs('UPDATE main.s.items SET x = 1'), [{ catalog: 'main', schema: 's', table: 'items', alias: undefined }]);
  assert.deepEqual(refs('INSERT INTO TABLE s.items (name) VALUES (1)'), [{ schema: 's', table: 'items', alias: undefined }]);
  assert.deepEqual(refs('MERGE INTO target t USING source s ON t.id = s.id'), [
    { table: 'target', alias: 't' },
    { table: 'source', alias: 's' },
  ]);
  assert.deepEqual(refs('SELECT * FROM range(10) r'), [], 'table-valued functions are not tables');
  assert.deepEqual(refs('SELECT * FROM (SELECT 1) s'), []);
  assert.deepEqual(refs('SELECT * FROM a JOIN b USING (id)'), [
    { table: 'a', alias: undefined },
    { table: 'b', alias: undefined },
  ]);
  assert.deepEqual(refs('SELECT * FROM t VERSION AS OF 3'), [{ table: 't', alias: undefined }], 'time travel is not an alias');
});

const CATALOGS: CatalogInfo[] = [{ name: 'main' }, { name: 'samples', comment: 'Sample data' }];
const SCHEMAS: Record<string, SchemaInfo[]> = {
  main: [{ name: 'default', catalog: 'main' }, { name: 'sales', catalog: 'main' }],
  samples: [{ name: 'nyctaxi', catalog: 'samples' }],
};
const TABLES: Record<string, TableInfo[]> = {
  'main.default': [
    { catalog: 'main', schema: 'default', name: 'items', type: 'MANAGED' },
    { catalog: 'main', schema: 'default', name: 'order', type: 'VIEW' },
  ],
  'main.sales': [{ catalog: 'main', schema: 'sales', name: 'orders', type: 'MANAGED', comment: 'All orders' }],
  'samples.nyctaxi': [{ catalog: 'samples', schema: 'nyctaxi', name: 'trips', type: 'MANAGED', format: 'DELTA' }],
};
const DETAILS: Record<string, TableInfo> = {
  'main.default.items': {
    ...TABLES['main.default'][0],
    columns: [
      { name: 'id', type: 'bigint', nullable: false, position: 0 },
      { name: 'name', type: 'string', nullable: true, comment: 'Display name', position: 1 },
    ],
  },
  'main.sales.orders': {
    ...TABLES['main.sales'][0],
    columns: [
      { name: 'order_id', type: 'bigint', nullable: false },
      { name: 'Amount', type: 'decimal(10,2)', nullable: true },
      { name: 'order date', type: 'date', nullable: true, partitionIndex: 0 },
    ],
  },
  'samples.nyctaxi.trips': {
    ...TABLES['samples.nyctaxi'][0],
    columns: [
      { name: 'fare_amount', type: 'double', nullable: true },
      { name: 'pickup_zip', type: 'int', nullable: true },
    ],
  },
};

function view(current: { catalog?: string; schema?: string } = { catalog: 'main', schema: 'default' }): CatalogView {
  return {
    current: () => current,
    catalogs: async () => CATALOGS,
    schemas: async (c) => SCHEMAS[c.toLowerCase()] ?? [],
    tables: async (c, s) => TABLES[`${c}.${s}`.toLowerCase()] ?? [],
    table: async (c, s, t) => {
      const found = DETAILS[`${c}.${s}.${t}`.toLowerCase()];
      if (!found) throw new Error('not found');
      return found;
    },
  };
}

async function suggestAt(s: string, current?: { catalog?: string; schema?: string }) {
  const { text, offset } = at(s);
  return suggest(completionContext(text, offset), tableRefs(text, statementTokens(text, offset).all), view(current));
}

test('quoting: backticks only when needed, and three-part names', () => {
  assert.equal(quoteIdent('trips'), 'trips');
  assert.equal(quoteIdent('order'), '`order`', 'reserved word');
  assert.equal(quoteIdent('my table'), '`my table`');
  assert.equal(quoteIdent('a`b'), '`a``b`');
  assert.equal(qualifiedName('main', 'my-schema', 'trips'), 'main.`my-schema`.trips');
  assert.equal(qualifiedName('main', undefined, 'x'), 'main.x');
});

test('suggestions: columns through aliases, tables of catalog.schema, schemas of a catalog, quoting', async () => {
  const byAlias = await suggestAt('SELECT o.| FROM sales.orders o');
  assert.deepEqual(byAlias.map((s) => [s.label, s.insertText]), [['order_id', 'order_id'], ['Amount', 'Amount'], ['order date', '`order date`']]);
  const threePart = await suggestAt('SELECT * FROM samples.nyctaxi.|');
  assert.deepEqual(threePart.map((s) => s.label), ['trips']);
  const ofCatalog = await suggestAt('SELECT * FROM samples.|');
  assert.deepEqual(ofCatalog.filter((s) => s.kind === 'schema').map((s) => s.label), ['nyctaxi']);
  const ofSchema = await suggestAt('SELECT * FROM sales.|');
  assert.deepEqual(ofSchema.map((s) => s.label), ['orders'], 'a schema of the current catalog');
  const columns = await suggestAt('SELECT samples.nyctaxi.trips.| FROM samples.nyctaxi.trips');
  assert.deepEqual(columns.map((s) => s.label), ['fare_amount', 'pickup_zip']);
  const upper = await suggestAt('SELECT O.| FROM SALES.ORDERS o');
  assert.equal(upper.length, 3, 'names are case-insensitive');
});

test('suggestions after FROM: tables of the current schema, its catalog\'s schemas, then catalogs', async () => {
  const tables = await suggestAt('SELECT * FROM |');
  assert.deepEqual(
    tables.map((s) => `${s.kind}:${s.insertText}`),
    ['table:items', 'view:`order`', 'schema:default', 'schema:sales', 'catalog:main', 'catalog:samples'],
  );
  const noContext = await suggestAt('SELECT * FROM |', {});
  assert.deepEqual(noContext.map((s) => s.kind), ['catalog', 'catalog'], 'without a current catalog, only catalogs');
});

test('suggestions anywhere else: columns of the tables in the statement first, then names and keywords', async () => {
  const items = await suggestAt('SELECT | FROM items');
  assert.equal(items[0].kind, 'column');
  assert.equal(items[0].label, 'id');
  assert.ok(items.some((s) => s.kind === 'keyword' && s.label === 'QUALIFY'));
  assert.deepEqual(await suggestAt("SELECT 'x|' FROM items"), []);
  assert.deepEqual(await suggestAt('SELECT nope.| FROM items'), []);
});

test('hover: tables, aliases, three-part names and columns', async () => {
  const hover = async (s: string) => {
    const { text, offset } = at(s);
    const target = nameAt(text, offset);
    return target ? hoverText(target, tableRefs(text, statementTokens(text, offset).all), view()) : undefined;
  };
  const table = await hover('SELECT * FROM ite|ms');
  assert.match(table ?? '', /main\\\.default\\\.items\*\* · table/);
  assert.match(table ?? '', /id +bigint +NOT NULL/);
  const viaThree = await hover('SELECT * FROM samples.nyctaxi.tr|ips');
  assert.match(viaThree ?? '', /samples\\\.nyctaxi\\\.trips\*\* · table · delta/);
  const column = await hover('SELECT o.Am|ount FROM sales.orders o');
  assert.match(column ?? '', /`decimal\(10,2\)` · nullable/);
  const partition = await hover('SELECT o.`order d|ate` FROM sales.orders o');
  assert.match(partition ?? '', /partition column/);
  const plain = await hover('SELECT na|me FROM items');
  assert.match(plain ?? '', /items\\\.name\*\* `string` · nullable\n\nDisplay name/);
  assert.equal(await hover('SELECT 1 + |  2'), undefined);
});

test('schema cache: loads once per name, retries after a failure, and can be invalidated', async () => {
  let now = 0;
  const calls: string[] = [];
  let fail = true;
  const api = {
    listCatalogs: async () => {
      calls.push('catalogs');
      if (fail) {
        fail = false;
        throw new Error('connection reset');
      }
      return CATALOGS;
    },
    listSchemas: async (c: string) => (calls.push(`schemas:${c}`), SCHEMAS[c]),
    listTables: async (c: string, s: string) => (calls.push(`tables:${c}.${s}`), TABLES[`${c}.${s}`]),
    getTable: async (c: string, s: string, t: string) => (calls.push(`table:${c}.${s}.${t}`), DETAILS[`${c}.${s}.${t}`]),
  };
  const cache = new SchemaCache(async () => api as unknown as DatabricksApi, 60_000, () => now);
  const v = cache.view('c1', () => ({ catalog: 'main' }));
  await assert.rejects(v.catalogs(), /connection reset/);
  await v.catalogs();
  await v.catalogs();
  await v.schemas('main');
  await v.schemas('MAIN');
  await v.tables('main', 'sales');
  await v.table('main', 'sales', 'orders');
  await v.table('main', 'sales', 'orders');
  assert.deepEqual(calls, ['catalogs', 'catalogs', 'schemas:main', 'tables:main.sales', 'table:main.sales.orders']);
  cache.invalidate('c1');
  await v.catalogs();
  now = 120_000;
  await v.schemas('main');
  assert.deepEqual(calls.slice(5), ['catalogs', 'schemas:main'], 'reloaded after invalidate and after the TTL');
});
