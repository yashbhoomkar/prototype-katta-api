// tests: `katta.gcp` Spanner (plan section 13): the official list's operations are there and run, the facade changes the
// same SQL part as the generic client, GoogleSQL is translated, transactions are serializable and mutations are applied
// at the commit. No cloud is called.
const { test, before } = require('node:test')
const assert = require('node:assert')
const K = require('./judge2LldKit')
const { coverage } = require('./judge2LldCloudKit')
const { buildDesign } = require('../judge2/lld/build/build')
const { priceSql, ROW_UNITS } = require('../judge2/lld/meter/sqlPricing')

let runtime
before(async () => { runtime = await K.getPythonRuntime() })

const SCHEMA = `CREATE TABLE links (code TEXT PRIMARY KEY, url TEXT NOT NULL, clicks BIGINT NOT NULL DEFAULT 0, made TIMESTAMPTZ);
CREATE INDEX links_url ON links (url);
CREATE TABLE visits (link TEXT NOT NULL, at BIGINT NOT NULL, note TEXT, info JSON, seen BOOLEAN, PRIMARY KEY (link, at));
CREATE TABLE rooms (id TEXT PRIMARY KEY, who TEXT NOT NULL);`
const db = (component = 'gcp.spanner', name = 'app_db') => ({ ...K.sqlPart(name, SCHEMA), ...(component && { component }) })
const parts = () => [db()]

const HEAD = `from datetime import timedelta
from katta.gcp import spanner, exceptions
from katta.gcp.spanner_v1 import param_types

database = spanner.Client().instance("main").database("app-db")

def put(*rows):
    with database.batch() as batch:
        batch.insert("links", ["code", "url"], list(rows))

def query(sql, **params):
    with database.snapshot() as snapshot:
        return list(snapshot.execute_sql(sql, params=params or None))

def error(kind, fn):
    try:
        fn()
    except kind as e:
        return type(e).__name__
    return "no error"
`

// one request of reader code; fails the test on a world or request error
async function run(body, opts = {}) {
  const code = `${opts.head || ''}${HEAD}\ndef handle():\n${body.split('\n').map((l) => `    ${l}`).join('\n')}\n`
  const { trace, result } = await K.runWorld({ code, parts: parts(), ...opts })
  assert.ok(result.ok, JSON.stringify(result.violations))
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace
}
const respond = async (body) => (await run(body)).response

// ---- the official list --------------------------------------------------------------------------------------------

// Why these two are answered although the list calls them management: they are how code reaches a database
const ELSEWHERE = ['Client.instance', 'Instance.database']

test('every listed Spanner operation exists and takes its parameters', () => {
  coverage(runtime, { cloud: 'gcp', library: 'katta.gcp', file: 'from katta.gcp import spanner', parts: parts(), finished: ['gcp.spanner'], elsewhere: ELSEWHERE, prelude: `
spanner = names["spanner"]
database = spanner.Client().instance("main").database("app_db")
def find(service, cls):
    made = {"Client": spanner.Client(), "Instance": spanner.Client().instance("main"), "Database": database,
            "Batch": database.session().batch(), "Transaction": database.session().transaction(),
            "Snapshot": database.session().snapshot()}
    return made[cls]
def make(service, cls):
    return find(service, cls)
ERROR = names["exceptions"].GoogleAPICallError
` })
})

// ---- the same part ------------------------------------------------------------------------------------------------

const SAME = {
  facade: `${HEAD}
def handle():
    with database.snapshot() as snapshot:
        missing = list(snapshot.execute_sql("SELECT url FROM links WHERE code = @c", params={"c": "a"}))
    database.run_in_transaction(lambda t: t.execute_update("INSERT INTO links (code, url) VALUES (@c, @u)", params={"c": "a", "u": "http://a"}))
    return [len(missing), query("SELECT url FROM links WHERE code = 'a'")[0][0]]
`,
  generic: `from katta import sql
db = sql("app_db")

def handle():
    missing = db.execute("SELECT url FROM links WHERE code = %(c)s", {"c": "a"}).fetchall()
    with db.transaction():
        db.execute("INSERT INTO links (code, url) VALUES (%(c)s, %(u)s)", {"c": "a", "u": "http://a"})
    return [len(missing), db.execute("SELECT url FROM links WHERE code = 'a'").fetchone()[0]]
`,
}

