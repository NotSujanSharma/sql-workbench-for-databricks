import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkAiSql, isConnectionAllowed } from '../src/ai/guard';
import { describeToken, redact, registerSecret } from '../src/redact';
import { formatStatementResult, formatTable, toCsv, toStatementView } from '../src/results';
import { countStatements, errorOffset, firstKeyword, parseUse, splitStatements } from '../src/sqlText';
import { fakeJwt } from './helpers';

test('statement splitting understands Databricks quoting and comments', () => {
  assert.equal(countStatements('select 1'), 1);
  assert.equal(countStatements('select 1;'), 1);
  assert.equal(countStatements('select 1; select 2;'), 2);
  assert.equal(countStatements("select ';' as x; -- one; two\n"), 1);
  assert.equal(countStatements('select 1 /* ; /* nested ; */ ; */'), 1);
  assert.equal(countStatements('select "a;b" from t'), 1, 'double quotes are strings');
  assert.equal(countStatements("select 'it\\'s; fine'"), 1, 'backslash escapes');
  assert.equal(countStatements("select r'C:\\path\\'; select 2"), 2, 'raw strings end at the quote');
  assert.equal(countStatements('select `odd;name` from t'), 1, 'backtick identifiers');
  assert.equal(countStatements('select `a``b;` from t; select 2'), 2, 'doubled backticks');
  assert.equal(countStatements('-- only a comment\n/* and another */'), 0);
  assert.equal(splitStatements('select 1;  ')[0].text, 'select 1');
});

test('BEGIN ... END compound statements keep their semicolons', () => {
  const script = [
    'BEGIN',
    '  DECLARE total INT DEFAULT 0;',
    '  IF total = 0 THEN SET total = 1; END IF;',
    '  CASE WHEN total > 0 THEN SELECT 1; ELSE SELECT 2; END CASE;',
    '  WHILE total < 3 DO SET total = total + 1; END WHILE;',
    '  SELECT CASE WHEN total = 3 THEN "three" END AS t;',
    'END;',
    'SELECT 2;',
  ].join('\n');
  const statements = splitStatements(script);
  assert.equal(statements.length, 2);
  assert.match(statements[0].text, /^BEGIN[\s\S]*END$/);
  assert.equal(statements[1].text, 'SELECT 2');
  assert.equal(countStatements('BEGIN TRANSACTION; SELECT 1; COMMIT;'), 3, 'BEGIN TRANSACTION is not a block');
  assert.equal(countStatements('select case when x then 1 end; select 2'), 2, 'CASE outside a block does not matter');
});

test('firstKeyword skips comments and parentheses', () => {
  assert.equal(firstKeyword('-- hi\n/* x */ (select 1)'), 'SELECT');
  assert.equal(firstKeyword('  show tables'), 'SHOW');
  assert.equal(firstKeyword(''), '');
});

test('errorOffset reads "line N, pos M" from Databricks error messages', () => {
  const sql = 'SELECT *\nFORM trips';
  assert.equal(errorOffset(sql, "[PARSE_SYNTAX_ERROR] Syntax error at or near 'FORM'. SQLSTATE: 42601 (line 2, pos 0)"), 9);
  assert.equal(errorOffset('SELECT * FROM nope', '[TABLE_OR_VIEW_NOT_FOUND] The table or view `nope` cannot be found. SQLSTATE: 42P01; line 1 pos 14'), 14);
  assert.equal(errorOffset(sql, 'no position here'), undefined);
  assert.equal(errorOffset(sql, 'line 9, pos 0'), undefined);
});

test('parseUse understands every USE and SET CATALOG/SCHEMA form', () => {
  assert.deepEqual(parseUse('USE CATALOG main'), { catalog: 'main' });
  assert.deepEqual(parseUse('use schema sales'), { schema: 'sales' });
  assert.deepEqual(parseUse('USE DATABASE sales'), { schema: 'sales' });
  assert.deepEqual(parseUse('USE sales'), { schema: 'sales' });
  assert.deepEqual(parseUse('USE SCHEMA `my cat`.`my-schema`'), { catalog: 'my cat', schema: 'my-schema' });
  assert.deepEqual(parseUse('use main.sales'), { catalog: 'main', schema: 'sales' });
  assert.deepEqual(parseUse("SET CATALOG 'dev'"), { catalog: 'dev' });
  assert.deepEqual(parseUse('-- switch\nUSE CATALOG prod'), { catalog: 'prod' });
  for (const sql of ['SELECT 1', 'SET spark.sql.ansi.enabled = true', 'USE CATALOG a.b', 'USE IDENTIFIER(:x)', 'USE a.b.c']) {
    assert.equal(parseUse(sql), undefined, sql);
  }
});

