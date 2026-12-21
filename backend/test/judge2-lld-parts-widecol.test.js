// tests: the wide-column part simulator and the reader's `cql` client (plan phase L4b, 24-FORMATS.md section 5 and
// Decision 6): the `.cql` schema, the CQL subset with cassandra-driver's result shapes, clustering order and slices,
// lightweight transactions and races, per-cell TTL on the simulated clock, the driver's errors, faults and determinism.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, cqlPart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

// Why zero latency for timing tests: TTL boundaries are checked to the millisecond.
const table = loadLatencyTable()
const NO_LATENCY = { ...table, 'wide-column-database': { ...table['wide-column-database'], read_ms: 0, write_ms: 0 } }

// Why these tables: messages has a DESC and an ASC clustering column (the chat feed of 24 section 5.2); aliases has
// only a partition key (claims and races); sessions has a default TTL.
const SCHEMA = `-- chat_db.cql
CREATE TABLE messages (
  room_id text,
  sent_at timestamp,
  msg_id int,
  body text,
  author text,
  PRIMARY KEY ((room_id), sent_at, msg_id)
) WITH CLUSTERING ORDER BY (sent_at DESC, msg_id ASC);

CREATE TABLE aliases (code text PRIMARY KEY, url text, owner text, hits bigint);

CREATE TABLE sessions (id uuid PRIMARY KEY, user_id bigint, made timeuuid, ok boolean, score double, raw blob)
  WITH default_time_to_live = 10;
`
const chat = (text = SCHEMA) => cqlPart('chat_db', text)
const prelude = `from katta import cql, InvalidRequest, AlreadyExists, NoHostAvailable, ReadTimeout, WriteTimeout, Timeout, RequestValidationException, DriverException
import datetime
import uuid
s = cql("chat_db")
INSERT = "INSERT INTO messages (room_id, sent_at, msg_id, body) VALUES (%s, %s, %s, %s)"
def err(fn):
    try:
        fn()
        return "ok"
    except (DriverException, NoHostAvailable, TypeError, ValueError, RuntimeError) as e:
        return type(e).__name__ + ": " + str(e)
def seed():
    for ms, mid, body in [(1000, 1, "a"), (2000, 1, "b"), (2000, 2, "c"), (3000, 1, "d"), (4000, 1, "e")]:
        s.execute(INSERT, ("r1", ms, mid, body))
    s.execute(INSERT, ("r2", 1000, 1, "other room"))
`

