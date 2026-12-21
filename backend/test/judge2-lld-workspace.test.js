// tests: loading the reader's files into a Workspace (plan phase L3): .py parsed in Pyodide, .yaml with the yaml
// package, .sql/.cql split into statements with line numbers, every error with file and line.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { getPythonRuntime } = require('./judge2LldKit')
const { loadWorkspace, pathError, MAX_FILE_BYTES } = require('../judge2/lld/load/workspace')
const { splitStatements } = require('../judge2/lld/load/sqlStatements')

let rt
before(async () => { rt = await getPythonRuntime() })

// Why a counting wrapper: the plan says to parse all .py files in one Pyodide call, and only a spy can prove it.
function spyRuntime() {
  const calls = []
  return { calls, parseFiles: (files) => { calls.push(Object.keys(files)); return rt.parseFiles(files) } }
}

// Why: the three kinds of file must land in their own place with their content intact.
test('a clean workspace puts each kind of file in its own bucket', async () => {
  const ws = await loadWorkspace({
    'link_server.py': 'def handle(request):\n    return {}\n',
    'lib/util.py': 'X = 1\n',
    'lb.yaml': 'algorithm: round_robin\nhealth:\n  interval_s: 5\n',
    'schema.sql': 'CREATE TABLE links (code TEXT PRIMARY KEY);\nCREATE INDEX i ON links (code);\n',
    'schema.cql': 'CREATE TABLE t (id uuid PRIMARY KEY);\n',
    'notes.txt': 'hello',
  }, { runtime: rt })
  assert.strictEqual(ws.ok, true)
  assert.deepStrictEqual(ws.errors, [])
  assert.deepStrictEqual(Object.keys(ws.python).sort(), ['lib/util.py', 'link_server.py'])
  assert.strictEqual(ws.python['lib/util.py'].moduleName, 'lib.util')
  assert.deepStrictEqual(ws.config['lb.yaml'].data, { algorithm: 'round_robin', health: { interval_s: 5 } })
  assert.strictEqual(ws.sql['schema.sql'].statements.length, 2)
  assert.strictEqual(ws.sql['schema.cql'].dialect, 'cql')
  assert.deepStrictEqual(ws.other, ['notes.txt'])
})

// Why: the reader needs file, line, column and message to fix a syntax error; and a file that does not parse must
// not be treated as a module later.
test('a Python syntax error becomes a Compile Error record with file, line, column and message', async () => {
  const ws = await loadWorkspace({ 'a.py': 'x = 1\ndef f(:\n    pass\n', 'b.py': 'y = 2\n' }, { runtime: rt })
  assert.strictEqual(ws.ok, false)
  const [err] = ws.errors
  assert.strictEqual(err.kind, 'compile')
  assert.strictEqual(err.verdict, 'Compile Error')
  assert.strictEqual(err.file, 'a.py')
  assert.strictEqual(err.line, 2)
  assert.strictEqual(typeof err.column, 'number')
  assert.ok(err.message.length > 0)
  assert.deepStrictEqual(Object.keys(ws.python), ['b.py'])
})

// Why: a file that breaks a sandbox rule is reported at load time with its line, before any test runs.
test('a sandbox rule violation is reported with file and line', async () => {
  const ws = await loadWorkspace({ 'app.py': 'import json\nimport os\n' }, { runtime: rt })
  assert.strictEqual(ws.ok, false)
  assert.deepStrictEqual(ws.errors.map((e) => [e.kind, e.file, e.line, e.rule]), [['rule', 'app.py', 2, 'import']])
  assert.strictEqual(ws.errors[0].verdict, 'Compile Error') // plan 23 section 4: stage 1 Build has one verdict for all build errors
  assert.match(ws.errors[0].message, /os reads files/)
})

// Why: crossing into Pyodide costs more than parsing a small file; the plan asks for one call for all .py files.
test('all .py files are parsed in one Pyodide call, and none when there are none', async () => {
  const spy = spyRuntime()
  await loadWorkspace({ 'a.py': 'x=1\n', 'b.py': 'y=2\n', 'c.py': 'z=3\n', 'cfg.yaml': 'a: 1\n' }, { runtime: spy })
  assert.strictEqual(spy.calls.length, 1)
  assert.deepStrictEqual(spy.calls[0].sort(), ['a.py', 'b.py', 'c.py'])
  const none = spyRuntime()
  await loadWorkspace({ 'cfg.yaml': 'a: 1\n' }, { runtime: none })
  assert.strictEqual(none.calls.length, 0)
})