test('AI guard: one statement; anything that can change data needs the write path', () => {
  assert.deepEqual(checkAiSql('select 1;'), { ok: true, statement: 'select 1', mayWrite: false });
  assert.equal(checkAiSql('select 1; delete from t').ok, false);
  assert.equal(checkAiSql('').ok, false);
  assert.match((checkAiSql('USE CATALOG main') as { reason: string }).reason, /catalog and schema arguments/);
  for (const sql of ['SHOW TABLES IN main.sales', 'DESCRIBE TABLE EXTENDED t', 'EXPLAIN SELECT 1', 'WITH x AS (SELECT 1) SELECT * FROM x', 'VALUES (1)', 'SELECT comment, `update` FROM t']) {
    const r = checkAiSql(sql);
    assert.ok(r.ok && !r.mayWrite, sql);
  }
  for (const sql of [
    'INSERT INTO t VALUES (1)',
    'WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x',
    'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE',
    'CREATE OR REPLACE TABLE t AS SELECT 1',
    'OPTIMIZE t',
    'GRANT SELECT ON TABLE t TO `x`',
    'SET spark.sql.ansi.enabled = false',
    "SELECT http_request(conn => 'x', method => 'GET', path => '/')",
    'BEGIN SELECT 1; END',
    'CALL my_proc()',
  ]) {
    const r = checkAiSql(sql);
    assert.ok(r.ok && r.mayWrite, sql);
  }
  const quoted = checkAiSql("SELECT 'INSERT INTO t' AS s, `delete` FROM t");
  assert.ok(quoted.ok && !quoted.mayWrite, 'words in strings and quoted names are not keywords');
});

test('AI allow list', () => {
  assert.equal(isConnectionAllowed('Dev', ['dev']), true);
  assert.equal(isConnectionAllowed('prod', ['dev']), false);
  assert.equal(isConnectionAllowed('prod', ['*']), true);
  assert.equal(isConnectionAllowed('prod', []), false);
});

test('results: aligned table, numbers right-aligned, NULL shown', () => {
  const table = formatTable(
    [
      { name: 'id', type: 'INT' },
      { name: 'name', type: 'STRING' },
    ],
    [
      [1, 'alice'],
      [100, null],
    ],
  );
  assert.equal(table, [' id  | name', '-----+-------', '   1 | alice', ' 100 | NULL'].join('\n'));
});

test('results: summaries, and grid columns know which types are numbers', () => {
  assert.match(formatStatementResult({ command: 'SELECT', rowCount: 2, fields: [{ name: 'a', type: 'STRING' }], rows: [['x'], ['y']], truncated: false }), /\(2 rows\)$/);
  assert.match(formatStatementResult({ command: 'SELECT', rowCount: null, fields: [{ name: 'a', type: 'STRING' }], rows: [['x']], truncated: true }), /dbsqlWorkbench\.maxRows/);
  assert.equal(formatStatementResult({ command: 'CREATE', rowCount: null, fields: [], rows: [], truncated: false }), 'CREATE: OK');
  const view = toStatementView({
    command: 'SELECT',
    rowCount: 1,
    fields: [
      { name: 'n', type: 'DECIMAL(10,2)' },
      { name: 'b', type: 'BIGINT' },
      { name: 's', type: 'STRING' },
      { name: 'a', type: 'ARRAY<INT>' },
    ],
    rows: [['1.50', '9007199254740993', 'x', '[1,2]']],
    truncated: false,
  });
  assert.deepEqual(view.columns.map((c) => c.numeric), [true, true, false, false]);
  assert.equal(view.rows[0][1], '9007199254740993', 'big numbers stay exact');
});

test('CSV quoting', () => {
  assert.equal(toCsv([{ name: 'a', type: 'STRING' }, { name: 'b,c', type: 'STRING' }], [['x "y"', null], ['line\nbreak', 2]]), 'a,"b,c"\r\n"x ""y""",\r\n"line\nbreak",2\r\n');
});

test('redact removes JWTs, bearer tokens, passwords and registered secrets', () => {
  registerSecret('azure~secret~value~123');
  // Fake token-shaped values are built at runtime so secret scanners do not flag the source.
  const jwt = fakeJwt(1, { sub: 'abc' });
  const pat = ['dapi', '0123456789abcdef'.repeat(2)].join('');
  const out = redact(`token ${jwt} Authorization: Bearer abcdefghijklmnop12 password=hunter2 azure~secret~value~123 ${pat}`);
  for (const secret of [jwt, 'abcdefghijklmnop12', 'hunter2', 'azure~secret~value~123', pat]) {
    assert.ok(!out.includes(secret), `${secret} leaked: ${out}`);
  }
  assert.equal(describeToken('abcdef'), '<token, 6 chars>');
});