// Why: the facade must cost what the same statements cost; Spanner sends no BEGIN, the only difference
test('the facade and the generic client leave the same rows at the same price', async () => {
  const of = async (code) => {
    const { result, trace } = await K.runWorld({ code, parts: parts(), calls: [{ module: 'app', function: 'handle' }, { actions: [{ part: 'app_db', action: 'snapshot' }] }] })
    assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
    return { rows: result.action_results[0].result.tables.links.rows, calls: trace.hops.slice(1).map((h) => `${h.operation} ${h.end_ms - h.start_ms}`), answer: trace.response }
  }
  const facade = await of(SAME.facade)
  const generic = await of(SAME.generic)
  assert.deepStrictEqual([facade.rows, facade.answer], [generic.rows, generic.answer])
  assert.deepStrictEqual(facade.calls, generic.calls.filter((c) => !c.startsWith('BEGIN')))
})

// ---- GoogleSQL ----------------------------------------------------------------------------------------------------

test('GoogleSQL is read as Spanner reads it', async () => {
  const out = await respond(`put(("a", "u1"), ("b", "u2"))
database.run_in_transaction(lambda t: t.execute_update('UPDATE links SET made = CURRENT_TIMESTAMP() WHERE code = "a"'))
return [
    query("SELECT code FROM links ORDER BY made")[0][0],          # NULL first when ascending
    query("SELECT code FROM links ORDER BY made DESC")[0][0],     # and last when descending
    query("SELECT 7 / 2, DIV(7, 2), MOD(7, 2), IF(1 < 2, 'y', 'n'), SAFE_DIVIDE(1, 0)")[0],
    query("SELECT COUNTIF(clicks = 0), STARTS_WITH('abc', 'ab'), ENDS_WITH('abc', 'bc') FROM links")[0],
    query("SELECT CAST(clicks AS STRING), CAST('7' AS INT64) FROM links LIMIT 1")[0],
    query('SELECT \`code\` FROM \`links\` WHERE url = "u1" # a comment')[0][0],
    query("SELECT 'it\\\\'s 100%' AS t, @p", p="x")[0],
    query("SELECT code FROM links WHERE code IN UNNEST(@c) ORDER BY code", c=["a", "b", "z"]),
    query("SELECT code FROM links WHERE code NOT IN UNNEST(@c) ORDER BY code", c=[]),
    query("SELECT EXISTS(SELECT 1 FROM links WHERE code = 'a')")[0][0],
    query("SELECT code FROM links@{FORCE_INDEX=links_url} WHERE url = 'u2';")[0][0],
]`)
  assert.deepStrictEqual(out, ['b', 'a', [3.5, 3, 1, 'y', null], [2, true, true], ['0', 7], 'a', ["it's 100%", 'x'], [['a'], ['b']], [['a'], ['b']], true, 'b'])
})

test('DML takes Spanner\'s spellings, and returns rows with THEN RETURN', async () => {
  const out = await respond(`def work(t):
    a = t.execute_update("INSERT links (code, url) VALUES ('a', 'u')")
    b = t.execute_update("INSERT OR IGNORE INTO links (code, url) VALUES ('a', 'v')")
    c = t.execute_update("INSERT OR UPDATE INTO links (code, url) VALUES ('a', 'w'), ('b', 'x')")
    d = list(t.execute_sql("UPDATE links SET clicks = clicks + 1 WHERE code = 'a' THEN RETURN url, clicks"))
    status, counts = t.batch_update([
        ("DELETE links WHERE code = @c", {"c": "b"}, {"c": param_types.STRING}),
        "INSERT INTO links (code, url) VALUES ('a', 'dup')",
        "DELETE FROM links WHERE TRUE"])
    return [a, b, c, d, status.code, counts]
return [database.run_in_transaction(work), query("SELECT code, url, clicks FROM links")]`)
  assert.deepStrictEqual(out, [[1, 0, 2, [['w', 1]], 6, [1]], [['a', 'w', 1]]])
})

