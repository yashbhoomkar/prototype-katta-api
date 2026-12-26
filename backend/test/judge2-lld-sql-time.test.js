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

// Why: a month's length depends on the date, so it is added by the calendar, as PostgreSQL does
test('months are added by the calendar', async () => {
  const trace = await run(['CREATE TABLE t (id TEXT PRIMARY KEY, at TIMESTAMPTZ)'], [
    'db.execute("INSERT INTO t VALUES (\'a\', \'2026-01-31T10:00:00Z\')")',
    'out = [str(db.execute("SELECT at + interval \'1 month\' FROM t").fetchone()[0])]',
  ])
  assert.deepStrictEqual(trace.response.body.out, ['2026-02-28 10:00:00+00:00'], JSON.stringify(trace.error))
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
    'db.execute("INSERT INTO date (id) VALUES (%s)", ("a",))',
    'out = [r[0] for r in db.execute("SELECT id FROM changes").fetchall()]',
  ])
  assert.deepStrictEqual(trace.response.body.out, ['a'], JSON.stringify(trace.error))
})

// Why: DATE columns hold 'YYYY-MM-DD' and a shifted time is full timestamp text; PostgreSQL takes the date as midnight
test('a DATE column compares with a shifted time as midnight of its day', async () => {
  const trace = await run(['CREATE TABLE t (id TEXT PRIMARY KEY, day DATE NOT NULL)'], [
    'for i, n in (("a", 8), ("b", 7), ("c", 1), ("d", 0)):',
    '    db.execute("INSERT INTO t (id, day) VALUES (%s, CURRENT_DATE - make_interval(days => %s))", (i, n))',
    'q = lambda w: "".join(r[0] for r in db.execute("SELECT id FROM t WHERE " + w + " ORDER BY id").fetchall())',
    'out = [q("day >= CURRENT_DATE - interval \'7 days\'"), q("day = CURRENT_DATE - interval \'1 day\'"),',
    '       q("day > CURRENT_DATE - interval \'7 days\'"), q("day <= CURRENT_DATE - interval \'7 days\'"),',
    '       q("day < CURRENT_DATE - interval \'7 days\'"),',
    '       q("day BETWEEN CURRENT_DATE - interval \'7 days\' AND CURRENT_DATE - interval \'1 day\'"),',
    '       q("day >= now() - interval \'7 days 1 hour\'"), q("day > now() - interval \'167 hours\'"),',
    '       q("CAST(day AS date) = CURRENT_DATE - interval \'1 day\'"),',
    '       q("CAST(now() - interval \'1 day\' AS date) = day")]',
  ])
  assert.deepStrictEqual(trace.response.body.out, ['bcd', 'c', 'cd', 'ab', 'a', 'bc', 'bcd', 'cd', 'c', 'c'], JSON.stringify(trace.error))
})

// Why: PostgreSQL cuts a time to its day when a DATE column takes it, also before ON CONFLICT compares it
test('a DATE column stores only the day of a time written to it', async () => {
  const trace = await run(['CREATE TABLE t (day DATE PRIMARY KEY, seen DATE DEFAULT now(), n BIGINT NOT NULL)'], [
    'today = db.execute("SELECT CURRENT_DATE").fetchone()[0]',
    'db.execute("INSERT INTO t (day, n) VALUES (CURRENT_DATE + interval \'7 days\', 1)")',
    'for _ in range(2):',
    '    db.execute("INSERT INTO t (day, n) VALUES (now() + interval \'25 hours\', %s) ON CONFLICT (day) DO UPDATE SET n = t.n + 1", (1,))',
    'db.execute("INSERT INTO t SELECT now() + interval \'3 days\' AS d, now(), 5")',
    'db.execute("UPDATE t SET seen = now() + interval \'2 days\' WHERE n = 2")',
    'rows = db.execute("SELECT CAST(day AS TEXT), CAST(seen AS TEXT), n FROM t ORDER BY day").fetchall()',
    'out = [[(type(today)(*map(int, d.split("-"))) - today).days for d in r[:2]] + [r[2], len(r[0]), len(r[1])] for r in rows]',
    'c = db.execute("SELECT CAST(now() AS date), CAST(now() AS date) AS d").fetchone()',
    'out.append([c[0] == today, c[1] == today])',
  ])
  assert.deepStrictEqual(trace.response.body.out, [[1, 2, 2, 10, 10], [3, 0, 5, 10, 10], [7, 0, 1, 10, 10], [true, true]], JSON.stringify(trace.error))
})

// Why: `interval` is a legal name, and a wrong interval must answer with the help, not a TypeError of the simulator
test('a table or column named interval passes, and a malformed interval is refused by name', async () => {
  const named = await run(['CREATE TABLE interval (interval BIGINT PRIMARY KEY)'], [
    'db.execute("INSERT INTO interval (interval) VALUES (5)")',
    'out = [r[0] for r in db.execute("SELECT interval - (1) FROM interval").fetchall()]',
  ])
  assert.deepStrictEqual(named.response.body.out, [4], JSON.stringify(named.error))
  for (const [sql, params] of [['SELECT now() - interval (%s)', '(1,)'], ['SELECT now() - make_interval \\\'1 day\\\'', 'None']]) {
    const trace = await run(['CREATE TABLE t (id TEXT PRIMARY KEY)'], [`out = db.execute('${sql}', ${params}).fetchall()`])
    assert.match(trace.error.message, /months, years/, sql)
  }
})