// Why: YAML mistakes are the commonest error for a reader; each needs a line to point at.
test('YAML errors carry the line and column and a short message', async () => {
  const ws = await loadWorkspace({ 'lb.yaml': 'a: 1\nb: [1,\nc: x\n' }, { runtime: rt })
  assert.strictEqual(ws.ok, false)
  const [err] = ws.errors
  assert.deepStrictEqual([err.kind, err.verdict, err.file, err.line], ['yaml', 'Compile Error', 'lb.yaml', 3])
  assert.ok(!err.message.includes('\n'), 'the code excerpt is not repeated in the message')
  assert.strictEqual(ws.config['lb.yaml'].data, null)
})

// Why: a duplicated key silently keeps one value in most parsers; for a settings file that hides a copy-paste mistake.
test('a duplicated YAML key is an error on the second one', async () => {
  const ws = await loadWorkspace({ 'x.yaml': 'timeout_ms: 100\ntimeout_ms: 200\n' }, { runtime: rt })
  assert.deepStrictEqual(ws.errors.map((e) => [e.kind, e.line]), [['yaml', 2]])
})

// Why: an alias to a missing anchor fails at conversion time, not at parse time; it must still be a record, not a throw.
test('an unresolved YAML alias is an error record, not an exception', async () => {
  const ws = await loadWorkspace({ 'x.yaml': 'a: *missing\n' }, { runtime: rt })
  assert.strictEqual(ws.errors.length, 1)
  assert.strictEqual(ws.errors[0].kind, 'yaml')
})

// Why: an empty config file is legal (every field has a default); it must load as no data, not as an error.
test('an empty YAML file loads as null data', async () => {
  const ws = await loadWorkspace({ 'x.yaml': '' }, { runtime: rt })
  assert.strictEqual(ws.ok, true)
  assert.strictEqual(ws.config['x.yaml'].data, null)
})