test('what cannot be translated honestly is refused by name', async () => {
  const out = await respond(`cases = ["SELECT TIMESTAMP_ADD(CURRENT_TIMESTAMP(), INTERVAL 1 DAY)", "SELECT [1, 2]", "SELECT ARRAY_AGG(code) FROM links",
         "SELECT SAFE_CAST('x' AS INT64)", "SELECT * FROM UNNEST([1])", "CREATE TABLE t (a INT64) PRIMARY KEY (a)", "SELECT @missing", "SELECT $1"]
found = [error(exceptions.InvalidArgument, lambda s=s: query(s)) for s in cases]
found.append(error(exceptions.InvalidArgument, lambda: database.run_in_transaction(lambda t: t.execute_update("DELETE FROM links"))))
found.append(error(exceptions.InvalidArgument, lambda: query("DELETE FROM links WHERE TRUE")))
found.append(error(exceptions.InvalidArgument, lambda: database.execute_partitioned_dml("INSERT INTO links (code, url) VALUES ('a', 'b')")))
found.append(error(exceptions.InvalidArgument, lambda: query("SELECT code FROM links WHERE clicks = @n", n=[1])))
return found`)
  assert.deepStrictEqual(out, new Array(12).fill('InvalidArgument'))
})

// ---- mutations and reads by key -----------------------------------------------------------------------------------

test('mutations are written at the commit with Spanner\'s rules', async () => {
  const out = await respond(`put(("a", "u"))
found = [error(exceptions.AlreadyExists, lambda: put(("z", "new"), ("a", "u")))]
def one(kind, *args):
    def go():
        with database.batch() as batch:
            getattr(batch, kind)("links", *args)
    return go
found.append(error(exceptions.NotFound, one("update", ["code", "url"], [["nope", "u"]])))
found.append(error(exceptions.FailedPrecondition, one("insert_or_update", ["url"], [["u"]])))
found.append(error(exceptions.NotFound, one("insert", ["code", "bad"], [["q", "u"]])))
found.append(error(exceptions.FailedPrecondition, one("insert", ["code"], [["q"]])))
found.append(query("SELECT COUNT(*) FROM links")[0][0])   # a failed commit wrote nothing
with database.batch() as batch:
    batch.update("links", ["code", "clicks"], [["a", 5]])
    batch.insert_or_update("links", ["code", "url", "made"], [["b", "v", spanner.COMMIT_TIMESTAMP]])
with database.batch() as batch:
    batch.replace("links", ["code", "url"], [["a", "again"]])
    batch.delete("links", spanner.KeySet(keys=[["nobody"]]))
found.append(query("SELECT code, url, clicks, made IS NOT NULL FROM links ORDER BY code"))
def work(t):
    t.insert("rooms", ["id", "who"], [["r", "me"]])
    return list(t.read("rooms", ["id"], spanner.KeySet(all_=True)))     # a mutation is not read before the commit
found.append(database.run_in_transaction(work))
with database.mutation_groups() as groups:
    groups.group().insert("rooms", ["id", "who"], [["s", "me"]])
    groups.group().insert("rooms", ["id", "who"], [["r", "you"]])
    found.append([r.status.code for r in groups.batch_write()])
found.append(query("SELECT id FROM rooms ORDER BY id"))
found.append(database.execute_partitioned_dml("DELETE FROM rooms WHERE TRUE"))
return found`)
  assert.deepStrictEqual(out, ['AlreadyExists', 'NotFound', 'FailedPrecondition', 'NotFound', 'FailedPrecondition', 1,
    [['a', 'again', 0, false], ['b', 'v', 0, true]], [], [0, 6], [['r'], ['s']], 2])
})

