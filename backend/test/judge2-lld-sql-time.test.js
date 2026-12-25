// Why: `now() - interval '1 day'`, make_interval and a SERIAL column that is not the key are right PostgreSQL that the
// SQL part refused (item D of the solver reports).
const test = require('node:test')
const assert = require('node:assert')
const { getPythonRuntime } = require('../judge2/lld/env/pyodideNode')
const { loadLatencyTable } = require('../judge2/lld/load/latencyTable')

const latency = loadLatencyTable()
const frontdoor = { endpoints: [{ method: 'GET', path: '/x', called_by: ['u'] }], callers: { u: 'api' }, caller_names: { u: 'User' } }

// One request that runs the lines and answers what they leave in `out`
async function run(schema, lines) {
  const runtime = await getPythonRuntime()
  const statements = schema.map((text, i) => ({ text, line: i + 1 }))
  const parts = [{ name: 'api', kind: 'server', file: 'api.py', copies: 2, arrows: ['db'] }, { name: 'db', kind: 'sql-database', file: 'db.sql', statements, arrows: [] }]
  const code = `from katta import APIRouter, sql\nrouter = APIRouter()\ndb = sql("db")\n\n@router.get("/x")\ndef x():\n${lines.map((l) => `    ${l}`).join('\n')}\n    return {"out": out}\n`
  const out = runtime.runInWorld({ seed: 1, files: { 'api.py': code }, parts, latency, frontdoor, calls: [{ send: { method: 'GET', path: '/x' } }] })
  assert.ok(out.ok, JSON.stringify(out.violations))
  return out.traces[0]
}

test('interval arithmetic answers as PostgreSQL does', async () => {
  const trace = await run(['CREATE TABLE t (id TEXT PRIMARY KEY, at TIMESTAMPTZ NOT NULL, until TIMESTAMPTZ NOT NULL DEFAULT now() + interval \'1 hour\')'], [
    'db.execute("INSERT INTO t (id, at) VALUES (%s, now() - interval \'2 days\')", ("old",))',
    'db.execute("INSERT INTO t (id, at) VALUES (%s, now())", ("new",))',
    'q = lambda s, p=(): [r[0] for r in db.execute(s, p).fetchall()]',
    'out = [q("SELECT id FROM t WHERE at > now() - interval \'1 day\'"),',
    '       q("SELECT id FROM t WHERE at > CURRENT_TIMESTAMP - make_interval(days => %s, hours => 1) ORDER BY id", (3,)),',
    '       q("SELECT id FROM t WHERE at + %s * interval \'1 second\' > now() ORDER BY at - interval \'1 day\' DESC", (60,)),',
    '       q("SELECT id FROM t WHERE at > (now() - interval \'3 days\') + interval \'2 days\' - interval \'1 hour\'"),',
    '       q("SELECT id FROM t WHERE until > now() + interval \'59 minutes\' AND id = %s", ("new",))]',
  ])
  assert.deepStrictEqual(trace.response.body.out, [['new'], ['new', 'old'], ['new'], ['new'], ['new']], JSON.stringify(trace.error))
})

test('a SERIAL column that is not the key is numbered', async () => {
  const trace = await run(['CREATE TABLE t (id TEXT PRIMARY KEY, seq BIGSERIAL, body TEXT)'], [
    'db.execute("INSERT INTO t (id) VALUES (%s), (%s)", ("a", "b"))',
    'out = [list(r) for r in db.execute("SELECT id, seq FROM t ORDER BY seq").fetchall()]',
  ])
  assert.deepStrictEqual(trace.response.body.out, [['a', 1], ['b', 2]], JSON.stringify(trace.error))
})

test('months are refused by name', async () => {
  const trace = await run(['CREATE TABLE t (id TEXT PRIMARY KEY, at TIMESTAMPTZ)'], ['out = db.execute("SELECT id FROM t WHERE at > now() - interval \'1 month\'").fetchall()'])
  assert.match(trace.error.message, /months, years/)
})

// Item E: SQLite could not walk an index in an order with NULLS LAST, so this was called a full read
test('ORDER BY the columns of an index with a LIMIT and no WHERE does not sort the table', async () => {
  const trace = await run(['CREATE TABLE t (id TEXT PRIMARY KEY, age BIGINT NOT NULL, url TEXT NOT NULL, seen BIGINT)', 'CREATE INDEX i ON t (age, url)'], [
    'db.execute("INSERT INTO t (id, age, url) VALUES (%s, 1, %s)", ("a", "u"))',
    'out = [list(r) for r in db.execute("SELECT url FROM t ORDER BY age, url LIMIT 21").fetchall()]',
  ])
  const plan = trace.hops.find((h) => /ORDER BY/.test(h.detail?.sql || '')).detail.plan.map((p) => p.detail)
  assert.ok(!plan.some((p) => p.startsWith('USE TEMP B-TREE')), JSON.stringify(plan))
})

test('a column that may be NULL still sorts as PostgreSQL sorts it', async () => {
  const trace = await run(['CREATE TABLE t (id TEXT PRIMARY KEY, seen BIGINT)'], [
    'db.execute("INSERT INTO t (id, seen) VALUES (%s, 1), (%s, NULL)", ("a", "b"))',
    'out = [r[0] for r in db.execute("SELECT id FROM t ORDER BY seen").fetchall()]',
  ])
  assert.deepStrictEqual(trace.response.body.out, ['a', 'b'])
})

// Item F: a table called `changes` was taken for SQLite's function of that name and answered 500
test('a table may be named like a function of SQLite', async () => {
  const trace = await run(['CREATE TABLE changes (id TEXT PRIMARY KEY)', 'CREATE TABLE date (id TEXT REFERENCES changes (id))'], [
    'db.execute("INSERT INTO changes (id) VALUES (%s)", ("a",))',
    'db.execute("INSERT INTO public.date (id) VALUES (%s)", ("a",))',
    'out = [r[0] for r in db.execute("SELECT id FROM changes").fetchall()]',
  ])
  assert.deepStrictEqual(trace.response.body.out, ['a'], JSON.stringify(trace.error))
})
