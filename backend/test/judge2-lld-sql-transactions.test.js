// tests: SQL transactions for the reader's calls and one request (plan phase L17, 23-LLD-JUDGE-PLAN.md section 14.1 and
// 14.3 first bullet): `with db.transaction():`, BEGIN/COMMIT/ROLLBACK, FOR UPDATE, the aborted state, and a
// transaction never outliving the code that opened it. Races between two transactions are the next step's tests.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, sqlPart, queuePart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')
const { yamlConfig } = require('../judge2/lld/load/workspace')

let rt
before(async () => { rt = await getPythonRuntime() })

const LATENCY = loadLatencyTable()
// Why two tables: a row to change (seats) and rows to add (log), so a half-done transaction shows.
const SCHEMA = `CREATE TABLE seats (id INTEGER PRIMARY KEY, taken INTEGER NOT NULL DEFAULT 0 CHECK (taken <= 2));
CREATE TABLE log (id SERIAL PRIMARY KEY, what TEXT NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now());`
const db = () => sqlPart('main_db', SCHEMA)

// Why one header: every reader file below needs the connection, a writer and a reader of what is stored.
const HEAD = `from katta import sql, Rollback, Error, InternalError, InFailedSqlTransaction, OperationalError, QueryCanceled
import time
db = sql("main_db")
def add(what):
    db.execute("INSERT INTO log (what) VALUES (%s)", (what,))
def rows():
    return [r[0] for r in db.execute("SELECT what FROM log ORDER BY id")]
def attempt(q, p=None):
    try:
        db.execute(q, p)
        return "ok"
    except Exception as e:
        return [type(e).__name__, e.sqlstate]
`