test('reads by key set, range, index and limit', async () => {
  const out = await respond(`with database.batch() as batch:
    batch.insert("visits", ["link", "at", "info", "seen"], [["x", 1, {"k": [1]}, True], ["x", 2, None, False], ["x", 3, None, None], ["y", 1, None, None], ["z", 9, None, None]])
    batch.insert("links", ["code", "url"], [["a", "u2"], ["b", "u1"]])
def read(*args, **kw):
    with database.snapshot() as snapshot:
        return list(snapshot.read(*args, **kw))
def keys(table="visits", columns=("link", "at"), **kw):
    return [r[0] + str(r[1]) for r in read(table, list(columns), spanner.KeySet(**kw))]
R = spanner.KeyRange
with database.snapshot() as snapshot:
    first = snapshot.read("visits", ["info", "seen"], spanner.KeySet(keys=[["x", 1]])).to_dict_list()
return [
    keys(keys=[["y", 1], ["x", 2], ["q", 1]]),
    keys(ranges=[R(start_closed=["x", 2], end_closed=["y"])]),
    keys(ranges=[R(start_open=["x"], end_open=["z", 9])]),
    keys(ranges=[R(start_closed=["x"], end_open=["x", 3])]),
    keys(keys=[]),
    read("links", ["url", "code"], spanner.KeySet(all_=True), index="links_url"),
    read("links", ["code"], spanner.KeySet(keys=[["u1"]]), index="links_url"),
    read("links", ["code"], spanner.KeySet(all_=True), limit=1),
    error(exceptions.InvalidArgument, lambda: read("links", ["clicks"], spanner.KeySet(all_=True), index="links_url")),
    error(exceptions.NotFound, lambda: read("links", ["code"], spanner.KeySet(all_=True), index="nope")),
    error(exceptions.NotFound, lambda: read("nope", ["code"], spanner.KeySet(all_=True))),
    first,
]`)
  assert.deepStrictEqual(out, [['x2', 'y1'], ['x2', 'x3', 'y1'], ['y1'], ['x1', 'x2'], [], [['u1', 'b'], ['u2', 'a']], [['b']], [['a']],
    'InvalidArgument', 'NotFound', 'NotFound', [{ info: { k: [1] }, seen: true }]])
})

// ---- transactions and snapshots -----------------------------------------------------------------------------------

test('a failed statement leaves the transaction open; an exception rolls it back', async () => {
  const out = await respond(`def work(t):
    t.execute_update("INSERT INTO links (code, url) VALUES ('a', 'u')")
    seen = error(exceptions.AlreadyExists, lambda: t.execute_update("INSERT INTO links (code, url) VALUES ('a', 'v')"))
    t.execute_update("INSERT INTO links (code, url) VALUES ('b', 'u')")
    return seen
def broken(t):
    t.execute_update("DELETE FROM links WHERE TRUE")
    raise ValueError("no")
found = [database.run_in_transaction(work), error(ValueError, lambda: database.run_in_transaction(broken))]
found.append(error(RuntimeError, lambda: database.run_in_transaction(lambda t: database.run_in_transaction(work))))
found.append(error(exceptions.FailedPrecondition, lambda: database.run_in_transaction(lambda t: query("SELECT 1"))))
found.append(error(ValueError, lambda: database.run_in_transaction(lambda t: None)))
def late(t):
    t.execute_update("UPDATE links SET made = PENDING_COMMIT_TIMESTAMP() WHERE code = 'a'")
    return error(exceptions.InvalidArgument, lambda: list(t.execute_sql("SELECT made FROM links")))
found.append(database.run_in_transaction(late))
found.append(len(query("SELECT code FROM links WHERE made IS NOT NULL")))
with database.session().transaction() as t:
    t.execute_update("DELETE FROM links WHERE code = 'b'")
found.append(query("SELECT code FROM links"))
return found`)
  assert.deepStrictEqual(out, ['AlreadyExists', 'ValueError', 'RuntimeError', 'FailedPrecondition', 'ValueError', 'InvalidArgument', 1, [['a']]])
})