// Runs `body` (reader code after the prelude) as one request and returns its response, failing on a trace error.
async function respond(body, opts = {}) {
  const { trace, result } = await runWorld({ code: prelude + body, parts: [chat()], ...opts })
  assert.ok(result.ok, `world refused: ${JSON.stringify(result.violations)}`)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// Builds the part from `text`, expects the world to refuse it, and returns the first violation.
async function schemaRefusal(text) {
  const { result } = await runWorld({ code: 'def handle():\n    return 1\n', parts: [chat(text)] })
  assert.strictEqual(result.ok, false, `expected a refusal for:\n${text}`)
  return result.violations[0]
}

// ---- reads and writes -------------------------------------------------------------------------------------------

// Why: the feed read of 24 section 5.3: rows in clustering order (newest first here), named-tuple rows, `.one()` and
// `.all()`, SELECT * in Cassandra's column order, timestamps back as datetimes, and COUNT(*).
test('select: clustering order, named-tuple rows, one/all, SELECT * column order, datetimes, LIMIT, COUNT', async () => {
  const r = await respond(`
def handle():
    seed()
    rows = s.execute("SELECT sent_at, msg_id, body FROM messages WHERE room_id = %s", ("r1",))
    first = s.execute("SELECT * FROM messages WHERE room_id = %s LIMIT 1", ("r1",)).one()
    return [[r.body for r in rows], type(rows.one()).__name__, rows.one().sent_at.isoformat(), list(first._fields),
            [r.body for r in s.execute("SELECT body FROM messages WHERE room_id = %s LIMIT 2", ("r1",)).all()],
            s.execute("SELECT COUNT(*) FROM messages WHERE room_id = %s", ("r1",)).one().count,
            s.execute("SELECT body FROM messages WHERE room_id = %s", ("nobody",)).one(), rows.column_names]
`)
  assert.deepStrictEqual(r, [['e', 'd', 'b', 'c', 'a'], 'Row', '1970-01-01T00:00:04', ['room_id', 'sent_at', 'msg_id', 'author', 'body'],
    ['e', 'd'], 5, null, ['sent_at', 'msg_id', 'body']])
})

// Why: slices on a DESC clustering column are where a sorted store most easily gets the direction wrong; each
// operator, both bounds together, an equality prefix plus a slice, and ORDER BY reversal must match Cassandra.
test('select: clustering slices on a DESC column, an equality prefix with a slice, ORDER BY reversal', async () => {
  const r = await respond(`
def bodies(where, params, extra=""):
    return [r.body for r in s.execute("SELECT body FROM messages WHERE room_id = %s " + where + extra, params)]
def handle():
    seed()
    return [
        bodies("AND sent_at > %s", ("r1", 2000)), bodies("AND sent_at >= %s", ("r1", 2000)),
        bodies("AND sent_at < %s", ("r1", 2000)), bodies("AND sent_at <= %s", ("r1", 2000)),
        bodies("AND sent_at > %s AND sent_at < %s", ("r1", 1000, 4000)),
        bodies("AND sent_at = %s AND msg_id > %s", ("r1", 2000, 1)), bodies("AND sent_at = %s", ("r1", 2000)),
        bodies("", ("r1",), " ORDER BY sent_at ASC"), bodies("", ("r1",), " ORDER BY sent_at DESC LIMIT 2"),
        bodies("AND sent_at > %s", ("r1", datetime.datetime(1970, 1, 1, 0, 0, 3))),
    ]
`)
  assert.deepStrictEqual(r, [['e', 'd'], ['e', 'd', 'b', 'c'], ['a'], ['b', 'c', 'a'], ['d', 'b', 'c'], ['c'], ['b', 'c'],
    ['a', 'c', 'b', 'd', 'e'], ['e', 'd'], ['e']])
})

// Why: UPDATE is an upsert, a null write deletes a cell, DELETE takes a row, some columns, or a whole partition or
// prefix; an UPDATE-made row vanishes when its last cell goes, an INSERT-made row stays (its row marker).
test('writes: UPDATE upserts, null deletes a cell, DELETE row, columns and partition, row markers', async () => {
  const r = await respond(`
def one(code):
    row = s.execute("SELECT * FROM aliases WHERE code = %s", (code,)).one()
    return None if row is None else [row.code, row.url, row.owner]
def handle():
    out = []
    s.execute("UPDATE aliases SET url = %s, owner = %s WHERE code = %s", ("u1", "ann", "x"))
    out.append(one("x"))
    s.execute("UPDATE aliases SET url = %s WHERE code = %s", (None, "x"))
    out.append(one("x"))
    s.execute("DELETE owner FROM aliases WHERE code = %s", ("x",))
    out.append(one("x"))
    s.execute("INSERT INTO aliases (code, url) VALUES (%s, %s)", ("y", "u2"))
    s.execute("DELETE url FROM aliases WHERE code = %s", ("y",))
    out.append(one("y"))
    s.execute("DELETE FROM aliases WHERE code = %s", ("y",))
    out.append(one("y"))
    seed()
    s.execute("DELETE FROM messages WHERE room_id = %s AND sent_at = %s", ("r1", 2000))
    out.append([r.body for r in s.execute("SELECT body FROM messages WHERE room_id = %s", ("r1",))])
    s.execute("DELETE FROM messages WHERE room_id = %s", ("r1",))
    out.append(s.execute("SELECT COUNT(*) FROM messages WHERE room_id = %s", ("r1",)).one().count)
    out.append(err(lambda: s.execute(INSERT, ("r1", 1, 1, "x")).was_applied))
    return out
`)
  assert.deepStrictEqual(r, [['x', 'u1', 'ann'], ['x', null, 'ann'], null, ['y', null, null], null, ['e', 'd', 'a'], 0,
    'RuntimeError: was_applied is only available for lightweight transactions (IF NOT EXISTS, IF EXISTS, IF ...)'])
})

// Why: every type of the subset must round-trip as the driver returns it, and a value of the wrong type must fail
// with InvalidRequest naming the column, before anything is written; so must a row past Keyspaces' 1 MB cap.
test('types: every column type round-trips; wrong types, out-of-range ints, non-v1 timeuuids and rows over 1 MB are refused', async () => {
  const r = await respond(`
def handle():
    sid = uuid.uuid4()
    s.execute("INSERT INTO sessions (id, user_id, made, ok, score, raw) VALUES (%s, %s, now(), %s, %s, %s)", (sid, 2 ** 40, True, 1, b"\\x00\\x01"))
    row = s.execute("SELECT * FROM sessions WHERE id = %s", (sid,)).one()
    return [row.id == sid, row.user_id, row.made.version, row.ok, row.score, type(row.score).__name__, row.raw.hex(),
            err(lambda: s.execute("INSERT INTO aliases (code, hits) VALUES (%s, %s)", ("a", "many"))),
            err(lambda: s.execute("INSERT INTO messages (room_id, sent_at, msg_id) VALUES (%s, %s, %s)", ("r", 1, 2 ** 31))),
            err(lambda: s.execute("INSERT INTO sessions (id, made) VALUES (%s, %s)", (sid, uuid.uuid4()))),
            s.execute("SELECT COUNT(*) FROM aliases WHERE code = %s", ("a",)).one().count,
            err(lambda: s.execute("UPDATE aliases SET url = %s WHERE code = %s", ("x" * (1024 * 1024), "big"))),
            s.execute("SELECT COUNT(*) FROM aliases WHERE code = %s", ("big",)).one().count]
`)
  assert.deepStrictEqual(r.slice(0, 7), [true, 1099511627776, 1, true, 1, 'float', '0001'])
  assert.match(r[7], /^InvalidRequest: Error from server: code=2200 \[Invalid query\] message="Invalid value 'many' for column hits of type bigint"$/)
  assert.match(r[8], /Invalid value 2147483648 for column msg_id of type int/)
  assert.match(r[9], /for column made of type timeuuid/)
  assert.strictEqual(r[10], 0)
  assert.match(r[11], /The row size \(\d+ bytes\) exceeds the maximum allowed row size of 1048576 bytes/)
  assert.strictEqual(r[12], 0)
})

// ---- lightweight transactions and races -------------------------------------------------------------------------

// Why: create-if-absent is the alias race of later phases: of two writers exactly one is applied; the loser's row has
// [applied]=False and the winner's values, as Cassandra answers.
test('race: two INSERT ... IF NOT EXISTS of one alias, exactly one applied; the loser sees the winner', async () => {
  const code = prelude + `
def claim(who):
    rs = s.execute("INSERT INTO aliases (code, url, owner) VALUES (%s, %s, %s) IF NOT EXISTS", ("abc", "http://" + who, who))
    row = rs.one()
    return [rs.was_applied, row.applied, list(row._fields), getattr(row, "owner", None)]
`
  const { traces } = await runWorld({ code, parts: [chat()], calls: [{ module: 'app', function: 'claim', args: ['w1'] }, { module: 'app', function: 'claim', args: ['w2'] }] })
  assert.deepStrictEqual(traces[0].response, [true, true, ['applied'], null])
  assert.deepStrictEqual(traces[1].response, [false, false, ['applied', 'code', 'hits', 'owner', 'url'], 'w1'])
  assert.strictEqual(traces[1].hops[1].detail.lwt, true)
})

// Why: compare-and-set (UPDATE ... IF col = v) is how a counter or a state machine advances safely; IF EXISTS on
// UPDATE and DELETE must not create or delete what is not there.
test('lightweight transactions: UPDATE IF col = v (compare-and-set), IF EXISTS on UPDATE and DELETE', async () => {
  const r = await respond(`
def cas(old, new):
    rs = s.execute("UPDATE aliases SET hits = %s WHERE code = %s IF hits = %s", (new, "x", old))
    return [rs.was_applied] + ([] if rs.was_applied else [rs.one().hits])
def handle():
    s.execute("INSERT INTO aliases (code, hits) VALUES (%s, %s)", ("x", 1))
    out = [cas(1, 2), cas(1, 3), cas(2, 3)]
    out.append(s.execute("UPDATE aliases SET url = %s WHERE code = %s IF EXISTS", ("u", "nope")).was_applied)
    out.append(s.execute("SELECT * FROM aliases WHERE code = %s", ("nope",)).one())
    out.append(s.execute("DELETE FROM aliases WHERE code = %s IF EXISTS", ("nope",)).was_applied)
    out.append(s.execute("DELETE FROM aliases WHERE code = %s IF EXISTS", ("x",)).was_applied)
    out.append(s.execute("UPDATE aliases SET url = %s WHERE code = %s IF hits = %s", ("u", "gone", 1)).was_applied)
    return out
`)
  assert.deepStrictEqual(r, [[true], [false, 2], [true], false, null, false, true, false])
})

// ---- time to live -----------------------------------------------------------------------------------------------

// Why: Decision 5: a cell is gone for every read at its expiry on the seeded clock; USING TTL on an INSERT expires the
// row, on an UPDATE only the cells it set (the INSERT's row stays), and default_time_to_live applies when none is given.
test('TTL: USING TTL and default_time_to_live expire at the exact millisecond; an UPDATE TTL expires only its cells', async () => {
  const code = prelude + `
def write():
    s.execute("INSERT INTO aliases (code, url) VALUES (%s, %s) USING TTL 5", ("t", "u"))
    s.execute("INSERT INTO aliases (code, url) VALUES (%s, %s)", ("k", "keep"))
    s.execute("UPDATE aliases USING TTL 5 SET owner = %s WHERE code = %s", ("ann", "k"))
    s.execute("INSERT INTO sessions (id, ok) VALUES (%s, %s)", (uuid.UUID(int=1), True))
def look():
    t = s.execute("SELECT url FROM aliases WHERE code = %s", ("t",)).one()
    k = s.execute("SELECT url, owner FROM aliases WHERE code = %s", ("k",)).one()
    sess = s.execute("SELECT ok FROM sessions WHERE id = %s", (uuid.UUID(int=1),)).one()
    return [t is not None, [k.url, k.owner], sess is not None]
`
  const { traces, result } = await runWorld({
    code, parts: [chat()], latency: NO_LATENCY,
    calls: [{ module: 'app', function: 'write' }, { module: 'app', function: 'look', advance_ms: 4999 },
      { module: 'app', function: 'look', advance_ms: 1 }, { module: 'app', function: 'look', advance_ms: 4999 },
      { module: 'app', function: 'look', advance_ms: 1 }],
  })
  assert.deepStrictEqual(traces.slice(1).map((t) => t.response), [
    [true, ['keep', 'ann'], true], [false, ['keep', null], true], [false, ['keep', null], true], [false, ['keep', null], false]])
  assert.ok(result.part_stats.chat_db.expired_cells >= 2)
})

// ---- statements and parameters ----------------------------------------------------------------------------------

// Why: prepared statements with `?` are the driver's usual form; %(name)s works for simple statements; a wrong count
// fails in the driver's words before anything runs.
test('parameters: prepared ? statements and bind(), %(name)s, wrong counts, and ? outside prepare', async () => {
  const r = await respond(`
def handle():
    ins = s.prepare("INSERT INTO aliases (code, url) VALUES (?, ?)")
    s.execute(ins, ("p1", "u1"))
    s.execute(ins.bind(["p2", "u2"]))
    s.execute("UPDATE aliases SET owner = %(o)s WHERE code = %(c)s", {"o": "ann", "c": "p1"})
    rows = [(r.code, r.url, r.owner) for c in ("p1", "p2") for r in s.execute("SELECT * FROM aliases WHERE code = %s", (c,))]
    return [rows, err(lambda: s.execute(ins, ("only",))), err(lambda: s.execute(INSERT, ("r1", 1))),
            err(lambda: s.execute("SELECT * FROM aliases WHERE code = ?", ("x",))), err(lambda: s.execute(INSERT, "r1"))]
`)
  assert.deepStrictEqual(r[0], [['p1', 'u1', 'ann'], ['p2', 'u2', null]])
  assert.match(r[1], /Too few arguments provided to bind\(\) \(got 1, expected 2\)/)
  assert.match(r[2], /not enough arguments for format string/)
  assert.match(r[3], /Invalid amount of bind variables/)
  assert.match(r[4], /parameters must be a tuple or a list/)
})

// Why: review finding: an equality and a slice on one clustering column silently dropped the slice; Cassandra refuses
// it with InvalidRequest in either order, with the wording of whichever relation came second.
test('errors: an equality and a slice on one clustering column are refused in either order', async () => {
  const r = await respond(`
def handle():
    seed()
    q = "SELECT body FROM messages WHERE room_id = 'r1' AND "
    return [err(lambda: s.execute(q + "sent_at = 2000 AND sent_at > 1000")),
            err(lambda: s.execute(q + "sent_at > 1000 AND sent_at = 2000"))]
`)
  assert.match(r[0], /^InvalidRequest: .*sent_at cannot be restricted by more than one relation if it includes an Equal/)
  assert.match(r[1], /^InvalidRequest: .*Column "sent_at" cannot be restricted by both an equality and an inequality relation/)
})

// Why: what is outside the subset or breaks Cassandra's query rules must fail with InvalidRequest and a message that
// says what to do (24 section 5.2 "Refused first"); CREATE TABLE of an existing table is AlreadyExists.
test('errors: filtering, missing keys, ALLOW FILTERING, BATCH, IN, unknown names, DDL in code, the driver class tree', async () => {
  const r = await respond(`
def handle():
    return [
        err(lambda: s.execute("SELECT * FROM messages WHERE body = %s", ("a",))),
        err(lambda: s.execute("SELECT * FROM messages WHERE room_id = %s AND msg_id = %s", ("r", 1))),
        err(lambda: s.execute("SELECT * FROM messages WHERE room_id = %s ALLOW FILTERING", ("r",))),
        err(lambda: s.execute("BEGIN BATCH INSERT INTO aliases (code) VALUES ('a'); APPLY BATCH")),
        err(lambda: s.execute("SELECT * FROM aliases WHERE code IN ('a', 'b')")),
        err(lambda: s.execute("SELECT * FROM nope WHERE a = 1")),
        err(lambda: s.execute("SELECT nope FROM aliases WHERE code = 'a'")),
        err(lambda: s.execute("INSERT INTO messages (room_id, body) VALUES ('r', 'x')")),
        err(lambda: s.execute("UPDATE messages SET body = 'x' WHERE room_id = 'r'")),
        err(lambda: s.execute("CREATE TABLE aliases (code text PRIMARY KEY)")),
        err(lambda: s.execute("CREATE TABLE fresh (a text PRIMARY KEY)")),
        err(lambda: s.execute("SELECT * FROM aliases")),
        err(lambda: s.execute("SELEKT * FROM aliases")),
        [issubclass(InvalidRequest, RequestValidationException), issubclass(ReadTimeout, Timeout), issubclass(AlreadyExists, RequestValidationException)],
        err(lambda: cql("other")),
    ]
`)
  assert.match(r[0], /^InvalidRequest: .*Cannot execute this query as it might involve data filtering .* use ALLOW FILTERING"$/)
  assert.match(r[1], /PRIMARY KEY column "msg_id" cannot be restricted as preceding column "sent_at" is not restricted/)
  assert.match(r[2], /ALLOW FILTERING is not available/)
  assert.match(r[3], /BEGIN is not available: batches are not available/)
  assert.match(r[4], /IN restrictions are not available/)
  assert.match(r[5], /unconfigured table nope/)
  assert.match(r[6], /Undefined column name nope/)
  assert.match(r[7], /Some clustering keys are missing: sent_at, msg_id/)
  assert.match(r[8], /Some clustering keys are missing: sent_at, msg_id/)
  assert.strictEqual(r[9], "AlreadyExists: Table 'chat_db.aliases' already exists")
  assert.match(r[10], /tables are created in the .cql file/)
  assert.match(r[11], /reads the whole table, which is outside the subset/)
  assert.match(r[12], /^InvalidRequest: .*no viable alternative at input 'SELEKT'/)
  assert.deepStrictEqual(r[13], [true, true, true])
  assert.match(r[14], /^NoHostAvailable: .*there is no wide-column database called 'other'/)
})

// ---- faults -----------------------------------------------------------------------------------------------------

// Why: a stopped cluster refuses at once with NoHostAvailable and keeps its data for a restart; a slow one times out
// on the replicas' own timeouts (read 5 s, write 2 s) with ReadTimeout or WriteTimeout, and a timed-out write is not
// applied.
test('faults: kill gives NoHostAvailable at once; slow past 2 s gives WriteTimeout (not applied), past 5 s ReadTimeout', async () => {
  const code = prelude + `
def put(code):
    try:
        s.execute("INSERT INTO aliases (code) VALUES (%s)", (code,))
        return "ok"
    except (NoHostAvailable, WriteTimeout) as e:
        return [type(e).__name__, str(e)[:40]]
def count(code):
    try:
        return s.execute("SELECT COUNT(*) FROM aliases WHERE code = %s", (code,)).one().count
    except ReadTimeout as e:
        return "ReadTimeout"
`
  const slow = (ms) => [{ part: 'chat_db', action: 'slow', args: { extra_ms: ms } }]
  const { traces } = await runWorld({
    code, parts: [chat()],
    calls: [{ module: 'app', function: 'put', args: ['a'] },
      { module: 'app', function: 'put', args: ['b'], actions: [{ part: 'chat_db', action: 'kill' }] },
      { module: 'app', function: 'count', args: ['a'], actions: [{ part: 'chat_db', action: 'restart' }] },
      { module: 'app', function: 'put', args: ['c'], actions: slow(2000) },
      { module: 'app', function: 'count', args: ['c'], actions: slow(4000) },
      { module: 'app', function: 'count', args: ['c'], actions: slow(5000) }],
  })
  assert.deepStrictEqual(traces[1].response, ['NoHostAvailable', "('Unable to complete the operation again"])
  assert.strictEqual(traces[1].hops[1].end_ms - traces[1].hops[1].start_ms, 1)
  assert.strictEqual(traces[2].response, 1)
  assert.deepStrictEqual(traces[3].response, ['WriteTimeout', 'Error from server: code=1100 [Coordinato'])
  assert.strictEqual(traces[3].hops[1].end_ms - traces[3].hops[1].start_ms, 2000)
  assert.strictEqual(traces[4].response, 0)
  assert.strictEqual(traces[5].response, 'ReadTimeout')
  assert.strictEqual(traces[5].hops[1].end_ms - traces[5].hops[1].start_ms, 5000)
})

// Why: snapshot is how a test sees contents (plain JSON in key order, timestamps as epoch milliseconds) and flush empties every table but keeps the schema.
test('Stateful: snapshot lists rows in partition and clustering order as JSON; flush empties and keeps the schema', async () => {
  const code = prelude + `
def fill():
    seed()
    s.execute("INSERT INTO sessions (id, raw) VALUES (%s, %s)", (uuid.UUID(int=5), b"\\xff"))
def after():
    s.execute("INSERT INTO aliases (code) VALUES ('z')")
    return s.execute("SELECT COUNT(*) FROM messages WHERE room_id = 'r1'").one().count
`
  const { result, traces } = await runWorld({
    code, parts: [chat()],
    calls: [{ module: 'app', function: 'fill' },
      { actions: [{ part: 'chat_db', action: 'snapshot' }, { part: 'chat_db', action: 'flush' }, { part: 'chat_db', action: 'snapshot' }] },
      { module: 'app', function: 'after' }],
  })
  const [before, , emptied] = result.action_results.map((a) => a.result)
  assert.deepStrictEqual(before.tables.messages.map((m) => [m.room_id, m.sent_at, m.msg_id, m.body]),
    [['r1', 4000, 1, 'e'], ['r1', 3000, 1, 'd'], ['r1', 2000, 1, 'b'], ['r1', 2000, 2, 'c'], ['r1', 1000, 1, 'a'], ['r2', 1000, 1, 'other room']])
  assert.deepStrictEqual(before.tables.sessions[0].raw, { $bytes: 'ff' })
  assert.strictEqual(before.tables.sessions[0].id, '00000000-0000-0000-0000-000000000005')
  assert.deepStrictEqual(emptied, { tables: { messages: [], aliases: [], sessions: [] } })
  assert.strictEqual(traces[1].response, 0)
  assert.deepStrictEqual(result.part_stats.chat_db.rows, { messages: 0, aliases: 1, sessions: 0 })
})

// ---- the file ---------------------------------------------------------------------------------------------------

// Why: a broken `<name>.cql` must stop the world with the line of the mistake, even inside a multi-line statement.
const BAD_SCHEMAS = [
  ['an unknown type, on its own line', 'CREATE TABLE t (\n  a text,\n  b strng,\n  PRIMARY KEY (a)\n);', 3, /unknown type 'strng'/],
  ['a collection column', '\nCREATE TABLE t (a text PRIMARY KEY, tags set<text>);', 2, /collection columns \(set\) are not available/],
  ['CREATE KEYSPACE', "CREATE KEYSPACE chat WITH replication = {'class': 'SimpleStrategy'};", 1, /holds CREATE TABLE statements only/],
  ['no primary key', 'CREATE TABLE t (a text, b int);', 1, /has no PRIMARY KEY/],
  ['a table created twice', 'CREATE TABLE t (a text PRIMARY KEY);\nCREATE TABLE t (a text PRIMARY KEY);', 2, /created twice/],
  ['an unknown table option', 'CREATE TABLE t (a text PRIMARY KEY)\n  WITH compaction = 1;', 2, /table option 'compaction' is not available/],
  ['a key column that does not exist', 'CREATE TABLE t (a text, PRIMARY KEY (a, b));', 1, /unknown column 'b'/],
  ['a clustering order out of key order', 'CREATE TABLE t (a text, b int, c int, PRIMARY KEY (a, b, c))\n WITH CLUSTERING ORDER BY (c DESC);', 2, /must name the clustering columns in the order/],
]
for (const [label, text, line, message] of BAD_SCHEMAS) {
  test(`schema: ${label} is refused with its line`, async () => {
    const v = await schemaRefusal(text)
    assert.strictEqual(v.file, 'chat_db.cql')
    assert.strictEqual(v.line, line)
    assert.match(v.message, message)
  })
}

// ---- latency and determinism ------------------------------------------------------------------------------------

// Why: hop costs come from capacity.yaml (point read 6 ms, write 5 ms), never from numbers in Python; the hop's
// operation is the CQL verb and its detail carries the statement for the meter.
test('latency: reads and writes cost the capacity.yaml numbers; the hop names the verb and the statement', async () => {
  assert.deepStrictEqual([table['wide-column-database'].read_ms, table['wide-column-database'].write_ms], [6, 5])
  const { trace } = await runWorld({ code: prelude + 'def handle():\n    s.execute(INSERT, ("r", 1, 1, "x"))\n    s.execute("SELECT body FROM messages WHERE room_id = %s", ("r",))\n', parts: [chat()] })
  const hops = trace.hops.filter((h) => h.part === 'chat_db')
  assert.deepStrictEqual(hops.map((h) => [h.operation, h.end_ms - h.start_ms]), [['INSERT', 5], ['SELECT', 6]])
  assert.deepStrictEqual([hops[1].detail.table, hops[1].detail.rows, hops[1].detail.cql.slice(0, 11)], ['messages', 1, 'SELECT body'])
})

// Why: uuid() and now() come from the seed and the simulated clock, so the same seed gives the same ids and trace,
// and two now() calls in one millisecond still differ and sort in call order.
test('determinism: uuid() and now() follow the seed and the clock; same seed, same trace', async () => {
  const code = prelude + `
def handle():
    for i in range(4):
        s.execute("INSERT INTO sessions (id, made, user_id) VALUES (uuid(), now(), %s)", (i,))
    a, b = s.execute("SELECT made FROM sessions WHERE id = uuid()").one(), None
    ids = []
    for i in range(3):
        u = uuid.UUID(int=i + 100)
        s.execute("INSERT INTO sessions (id, made) VALUES (%s, now())", (u,))
        ids.append(s.execute("SELECT made FROM sessions WHERE id = %s", (u,)).one().made)
    return [str(x) for x in ids] + [ids[0].time < ids[1].time < ids[2].time]
`
  const run = (seed) => runWorld({ code, parts: [chat()], seed, latency: NO_LATENCY })
  const [a, b, c] = [await run(5), await run(5), await run(6)]
  assert.strictEqual(JSON.stringify(a.result), JSON.stringify(b.result))
  assert.strictEqual(a.trace.response[3], true)
  assert.notStrictEqual(a.trace.response[0], c.trace.response[0])
})
