// tests: the data warehouse part and `warehouse(name)` (L16b): batch load, query, bytes read, no keys, faults, wiring
// and the starting file.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, warehousePart, getPythonRuntime } = require('./judge2LldKit')
const { managedChecks } = require('./judge2LldManagedKit')

before(async () => { await getPythonRuntime() })

const SCHEMA = 'CREATE TABLE events (name text, user_id text, note text);'
const run = (body) => runWorld({ code: `from katta import warehouse\nw = warehouse("wh")\ndef handle():\n${body.map((l) => `    ${l}`).join('\n')}\n`, parts: [warehousePart('wh', SCHEMA)] })

// Why: a report reads what was loaded, and reads more bytes for more columns
test('load in a batch, query, and bytes read by column', async () => {
  const out = await run(['w.load_rows("events", [{"name": "view", "user_id": "u1", "note": "x" * 100}, {"name": "view", "user_id": "u2"}])',
    'a = w.query("SELECT name, count(*) AS n FROM events GROUP BY name")', 'b = w.query("SELECT * FROM events WHERE user_id = %s", ("u1",))',
    'c = w.query("SELECT count(*) AS n FROM events")', 'return [list(a), a.total_bytes_processed, b.total_bytes_processed, c.total_bytes_processed]'])
  assert.equal(out.trace.error, null, out.trace.error?.message)
  assert.deepEqual(out.trace.response, [[{ name: 'view', n: 2 }], 8, 112, 0])
})

// Why: a load is all or nothing, and only queries read
test('a bad row loads nothing, a write is refused, and keys are refused in the file', async () => {
  const out = await run(['seen = []', 'for bad in (lambda: w.load_rows("events", [{"name": "a"}, {"nope": 1}]), lambda: w.query("DELETE FROM events")):',
    '    try:', '        bad()', '    except Exception as e:', '        seen.append(e.response["Error"]["Code"])', 'return [seen, len(w.query("SELECT name FROM events"))]'])
  assert.deepEqual(out.trace.response, [['ValidationException', 'ValidationException'], 0])
  const bad = await runWorld({ code: 'def handle():\n    pass\n', parts: [warehousePart('wh', 'CREATE TABLE t (id text PRIMARY KEY);')] })
  assert.match(JSON.stringify(bad.result.violations), /does not enforce keys/)
})

// Why: two warehouses of one schema hold different rows
test('two warehouses with the same schema are twins', () => {
  const { engineDesign } = require('../judge2/lld/engine/design')
  const spec = (name) => ({ ...warehousePart(name, SCHEMA), sizes: {}, arrows: [] })
  assert.deepEqual(engineDesign([spec('a'), spec('b')]).twins, [['a', 'b']])
})

managedChecks({ kind: 'data-warehouse', factory: 'warehouse', call: 'w.query("SELECT 1 AS n")', ext: 'sql', good: 'CREATE TABLE t (a text);', part: (text) => warehousePart('p', text), bad: 'CREATE TABLE t (a text PRIMARY KEY);', badWord: /enforce keys/ })

// Why: a statement that starts with WITH can still delete; a warehouse query must change nothing
test('a WITH ... DELETE is refused before it runs', async () => {
  const out = await run(['w.load_rows("events", [{"name": "view"}])', 'try:', '    w.query("WITH x AS (SELECT 1) DELETE FROM events")', 'except Exception as e:', '    code = e.response["Error"]["Code"]',
    'return [code, len(w.query("WITH x AS (SELECT name FROM events) SELECT * FROM x"))]'])
  assert.equal(out.trace.error, null, out.trace.error?.message)
  assert.deepEqual(out.trace.response, ['ValidationException', 1])
})