test('snapshots: one use, several reads of one moment, and stale reads', async () => {
  const trace = await run(`put(("a", "u"))
found = []
with database.snapshot() as snapshot:
    list(snapshot.execute_sql("SELECT 1"))
    found.append(error(ValueError, lambda: snapshot.execute_sql("SELECT 1")))
with database.snapshot(multi_use=True) as snapshot:
    first = len(list(snapshot.execute_sql("SELECT * FROM links")))
    put(("b", "u"))
    found.append([first, len(list(snapshot.read("links", ["code"], spanner.KeySet(all_=True)))), len(query("SELECT * FROM links"))])
def stale(**kw):
    with database.snapshot(**kw) as snapshot:
        return len(list(snapshot.execute_sql("SELECT * FROM links")))
found.append(error(exceptions.FailedPrecondition, lambda: stale(exact_staleness=timedelta(seconds=10))))
found.append(stale(max_staleness=timedelta(seconds=10)))
return found`)
  assert.deepStrictEqual(trace.response, ['ValueError', [1, 1, 2], 'FailedPrecondition', 2])
})

// Why: `*` becomes several columns, so a BOOL after it is not where the SELECT list says
test('a comparison beside `*` comes back as a bool in its own column', async () => {
  const out = await respond(`put(("a", "u"))
return [query("SELECT *, clicks > 10 AS hot FROM links"), query("SELECT clicks = 0 AS cold, l.*, clicks FROM links AS l"),
        query("SELECT clicks = 0, * FROM links"), query("SELECT DISTINCT CASE WHEN clicks > 1 THEN 'x' ELSE 'y' END FROM links"),
        query("WITH t AS (SELECT code FROM links) SELECT *, code = 'a' FROM t"),
        query("SELECT *, clicks IS DISTINCT FROM 1 AS other, code FROM links"),
        error(exceptions.InvalidArgument, lambda: query("SELECT *, clicks > 1, * FROM links"))]`)
  const row = ['a', 'u', 0, null]
  assert.deepStrictEqual(out, [[[...row, false]], [[true, ...row, 0]], [[true, ...row]], [['y']], [['a', true]],
    [[...row, true, 'a']], 'InvalidArgument'])
})

// Why: with a parameter the statement is read for placeholders, where a lone % is an error
test('MOD and a % in a name work with and without parameters', async () => {
  const out = await respond(`put(("a", "u"))
return [query("SELECT MOD(@n, 3), code AS \`100%\` FROM links WHERE MOD(@n, 2) = 1", n=7),
        query("SELECT MOD(7, 3), code AS \`100%\` FROM links WHERE url LIKE 'u%'")]`)
  assert.deepStrictEqual(out, [[[1, 'a']], [[1, 'a']]])
})

// Why: begin() is how a program says "this moment"; the data must be fixed then, not at the first read
test('a snapshot\'s data is fixed by begin(), at one round trip', async () => {
  const trace = await run(`put(("a", "u"))
found = []
def count(snapshot):
    return len(list(snapshot.execute_sql("SELECT * FROM links")))
with database.snapshot(multi_use=True) as snapshot:
    snapshot.begin()
    put(("b", "u"))
    found.append(count(snapshot))
with database.snapshot(multi_use=True) as snapshot:
    put(("c", "u"))
    found.append(count(snapshot))
time.sleep(20)
for kw in (lambda: {"exact_staleness": timedelta(seconds=10)}, lambda: {"read_timestamp": datetime.now(timezone.utc)}):
    with database.snapshot(multi_use=True, **kw()) as snapshot:
        snapshot.begin()
        put(("d%d" % len(found), "u"))
        found.append(count(snapshot))
    time.sleep(20)
stamp = datetime.now(timezone.utc)
time.sleep(20)
put(("e", "u"))
with database.snapshot(multi_use=True, read_timestamp=stamp) as snapshot:
    found.append(error(exceptions.FailedPrecondition, snapshot.begin))
batch = database.batch_snapshot()
parts = list(batch.generate_query_batches("SELECT * FROM links"))
put(("f", "u"))
found.append(len(list(batch.process(parts[0]))))
return found`, { head: 'import time\nfrom datetime import datetime, timezone\n' })
  assert.deepStrictEqual(trace.response, [1, 3, 3, 4, 'FailedPrecondition', 6])
  assert.strictEqual(trace.hops.filter((h) => h.operation === 'BEGIN').length, 4)
})

// ---- the race ---------------------------------------------------------------------------------------------------