// Runs `body` (which defines handle() and may define more functions) and returns the traces of `calls`.
async function traces(body, calls = ['handle'], parts = [db()]) {
  const { result } = await runWorld({ code: HEAD + body, parts,
    calls: calls.map((c) => (typeof c === 'string' ? { module: 'app', function: c } : c)) })
  assert.ok(result.ok, JSON.stringify(result.violations))
  return result.traces
}
// One request that must succeed: its answer.
async function answer(body) {
  const [t] = await traces(body)
  assert.strictEqual(t.error, null, JSON.stringify(t.error))
  return t.response
}
const ops = (t) => t.hops.filter((h) => h.part === 'main_db').map((h) => h.operation)
// The transaction calls of a trace, without the statements.
// Why 'execute' too: a statement refused before it is parsed keeps the client's label.
const control = (t) => ops(t).filter((o) => !['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'execute'].includes(o))

// Why: the two ends of a block (section 14.1), and the trace must show them as calls with their own time.
test('with db.transaction() commits at the end, and BEGIN and COMMIT are calls in the trace', async () => {
  const [t] = await traces(`
def handle():
    with db.transaction():
        add("a")
        inside = rows()
    return [inside, rows()]
`)
  assert.deepStrictEqual(t.response, [['a'], ['a']])
  assert.deepStrictEqual(ops(t), ['BEGIN', 'INSERT', 'SELECT', 'COMMIT', 'SELECT'])
  const commit = t.hops.find((h) => h.operation === 'COMMIT')
  assert.ok(commit.end_ms > commit.start_ms)
  assert.deepStrictEqual(commit.detail, { kind: 'commit' })
})

test('an exception leaving the block rolls back and comes through unchanged', async () => {
  const [t] = await traces(`
def handle():
    try:
        with db.transaction():
            add("a")
            raise KeyError("mine")
    except KeyError as e:
        return [e.args[0], rows()]
`)
  assert.deepStrictEqual(t.response, ['mine', []])
  assert.deepStrictEqual(control(t), ['BEGIN', 'ROLLBACK'])
})

// Why: psycopg's Rollback is the reader's "undo and carry on"; aimed at an outer block it passes the inner one.
test('Rollback() leaves the block quietly; Rollback(outer) rolls back the outer one', async () => {
  const r = await answer(`
def handle():
    with db.transaction():
        add("a")
        raise Rollback()
    with db.transaction():
        add("b")
        with db.transaction():
            add("c")
            raise Rollback()
    with db.transaction() as outer:
        add("d")
        with db.transaction():
            add("e")
            raise Rollback(outer)
        add("never")
    return rows()
`)
  assert.deepStrictEqual(r, ['b'])
})

// Why: a block inside a block is a savepoint (psycopg): its failure undoes only its own work.
test('a nested block is a savepoint', async () => {
  const [t] = await traces(`
def handle():
    with db.transaction():
        add("outer")
        with db.transaction():
            add("kept")
        try:
            with db.transaction():
                add("undone")
                db.execute("INSERT INTO seats (id, taken) VALUES (1, 9)")
        except Error:
            pass
        add("after")
    return rows()
`)
  assert.deepStrictEqual(t.response, ['outer', 'kept', 'after'])
  assert.deepStrictEqual(control(t), ['BEGIN', 'SAVEPOINT', 'RELEASE', 'SAVEPOINT', 'ROLLBACK TO SAVEPOINT', 'COMMIT'])
})

test('an exception through both blocks undoes everything', async () => {
  const r = await answer(`
def handle():
    try:
        with db.transaction():
            add("a")
            with db.transaction():
                add("b")
                raise ValueError("no")
    except ValueError:
        return rows()
`)
  assert.deepStrictEqual(r, [])
})

// Why: every spelling of section 14.1, with PostgreSQL's answer to odd use: only a warning, never an error.
test('BEGIN, START TRANSACTION, COMMIT, END and ROLLBACK as statements, odd use included', async () => {
  const r = await answer(`
def handle():
    out = [attempt("COMMIT"), attempt("ROLLBACK"), attempt("END")]
    for start, end in [("BEGIN", "COMMIT"), ("START TRANSACTION", "END"), ("begin work", "commit transaction"),
                       ("BEGIN ISOLATION LEVEL READ COMMITTED", "COMMIT;")]:
        cur = db.execute(start)
        out.append(attempt("BEGIN"))
        add(start)
        db.execute(end)
        out.append([cur.rowcount, cur.description])
    db.execute("BEGIN")
    add("gone")
    db.execute("ROLLBACK")
    return [out, rows()]
`)
  assert.deepStrictEqual(r[0], ['ok', 'ok', 'ok', ...Array(4).fill(['ok', [-1, null]]).flat()])
  assert.deepStrictEqual(r[1], ['BEGIN', 'START TRANSACTION', 'begin work', 'BEGIN ISOLATION LEVEL READ COMMITTED'])
})

// Why: PostgreSQL rolls back an aborted transaction at COMMIT without an error; a reader who swallowed the error
// must not find half of the work stored.
test('after an error every statement raises InFailedSqlTransaction until the rollback; COMMIT then rolls back', async () => {
  const [t] = await traces(`
def handle():
    db.execute("BEGIN")
    add("a")
    out = [attempt("SELECT * FROM nothere"), attempt("SELECT 1"), attempt("INSERT INTO log (what) VALUES ('b')"),
           attempt("BEGIN"), attempt("COMMIT"), attempt("SELECT 1")]
    db.execute("BEGIN")
    add("c")
    attempt("INSERT INTO seats (id, taken) VALUES (1, 9)")
    try:
        with db.transaction():
            pass
    except InternalError as e:
        out.append(type(e).__name__)
    db.execute("ROLLBACK")
    with db.transaction():
        add("d")
        attempt("SELEC 1")
        out.append(attempt("SELECT 1"))
    return [out, rows()]
`)
  const aborted = ['InFailedSqlTransaction', '25P02']
  assert.deepStrictEqual(t.response, [[['UndefinedTable', '42P01'], aborted, aborted, aborted, 'ok', 'ok',
    'InFailedSqlTransaction', aborted], []])
  assert.deepStrictEqual(control(t).slice(-2), ['BEGIN', 'ROLLBACK'])
})

// Why: a mistake that never reaches the server does not abort a PostgreSQL transaction.
test('a wrong placeholder count does not abort the transaction', async () => {
  const r = await answer(`
def handle():
    with db.transaction():
        bad = attempt("SELECT %s", ())
        add("a")
    return [bad, rows()]
`)
  assert.deepStrictEqual(r, [['ProgrammingError', null], ['a']])
})

// Why: a savepoint made before the error is PostgreSQL's way out of the aborted state; an inner block that caught
// its own error cannot be released, as in psycopg.
test('an inner block that swallowed an error raises at its end, and the outer one can carry on', async () => {
  const r = await answer(`
def handle():
    with db.transaction():
        add("a")
        try:
            with db.transaction():
                add("b")
                attempt("SELECT * FROM nothere")
        except InFailedSqlTransaction:
            pass
        out = attempt("SELECT 1")
    return [out, rows()]
`)
  // Why still aborted: RELEASE failed, so only the outer rollback clears it, and nothing is stored
  assert.deepStrictEqual(r, [['InFailedSqlTransaction', '25P02'], []])
})

test('the new error classes are psycopg\'s: names, SQLSTATEs and base classes', async () => {
  const r = await answer(`
from katta import DeadlockDetected, LockNotAvailable
def handle():
    return [[c.__name__, c.sqlstate, issubclass(c, OperationalError), issubclass(c, InternalError)]
            for c in (InFailedSqlTransaction, DeadlockDetected, LockNotAvailable)]
`)
  assert.deepStrictEqual(r, [['InFailedSqlTransaction', '25P02', false, true],
    ['DeadlockDetected', '40P01', true, false], ['LockNotAvailable', '55P03', true, false]])
})

// Why: a request alone never waits, so every accepted form must simply answer, wherever the clause sits.
test('FOR UPDATE with OF, NOWAIT and SKIP LOCKED is accepted, in subqueries and CTEs too', async () => {
  const forms = [
    'SELECT id FROM seats WHERE id = 1 FOR UPDATE',
    'SELECT id FROM seats ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED',
    'SELECT id FROM seats ORDER BY id FOR UPDATE NOWAIT LIMIT 1',
    'SELECT s.id FROM seats s JOIN log l ON l.id = s.id FOR UPDATE OF s, l NOWAIT',
    'SELECT id FROM seats FOR UPDATE OF public.seats;',
    'UPDATE seats SET taken = taken WHERE id = (SELECT id FROM seats ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id',
    'WITH held AS (SELECT id FROM seats WHERE id = 1 FOR UPDATE) SELECT count(*) FROM held',
    'SELECT count(*) FROM (SELECT id FROM seats FOR UPDATE) AS held',
    'SELECT id, (SELECT count(*) FROM log) FROM seats FOR UPDATE',
  ]
  const r = await answer(`
def handle():
    db.execute("INSERT INTO seats (id) VALUES (1)")
    db.execute("INSERT INTO log (what) VALUES ('x')")
    out = []
    for q in ${JSON.stringify(forms)}:
        out.append(db.execute(q).fetchone()[0])
    with db.transaction():
        out.append(db.execute("SELECT id FROM seats WHERE id = %s FOR UPDATE", (1,)).fetchone()[0])
    return out
`)
  assert.deepStrictEqual(r, Array(forms.length + 1).fill(1))
})

// Why: each refusal names what to write instead, or gives PostgreSQL's own error where PostgreSQL refuses too: a
// count with FOR UPDATE must not pass here as a guard.
for (const [query, name, needle] of [
  ['SELECT id FROM seats FOR SHARE', 'SyntaxError', /FOR SHARE is not available; to lock rows write SELECT \.\.\. FOR UPDATE/],
  ['SELECT id FROM seats FOR NO KEY UPDATE', 'SyntaxError', /FOR NO is not available/],
  ['LOCK TABLE seats', 'SyntaxError', /LOCK TABLE is not available/],
  ['SAVEPOINT a', 'SyntaxError', /SAVEPOINT is not available as a statement/],
  ['RELEASE SAVEPOINT a', 'SyntaxError', /SAVEPOINT is not available as a statement/],
  ['ROLLBACK TO SAVEPOINT a', 'SyntaxError', /SAVEPOINT is not available as a statement/],
  ['ABORT', 'SyntaxError', /write ROLLBACK/],
  ['COMMIT AND CHAIN', 'SyntaxError', /write COMMIT alone/],
  ['START', 'SyntaxError', /START TRANSACTION/],
  ['BEGIN ISOLATION LEVEL SERIALIZABLE', 'SyntaxError', /only the READ COMMITTED isolation level/],
  ['START TRANSACTION ISOLATION LEVEL REPEATABLE READ', 'SyntaxError', /only the READ COMMITTED isolation level/],
  ['SET TRANSACTION ISOLATION LEVEL SERIALIZABLE', 'SyntaxError', /only the READ COMMITTED isolation level/],
  ['SELECT count(*) FROM seats FOR UPDATE', 'FeatureNotSupported', /not allowed with aggregate functions/],
  ['SELECT taken FROM seats GROUP BY taken FOR UPDATE', 'FeatureNotSupported', /not allowed with GROUP/],
  ['SELECT DISTINCT taken FROM seats FOR UPDATE', 'FeatureNotSupported', /not allowed with DISTINCT/],
  ['SELECT id FROM seats FOR UPDATE OF log', 'UndefinedTable', /not found in FROM clause/],
  ['SELECT id FROM seats FOR UPDATE SKIP', 'SyntaxError', /after FOR UPDATE/],
  ['UPDATE seats SET taken = 1 FOR UPDATE', 'SyntaxError', /belongs to a SELECT/],
]) {
  test(`refused: ${query}`, async () => {
    const r = await answer(`
def handle():
    try:
        db.execute(${JSON.stringify(query)})
    except Exception as e:
        return [type(e).__name__, str(e)]
`)
    assert.strictEqual(r[0], name, r[1])
    assert.match(r[1], needle)
  })
}

// Why (section 14.1): one transaction per request and database, whichever connection object or helper module asks.
test('connections and helper modules of one request share its transaction', async () => {
  const { result } = await runWorld({
    parts: [db()],
    code: `${HEAD}
import helper
def handle():
    try:
        with sql("main_db").transaction():
            helper.write()
            add("app")
            raise ValueError("no")
    except ValueError:
        return rows()
`,
    extraFiles: { 'helper.py': 'from katta import sql\ndef write():\n    sql("main_db").execute("INSERT INTO log (what) VALUES (\'helper\')")\n' },
  })
  assert.deepStrictEqual(result.traces[0].response, [], JSON.stringify(result.traces[0].error))
})

// Why: PostgreSQL's now() is the transaction's start; a reader comparing two rows of one transaction relies on it.
test('now() inside a transaction is its start time, and moves again after it', async () => {
  const r = await answer(`
def stamp():
    return db.execute("SELECT now()").fetchone()[0]
def handle():
    with db.transaction():
        add("a")
        time.sleep(5)
        add("b")
        inside = stamp()
        today = db.execute("SELECT CURRENT_TIMESTAMP").fetchone()[0]
    at = [r[0] for r in db.execute("SELECT at FROM log ORDER BY id")]
    return [at[0] == at[1], at[0] == inside == today, stamp() > inside]
`)
  assert.deepStrictEqual(r, [true, true, true])
})

// Why: a transaction still open when a request ends, however it ends, is rolled back, the trace says so, and the
// next request starts clean.
const ENDS = `
def left_open():
    db.execute("BEGIN")
    add("left")
def raises():
    db.execute("BEGIN")
    add("raised")
    raise ValueError("boom")
def loops():
    with db.transaction():
        add("looped")
        while True:
            pass
def calls_forever():
    with db.transaction():
        add("called")
        while True:
            db.execute("SELECT 1")
def aborted():
    db.execute("BEGIN")
    add("aborted")
    db.execute("SELECT * FROM nothere")
def after():
    with db.transaction():
        add("clean")
    return rows()
`
for (const [fn, kind] of [['left_open', null], ['raises', 'ValueError'], ['loops', 'TimeLimitExceeded'],
  ['calls_forever', 'TimeLimitExceeded'], ['aborted', 'UndefinedTable']]) {
  test(`a request that ends with its transaction open is rolled back: ${fn}`, async () => {
    const [first, second] = await traces(ENDS, [fn, 'after'])
    assert.strictEqual(first.error?.kind ?? null, kind)
    assert.strictEqual(ops(first).at(-1), 'ROLLBACK')
    assert.deepStrictEqual(second.response, ['clean'], JSON.stringify(second.error))
  })
}

test('a statement that times out aborts the transaction, and leaving the block rolls it back', async () => {
  const code = `
def handle():
    with db.transaction():
        add("a")
    try:
        with db.transaction():
            add("b")
            time.sleep(1)
    except QueryCanceled as e:
        return e.sqlstate
def check():
    return rows()
`
  const slow = { module: 'app', function: 'handle' }
  const [, mid, third] = await traces(code, [slow, { actions: [{ part: 'main_db', action: 'slow', args: { extra_ms: 100000 } }], module: 'app', function: 'handle' },
    { actions: [{ part: 'main_db', action: 'slow', args: { extra_ms: 0 } }], module: 'app', function: 'check' }])
  assert.strictEqual(mid.error.kind, 'QueryCanceled')
  assert.deepStrictEqual(third.response, ['a', 'b'])
})

// Why a trusted harness: a fault in the middle of a request can only come from outside it; here the reader's
// time.sleep is the moment the fault strikes.
function faultAtSleep({ files, parts, calls, fault, frontdoor = null }) {
  const req = JSON.stringify({ files, parts, calls, fault, frontdoor, latency: LATENCY })
  return rt.evalTrusted(`
import json
from katta.world import World
req = json.loads(${JSON.stringify(req)})
world = World(1, req["files"], parts=req["parts"], latency=req["latency"], frontdoor=req["frontdoor"])
world.sandbox.sleeper = lambda ms: world.perform(*req["fault"])
traces, _ = world.run_calls(req["calls"])
{"errors": world.part_errors, "traces": traces}
`)
}

// Why: statements left in the block after the connection died must not run on their own and store half the work.
test('the database killed in the middle: nothing of the transaction is stored, and nothing more runs in it', async () => {
  const code = `${HEAD}
def handle():
    out = []
    try:
        with db.transaction():
            add("a")
            time.sleep(1)
            out.append(attempt("INSERT INTO log (what) VALUES ('b')"))
    except OperationalError:
        out.append("commit failed")
    return out
def check():
    return rows()
`
  const { traces: [first, second] } = faultAtSleep({ files: { 'app.py': code }, parts: [db()], fault: ['main_db', 'kill'],
    calls: [{ module: 'app', function: 'handle' }, { actions: [{ part: 'main_db', action: 'restart' }], module: 'app', function: 'check' }] })
  assert.deepStrictEqual(first.response, [['OperationalError', null], 'commit failed'], JSON.stringify(first.error))
  assert.deepStrictEqual(second.response, [], JSON.stringify(second.error))
})

test('the database restarted in the middle: later statements of the block are refused, not run on their own', async () => {
  const code = `${HEAD}
def handle():
    try:
        with db.transaction():
            add("a")
            time.sleep(1)
            add("b")
    except OperationalError as e:
        return [str(e), rows()]
`
  const { traces: [t] } = faultAtSleep({ files: { 'app.py': code }, parts: [db()], fault: ['main_db', 'restart'],
    calls: [{ module: 'app', function: 'handle' }] })
  assert.deepStrictEqual(t.response, ['the connection was lost: the transaction has been rolled back', []])
})

// Why: fail_next drops one call; its session's transaction goes with the connection and the next request is clean.
test('a dropped call inside a transaction loses that transaction only', async () => {
  const code = `
def handle():
    with db.transaction():
        add("a")
def check():
    return rows()
`
  const [t, next] = await traces(code, [{ actions: [{ part: 'main_db', action: 'fail_next' }], module: 'app', function: 'handle' }, 'check'])
  assert.strictEqual(t.error.kind, 'OperationalError')
  assert.deepStrictEqual(next.response, [])
})

const POST = (name) => ({ send: { method: 'POST', path: '/items', body: { name } } })
const FRONTDOOR = {
  endpoints: [{ title: 'Add an item', method: 'POST', path: '/items', called_by: ['user'],
    request: { body: { fields: { name: { type: 'string' } } } }, response: { status: 200 } }],
  callers: { user: { enter: 'item_server' } }, caller_names: { user: 'User' },
}
const SERVER = `from katta import APIRouter, BaseModel, HTTPException, sql
import time
router = APIRouter()
db = sql("main_db")
class Item(BaseModel):
    name: str
@router.post("/items")
def add(body: Item):
    if body.name == "open":
        db.execute("BEGIN")
    with db.transaction():
        db.execute("INSERT INTO log (what) VALUES (%s)", (body.name,))
        if body.name == "refused":
            raise HTTPException(409, detail="no")
        if body.name == "dies":
            time.sleep(1)
    return [r[0] for r in db.execute("SELECT what FROM log ORDER BY id")]
`
const server = () => ({ name: 'item_server', kind: 'server', copies: 2, file: 'item_server.py' })

// Why through main.py: a server's handler is reader code in a copy of its own, ended by a response or an HTTPException.
test('a server: a transaction left open, or left by an HTTPException, is rolled back before the next request', async () => {
  const run = (await getPythonRuntime()).runInWorld({ seed: 1, latency: LATENCY, frontdoor: FRONTDOOR,
    files: { 'item_server.py': SERVER }, parts: [server(), db()], calls: [POST('open'), POST('refused'), POST('ok')] })
  const [open, refused, ok] = run.traces
  assert.strictEqual(open.response.status_code, 200)
  assert.strictEqual(ops(open).at(-1), 'ROLLBACK')
  assert.strictEqual(refused.response.status_code, 409)
  assert.deepStrictEqual(ok.response.body, ['ok'])
})

test('a server copy killed in the middle: its transaction is rolled back and the other copy starts clean', () => {
  const { traces: [dies, ok] } = faultAtSleep({ files: { 'item_server.py': SERVER }, parts: [server(), db()], frontdoor: FRONTDOOR,
    fault: ['item_server', 'kill', { copy: 1 }], calls: [POST('dies'), POST('ok')] })
  assert.notStrictEqual(dies.response.status_code, 200, JSON.stringify(dies.response))
  assert.deepStrictEqual(ok.response.body, ['ok'])
})

// Why refused: one SQLite connection would show the second server the first one's uncommitted rows. A race keeps the
// two apart as real sessions (parts/sql_race.py).
test('code called while its caller holds a transaction is refused on that database, not mixed into it', () => {
  const front = `from katta import APIRouter, BaseModel, http, sql
router = APIRouter()
db = sql("main_db")
class Item(BaseModel):
    name: str
@router.post("/items")
def add(body: Item):
    with db.transaction():
        db.execute("INSERT INTO log (what) VALUES ('front')")
        status = http("other").get("/peek").status_code
    return [status, [r[0] for r in db.execute("SELECT what FROM log")]]
`
  const other = `from katta import APIRouter, sql
router = APIRouter()
@router.get("/peek")
def peek():
    return sql("main_db").execute("SELECT what FROM log").fetchall()
`
  const { traces: [t] } = faultAtSleep({ files: { 'item_server.py': front, 'other.py': other }, frontdoor: FRONTDOOR, fault: ['main_db', 'snapshot'],
    parts: [server(), { name: 'other', kind: 'server', copies: 1, file: 'other.py' }, db()], calls: [POST('x')] })
  assert.deepStrictEqual(t.response.body, [500, ['front']], JSON.stringify(t))
})

const QUEUES = 'queues:\n  jobs: {}\n'
// Why per message and per call: a worker, a function and a scheduled handler each open their transaction anew.
for (const [kind, spec, file] of [
  ['worker', { name: 'w', kind: 'worker', file: 'w.py', source: 'mq' }, `from katta import sql
db = sql("main_db")
def on_message(msg):
    db.execute("BEGIN")
    db.execute("INSERT INTO log (what) VALUES (%s)", (msg["Body"],))
    if msg["Body"] == "good":
        db.execute("COMMIT")
`],
  ['function', { name: 'w', kind: 'function', file: 'w.py', trigger: 'queue', source: 'mq' }, `from katta import sql
db = sql("main_db")
def handler(event, context):
    body = event["Records"][0]["body"]
    db.execute("BEGIN")
    db.execute("INSERT INTO log (what) VALUES (%s)", (body,))
    if body == "good":
        db.execute("COMMIT")
`],
]) {
  test(`a ${kind}: a transaction left open by one message is gone before the next`, async () => {
    const put = (body) => ({ module: 'app', function: 'put', args: [body] })
    const run = (await getPythonRuntime()).runInWorld({ seed: 1, latency: LATENCY,
      files: { 'app.py': `${HEAD}from katta import queue\ndef put(body):\n    queue("jobs").send_message(MessageBody=body)\ndef check():\n    return rows()\n`, 'w.py': file },
      parts: [queuePart('mq', QUEUES), spec, db()],
      calls: [put('bad'), { advance_ms: 1000 }, put('good'), { advance_ms: 1000 }, { module: 'app', function: 'check' }] })
    assert.ok(run.ok, JSON.stringify(run.violations))
    assert.deepStrictEqual(run.traces.at(-1).response, ['good'])
    assert.ok(run.deliveries.some((d) => ops(d).includes('ROLLBACK')))
  })
}

test('a scheduled handler: each call\'s open transaction is rolled back', async () => {
  const { data, lines } = yamlConfig('tick.yaml', 'schedules:\n  tick:\n    every: 1 minute\n    target: w\n')
  const run = (await getPythonRuntime()).runInWorld({ seed: 1, latency: LATENCY,
    files: { 'app.py': `${HEAD}def check():\n    return rows()\n`, 'w.py': `from katta import sql
db = sql("main_db")
def handler(event, context):
    db.execute("BEGIN")
    db.execute("INSERT INTO log (what) VALUES ('tick')")
` },
    parts: [{ name: 'tick', kind: 'scheduler', file: 'tick.yaml', config: data, lines }, { name: 'w', kind: 'function', file: 'w.py', trigger: 'schedule' }, db()],
    calls: [{ advance_ms: 180_000 }, { module: 'app', function: 'check' }] })
  assert.ok(run.ok, JSON.stringify(run.violations))
  assert.ok(run.deliveries.filter((d) => ops(d).includes('ROLLBACK')).length >= 2)
  assert.deepStrictEqual(run.traces.at(-1).response, [])
})

// Why: a module's import-time code is not a request; what it leaves open must not reach the first one.
test('a transaction left open at import is rolled back before the first request', async () => {
  const file = SERVER.replace('class Item', 'db.execute("BEGIN")\ndb.execute("INSERT INTO log (what) VALUES (\'import\')")\nclass Item')
  const run = (await getPythonRuntime()).runInWorld({ seed: 1, latency: LATENCY, frontdoor: FRONTDOOR,
    files: { 'item_server.py': file }, parts: [server(), db()], calls: [POST('first')] })
  assert.ok(run.ok, JSON.stringify(run.violations))
  assert.deepStrictEqual(run.traces[0].response.body, ['first'])
})

// Why: flush empties the database whatever is open, and the meter's run must not trip over a BEGIN or COMMIT.
test('flush in the middle empties the database; a measured run records the transaction calls', async () => {
  const code = `${HEAD}
def handle():
    try:
        with db.transaction():
            add("a")
            time.sleep(1)
    except OperationalError:
        return rows()
`
  const { traces: [t] } = faultAtSleep({ files: { 'app.py': code }, parts: [db()], fault: ['main_db', 'flush'],
    calls: [{ module: 'app', function: 'handle' }] })
  assert.deepStrictEqual(t.response, [])
  const req = JSON.stringify({ files: { 'app.py': `${HEAD}def handle():\n    with db.transaction():\n        add("a")\n` }, parts: [db()], latency: LATENCY })
  const metered = rt.evalTrusted(`
import json
from katta.world import World
req = json.loads(${JSON.stringify(req)})
world = World(1, req["files"], parts=req["parts"], latency=req["latency"], meter=True)
world.request("app", "handle").to_dict()
`)
  assert.strictEqual(metered.error, null, JSON.stringify(metered.error))
  assert.deepStrictEqual(metered.hops.filter((h) => h.part === 'main_db').map((h) => [h.operation, typeof h.detail.meter.bytes]),
    [['BEGIN', 'number'], ['INSERT', 'number'], ['COMMIT', 'number']])
})

// ---- the seam for the race step ---------------------------------------------------------------------------------
// Why: a paused request is not over. Its transaction must stay open on the part while the other request runs, and the
// replay must find it again, or the next step (section 14.2) has nothing to build on.
test('a race pause keeps the request\'s transaction open, and the replay commits it', () => {
  const code = `from katta import sql, redis
db = sql("main_db")
cache = redis("c")
def write():
    with db.transaction():
        db.execute("INSERT INTO log (what) VALUES ('a')")
        db.execute("INSERT INTO log (what) VALUES ('b')")
    return 1
def other():
    cache.incr("n")
    return 2
`
  const result = rt.runRace({ seed: 1, latency: LATENCY, files: { 'app.py': code },
    parts: [db(), { name: 'c', kind: 'cache', file: 'c.yaml', config: {} }],
    requests: [{ module: 'app', function: 'write' }, { module: 'app', function: 'other' }] })
  assert.ok(result.ok, JSON.stringify(result))
  assert.ok(result.schedules.length > 2)
  for (const s of result.schedules) {
    assert.strictEqual(s.diverged, null, s.label)
    assert.deepStrictEqual(s.responses.map((x) => x.response), [1, 2], s.label)
    assert.strictEqual(s.tables.main_db.log.length, 2, s.label)
    assert.deepStrictEqual(control(s.traces[0]), ['BEGIN', 'COMMIT'], s.label)
  }
})

// Why: the latency must follow the price: only a COMMIT with something to flush waits for the log
test('a read-only COMMIT takes a read\'s time, a writing one a write\'s', async () => {
  const [reads, writes] = await traces(`
def look():
    with db.transaction():
        rows()
def note():
    with db.transaction():
        add("a")
`, ['look', 'note'])
  const commit = (t) => t.hops.find((h) => h.operation === 'COMMIT')
  const took = (t) => commit(t).end_ms - commit(t).start_ms
  assert.deepStrictEqual(commit(reads).detail, { kind: 'commit', read_only: true })
  assert.ok(took(reads) < took(writes), `${took(reads)} ms, ${took(writes)} ms`)
})