// Why: L4's subset check reports "line 14 of schema.sql"; it needs the first line of each statement.
test('SQL is split into statements with line numbers', () => {
  const { statements, errors } = splitStatements(`-- schema
CREATE TABLE links (
  code TEXT PRIMARY KEY,
  url TEXT NOT NULL
);

/* an index
   for lookups; */
CREATE INDEX links_code ON links (code);
INSERT INTO links VALUES ('a;b', 'it''s');
SELECT 1`)
  assert.deepStrictEqual(errors, [])
  assert.deepStrictEqual(statements.map((s) => [s.line, s.endLine]), [[2, 5], [9, 9], [10, 10], [11, 11]])
  assert.match(statements[0].text, /^CREATE TABLE links \(/)
  assert.strictEqual(statements[2].text, "INSERT INTO links VALUES ('a;b', 'it''s')") // the `;` inside the string did not split
  assert.strictEqual(statements[3].text, 'SELECT 1') // a last statement without `;` is kept
})

// Why: a `;` inside a function body must not end the statement, or a PostgreSQL function would split into pieces.
test('SQL: dollar-quoted bodies and quoted names keep their semicolons', () => {
  const { statements, errors } = splitStatements('CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql;\nSELECT "a;b" FROM t;\n')
  assert.deepStrictEqual(errors, [])
  assert.strictEqual(statements.length, 2)
  assert.strictEqual(statements[1].text, 'SELECT "a;b" FROM t')
})

// Why: an unterminated string would swallow the rest of the file; it must be reported where it starts.
test('SQL: unterminated strings and comments are errors at their start', async () => {
  const bad = splitStatements("SELECT 'oops;\nSELECT 2;\n")
  assert.deepStrictEqual(bad.errors.map((e) => [e.line, e.column, e.message]), [[1, 8, 'unterminated string']])
  const comment = splitStatements('SELECT 1;\n/* never closed\n')
  assert.deepStrictEqual(comment.errors.map((e) => [e.line, e.message]), [[2, 'unterminated /* comment']])
  const ws = await loadWorkspace({ 's.sql': "SELECT 'oops;\n" }, { runtime: rt })
  assert.deepStrictEqual(ws.errors.map((e) => [e.kind, e.file, e.line]), [['sql', 's.sql', 1]])
})

// Why: a file of only comments has no statements; it must not produce an empty statement for L4 to choke on.
test('SQL: comment-only and empty files give no statements', () => {
  assert.deepStrictEqual(splitStatements('-- nothing\n/* here */\n').statements, [])
  assert.deepStrictEqual(splitStatements('').statements, [])
  assert.deepStrictEqual(splitStatements(';;;').statements, [])
})

// Why: the file names come from the reader; a name that climbs out of the project must never get past the loader,
// since later phases may write files to disk by name.
test('unsafe file names are refused', async () => {
  for (const bad of ['../x.py', '/etc/passwd', 'a//b.py', 'a\\b.py', 'C:/x.py', './x.py', '', 'a\0b.py']) {
    assert.ok(pathError(bad), JSON.stringify(bad))
  }
  assert.strictEqual(pathError('lib/util.py'), null)
  const ws = await loadWorkspace({ '../escape.py': 'x = 1\n', 'ok.py': 'y = 1\n' }, { runtime: rt })
  assert.deepStrictEqual(ws.errors.map((e) => [e.kind, e.file]), [['path', '../escape.py']])
  assert.deepStrictEqual(Object.keys(ws.python), ['ok.py'])
})

// Why: size caps protect the parsers and the server from one huge upload.
test('a file over the size cap is refused, not parsed', async () => {
  const ws = await loadWorkspace({ 'big.py': 'x = 1\n' + '#'.repeat(MAX_FILE_BYTES) }, { runtime: rt })
  assert.strictEqual(ws.errors[0].kind, 'size')
  assert.deepStrictEqual(Object.keys(ws.python), [])
})

// Why: `a.py` and `a/__init__.py` would both be the module `a`; Python would silently pick one.
test('two files that are the same module are an error', async () => {
  const ws = await loadWorkspace({ 'a.py': 'x = 1\n', 'a/__init__.py': 'y = 2\n' }, { runtime: rt })
  assert.strictEqual(ws.errors.length, 1)
  assert.strictEqual(ws.errors[0].kind, 'path')
  assert.match(ws.errors[0].message, /same module "a"/)
})

// Why: reader files import each other; an import of a file that is part of the workspace must not be flagged as a
// disallowed module by the load-time check.
test('imports between the reader\'s own files pass the rule check', async () => {
  const ws = await loadWorkspace({ 'app.py': 'import helpers\nfrom lib.util import X\n', 'helpers.py': 'A = 1\n', 'lib/util.py': 'X = 1\n' }, { runtime: rt })
  assert.strictEqual(ws.ok, true, JSON.stringify(ws.errors))
})

// Why: the same files must give the same errors in the same order on every run (the result is compared and stored).
test('errors come out in a stable order whatever order the files were given in', async () => {
  const files = { 'b.py': 'import os\n', 'a.py': 'import sys\n', 'c.yaml': 'k: [\n' }
  const one = await loadWorkspace(files, { runtime: rt })
  const two = await loadWorkspace(Object.fromEntries(Object.entries(files).reverse()), { runtime: rt })
  assert.deepStrictEqual(one.errors, two.errors)
})

// Why: the parts check a YAML file's meaning in Python, which sees only parsed data; the loader's line map (every key
// and list item by dotted path) is how a refused setting is reported at its line (L4b, base.py config_line).
test('a YAML file carries the line of every key and list item for the parts to report errors at', async () => {
  const ws = await loadWorkspace({ 'store.yaml': '# comment\ntables:\n  sessions:\n    partition_key: {name: id, type: S}\n    indexes:\n      - name: a\n      - name: b\n' }, { runtime: rt })
  assert.deepStrictEqual(ws.config['store.yaml'].lines, {
    tables: 2, 'tables.sessions': 3, 'tables.sessions.partition_key': 4, 'tables.sessions.partition_key.name': 4,
    'tables.sessions.partition_key.type': 4, 'tables.sessions.indexes': 5, 'tables.sessions.indexes.0': 6,
    'tables.sessions.indexes.0.name': 6, 'tables.sessions.indexes.1': 7, 'tables.sessions.indexes.1.name': 7,
  })
})