const RACE = `from katta.gcp import spanner, exceptions
database = spanner.Client().instance("main").database("app_db")

def setup():
    with database.batch() as batch:
        batch.insert("links", ["code", "url"], [["a", "u"]])

def clicks(transaction):
    return transaction.execute_sql("SELECT clicks FROM links WHERE code = 'a'").one()[0]

def read_mutation(who):
    def work(transaction):
        n = list(transaction.read("links", ["clicks"], spanner.KeySet(keys=[["a"]])))[0][0]
        transaction.update("links", ["code", "clicks"], [["a", n + 1]])
    database.run_in_transaction(work)

def query_dml(who):
    database.run_in_transaction(lambda t: t.execute_update("UPDATE links SET clicks = @n WHERE code = 'a'", params={"n": clicks(t) + 1}))

def batch_dml(who):
    database.run_in_transaction(lambda t: t.batch_update([("UPDATE links SET clicks = @n WHERE code = 'a'", {"n": clicks(t) + 1}, None)]))

def outside(who):
    with database.snapshot() as snapshot:
        n = snapshot.execute_sql("SELECT clicks FROM links WHERE code = 'a'").one()[0]
    with database.batch() as batch:
        batch.update("links", ["code", "clicks"], [["a", n + 1]])

def one_room(who):
    def work(transaction):
        if transaction.execute_sql("SELECT COUNT(*) FROM rooms").one()[0] < 1:
            transaction.insert("rooms", ["id", "who"], [[who, who]])
    database.run_in_transaction(work)

def one_room_dml(who):
    database.run_in_transaction(lambda t: t.execute_update(
        "INSERT INTO rooms (id, who) SELECT @w, @w FROM links WHERE (SELECT COUNT(*) FROM rooms) < 1", params={"w": who}))

def same_key(who):
    def work(transaction):
        if not list(transaction.execute_sql("SELECT who FROM rooms WHERE id = 'r'")):
            transaction.execute_update("INSERT INTO rooms (id, who) VALUES ('r', @w)", params={"w": who})
    database.run_in_transaction(work)
`

function race(fn) {
  const out = runtime.runRace({
    seed: 1, files: { 'app.py': RACE }, parts: parts(), latency: K.loadLatencyTable(),
    setup: [{ module: 'app', function: 'setup' }],
    requests: ['x', 'y'].map((who) => ({ module: 'app', function: fn, args: [who] })),
  })
  assert.ok(out.ok, JSON.stringify(out.violations || out.error))
  assert.ok(out.schedules.length > 2)
  for (const s of out.schedules) {
    assert.strictEqual(s.diverged, null, `${fn} ${s.label}`)
    assert.ok(s.responses.every((r) => !r.error), `${fn} ${s.label}: ${JSON.stringify(s.responses)}`)
  }
  return out.schedules
}

// Why: serializable is what a design chooses Spanner for; PostgreSQL's READ COMMITTED would lose one of each pair
test('two read-write transactions are serializable in every order; a snapshot then a batch is not', () => {
  for (const fn of ['read_mutation', 'query_dml', 'batch_dml']) {
    for (const s of race(fn)) assert.strictEqual(s.tables.app_db.links[0][2], 2, `${fn} ${s.label}`)
  }
  assert.ok(race('outside').some((s) => s.tables.app_db.links[0][2] === 1))
  for (const fn of ['one_room', 'one_room_dml', 'same_key']) {
    for (const s of race(fn)) assert.strictEqual(s.tables.app_db.rooms.length, 1, `${fn} ${s.label}`)
  }
})

// ---- cost ---------------------------------------------------------------------------------------------------------

// Why: the meter prices a Spanner transaction like any other, though no BEGIN opens it
test('a commit counts its mutations, and the row it changes is held for the transaction', () => {
  const code = `${HEAD}
def handle():
    put(("a", "u"))
    def work(t):
        list(t.read("links", ["clicks"], spanner.KeySet(keys=[["a"]])))
        t.update("links", ["code", "clicks"], [["a", 1]])
    database.run_in_transaction(work)
    return 1
`
  const req = JSON.stringify({ files: { 'app.py': code }, parts: parts(), latency: K.loadLatencyTable() })
  const trace = runtime.evalTrusted(`
import json
from katta.world import World
req = json.loads(${JSON.stringify(req)})
World(1, req["files"], parts=req["parts"], latency=req["latency"], meter=True).request("app", "handle").to_dict()
`)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  const [, batch, read, commit] = trace.hops
  assert.deepStrictEqual([batch.operation, read.operation, commit.operation], ['INSERT', 'SELECT', 'COMMIT'])
  priceSql([trace], { app_db: 'sql-database' })
  assert.strictEqual(commit.detail.meter.units, 1 + ROW_UNITS)
  assert.deepStrictEqual([read.detail.meter.holds, read.detail.meter.primary], [1, true])
  assert.strictEqual(read.detail.meter.heldMs, commit.end_ms - read.start_ms)
})

// ---- faults and refusals ------------------------------------------------------------------------------------------

test('a stopped or slow database raises what the client raises', async () => {
  const code = `${HEAD}
def handle():
    found = []
    for fn in (lambda: query("SELECT 1"), lambda: put(("a", "u")),
               lambda: database.run_in_transaction(lambda t: t.execute_update("DELETE FROM links WHERE TRUE"))):
        try:
            fn()
        except (exceptions.ServiceUnavailable, exceptions.DeadlineExceeded) as e:
            found.append(type(e).__name__)
    return found
`
  for (const [action, args, want] of [['kill', {}, 'ServiceUnavailable'], ['slow', { extra_ms: 200000 }, 'DeadlineExceeded']]) {
    const { trace } = await K.runWorld({ code, parts: parts(), calls: [{ module: 'app', function: 'handle', actions: [{ part: 'app_db', action, args }] }] })
    assert.deepStrictEqual(trace.response, [want, want, want], JSON.stringify(trace.error))
  }
})

test('queues, management and another kind of database are refused with what to do', async () => {
  const code = `${HEAD}
def message(kind, fn):
    try:
        fn()
    except kind as e:
        return str(e)

def handle():
    with database.batch() as batch:
        queue = message(exceptions.MethodNotImplemented, lambda: batch.send("q", ["k"]))
    other = spanner.Client().instance("main").database("other")
    return [queue, message(exceptions.GoogleAPICallError, database.create),
            message(exceptions.NotFound, lambda: other.run_in_transaction(lambda t: t.execute_update("DELETE FROM links WHERE TRUE")))]
`
  const { trace } = await K.runWorld({ code, parts: [db(), db('gcp.cloud-sql', 'other')] })
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  const [queue, create, other] = trace.response
  assert.match(queue, /pubsub_v1/)
  assert.match(create, /management operation.*app_db\.sql/)
  assert.match(other, /not a Spanner part/)
})

// ---- the design ---------------------------------------------------------------------------------------------------

const APP = `from katta.gcp import spanner

database = spanner.Client().instance("main").database("links-db")
`
const build = (component, code = APP, arrows = ['links_db']) => buildDesign({
  canvas: {
    parts: [{ id: 'api', kind: 'server' }, { id: 'links_db', kind: 'sql-database', ...(component && { component }) }],
    arrows: arrows.map((to) => ({ from: 'api', to })),
  },
  files: { 'api.py': code, 'links_db.sql': SCHEMA },
  runtime,
  latency: K.loadLatencyTable(),
})

test('the build asks for the arrow to the database, and names another cloud\'s part', async () => {
  for (const component of [undefined, 'gcp.spanner']) {
    const built = await build(component)
    assert.deepStrictEqual([built.ok, built.errors, built.wiringFound], [true, [], []], String(component))
  }
  const noArrow = await build('gcp.spanner', APP, [])
  assert.match(JSON.stringify(noArrow.wiringFound), /links_db/)
  const other = await build('aws.aurora')
  assert.strictEqual(other.ok, false)
  assert.match(other.errors[0].message, /Google Cloud libraries work only on Google Cloud parts.*sql/)
  // another library's `database(...)` is not read without spanner
  const own = await build('gcp.spanner', 'class Box:\n    def database(self, name):\n        return name\n\nBox().database("zzz")\n')
  assert.deepStrictEqual([own.ok, own.errors], [true, []])
})
