// tests: the SQL part simulator and the reader's `sql` client (plan phase L4, step a): the schema translation, the
// statement subset, psycopg-shaped errors and cursors, query plans, faults and determinism. Each test runs reader code
// through `runInWorld`, the way a real solution would, and says in a comment what it protects.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runWorld, sqlPart, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')

before(async () => { await getPythonRuntime() })

// The URL shortener's database file (24-FORMATS.md section 1.5 template, filled in the way a problem would).
const LINKS_SQL = `
CREATE TABLE links (
    code        TEXT        PRIMARY KEY,
    url         TEXT        NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    clicks      BIGINT      NOT NULL DEFAULT 0 CHECK (clicks >= 0)
);
CREATE INDEX links_created_at_idx ON links (created_at);
`
const links = () => sqlPart('links_db', LINKS_SQL)

// Runs one reader function against parts and returns its response; a trace error fails the test with the error shown.
async function respond(body, parts = [links()], opts = {}) {
  const code = `from katta import sql\ndb = sql("links_db")\n${body}`
  const { trace, result } = await runWorld({ code, parts, ...opts })
  assert.ok(result.ok, `world refused: ${JSON.stringify(result.violations)}`)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  return trace.response
}

// Builds a schema, expects the world to refuse it, and returns the violation (file, line, message).
async function schemaRefusal(sqlText) {
  const { result } = await runWorld({ code: 'def handle():\n    return 1\n', parts: [sqlPart('db', sqlText)] })
  assert.strictEqual(result.ok, false, `expected a refusal for: ${sqlText}`)
  assert.strictEqual(result.traces.length, 0, 'nothing may run with a broken schema')
  return result.violations[0]
}

// ---- schema translation ------------------------------------------------------------------------------------------

// Why: the type table of 24-FORMATS.md 1.2 only holds if every PostgreSQL type gets its extra check; a column that
// silently accepted 70000 in a SMALLINT would pass in this judge and fail in production.
test('schema: integer ranges, varchar length, boolean, uuid and json get the PostgreSQL errors and SQLSTATEs', async () => {
  const schema = `CREATE TABLE t (
    s SMALLINT, i INTEGER, b BIGINT, v VARCHAR(3), flag BOOLEAN, u UUID, j JSONB, f DOUBLE PRECISION, raw BYTEA
  );`
  const body = `
def attempt(sqltext, params):
    try:
        db.execute(sqltext, params)
        return "ok"
    except Exception as e:
        return [type(e).__name__, e.sqlstate]
def handle():
    return {
        "s_ok": attempt("INSERT INTO t (s) VALUES (%s)", (32767,)),
        "s_big": attempt("INSERT INTO t (s) VALUES (%s)", (32768,)),
        "i_big": attempt("INSERT INTO t (i) VALUES (%s)", (2147483648,)),
        "b_ok": attempt("INSERT INTO t (b) VALUES (%s)", (2**63 - 1,)),
        "b_huge": attempt("INSERT INTO t (b) VALUES (%s)", (2**63,)),
        "v_ok": attempt("INSERT INTO t (v) VALUES (%s)", ("abc",)),
        "v_long": attempt("INSERT INTO t (v) VALUES (%s)", ("abcd",)),
        "flag_bad": attempt("INSERT INTO t (flag) VALUES (%s)", (5,)),
        "flag_ok": attempt("INSERT INTO t (flag) VALUES (%s)", (True,)),
        "uuid_bad": attempt("INSERT INTO t (u) VALUES (%s)", ("not-a-uuid",)),
        "json_bad": attempt("INSERT INTO t (j) VALUES (%s)", ("{oops",)),
        "json_ok": attempt("INSERT INTO t (j) VALUES (%s)", ('{"a": 1}',)),
        "text_in_int": attempt("INSERT INTO t (i) VALUES (%s)", ("abc",)),
        "bytes_ok": attempt("INSERT INTO t (raw) VALUES (%s)", (b"\\x00\\x01",)),
    }
`
  const r = await respond(body, [sqlPart('links_db', schema)])
  assert.deepStrictEqual(r, {
    s_ok: 'ok', s_big: ['NumericValueOutOfRange', '22003'], i_big: ['NumericValueOutOfRange', '22003'],
    b_ok: 'ok', b_huge: ['NumericValueOutOfRange', '22003'], v_ok: 'ok', v_long: ['StringDataRightTruncation', '22001'],
    flag_bad: ['DatatypeMismatch', '42804'], flag_ok: 'ok', uuid_bad: ['InvalidTextRepresentation', '22P02'],
    json_bad: ['InvalidTextRepresentation', '22P02'], json_ok: 'ok', text_in_int: ['InvalidTextRepresentation', '22P02'],
    bytes_ok: 'ok',
  })
})

// Why: PostgreSQL never stores NULL in a primary key but SQLite STRICT does not promise it; the translator adds NOT NULL
// so a reader's bug (a missing key) fails here as it would in production.
test('schema: every primary key column is NOT NULL, single and composite', async () => {
  const schema = `CREATE TABLE a (code TEXT PRIMARY KEY, n INTEGER);
    CREATE TABLE b (x TEXT, y TEXT, PRIMARY KEY (x, y));`
  const r = await respond(`
def attempt(q):
    try:
        db.execute(q)
        return "ok"
    except Exception as e:
        return [type(e).__name__, e.sqlstate]
def handle():
    return [attempt("INSERT INTO a (n) VALUES (1)"), attempt("INSERT INTO b (x) VALUES ('p')"),
            attempt("INSERT INTO b (x, y) VALUES ('p', 'q')"), attempt("INSERT INTO b (x, y) VALUES ('p', 'q')")]
`, [sqlPart('links_db', schema)])
  assert.deepStrictEqual(r, [['NotNullViolation', '23502'], ['NotNullViolation', '23502'], 'ok', ['UniqueViolation', '23505']])
})

// Why: SQLite turns a plain INTEGER PRIMARY KEY into the rowid and auto-assigns an omitted or NULL id, while PostgreSQL
// raises NotNullViolation; a reader that forgets the id must fail here, not only at work. SERIAL keeps auto-assigning,
// range checks still apply to the key, and a composite integer key behaves as before.
test('schema: a non-serial integer primary key is never auto-assigned; SERIAL still is; composite is unchanged', async () => {
  const schema = `CREATE TABLE big (id BIGINT PRIMARY KEY, n TEXT);
    CREATE TABLE small (id SMALLINT PRIMARY KEY, n TEXT);
    CREATE TABLE ser (id SERIAL PRIMARY KEY, n TEXT);
    CREATE TABLE pair (a BIGINT, b BIGINT, n TEXT, PRIMARY KEY (a, b));`
  const r = await respond(`
def attempt(q, p=()):
    try:
        db.execute(q, p)
        return "ok"
    except Exception as e:
        return [type(e).__name__, e.sqlstate]
def handle():
    return [attempt("INSERT INTO big (n) VALUES ('x')"),
            attempt("INSERT INTO big (id, n) VALUES (NULL, 'x')"),
            attempt("INSERT INTO big (id, n) VALUES (%s, 'x')", (9000000000,)),
            attempt("INSERT INTO big (id, n) VALUES (%s, 'x')", (9000000000,)),
            attempt("INSERT INTO small (id, n) VALUES (40000, 'x')"),
            attempt("INSERT INTO small (n) VALUES ('x')"),
            db.execute("INSERT INTO ser (n) VALUES ('x') RETURNING id").fetchone()[0],
            attempt("INSERT INTO pair (a, n) VALUES (1, 'x')"),
            attempt("INSERT INTO pair (a, b, n) VALUES (1, 2, 'x')"),
            db.execute("SELECT count(*) FROM big").fetchone()[0]]
`, [sqlPart('links_db', schema)])
  assert.deepStrictEqual(r, [
    ['NotNullViolation', '23502'], ['NotNullViolation', '23502'], 'ok', ['UniqueViolation', '23505'],
    ['NumericValueOutOfRange', '22003'], ['NotNullViolation', '23502'], 1,
    ['NotNullViolation', '23502'], 'ok', 1,
  ])
})

// Why: SERIAL ids must never be reused after a delete (a reader that returns "the last id" would otherwise collide
// with a deleted row), and the translator must accept the spellings real schemas use.
test('schema: SERIAL and IDENTITY become an autoincrementing key whose ids are never reused', async () => {
  const schema = `CREATE TABLE a (id SERIAL PRIMARY KEY, n TEXT);
    CREATE TABLE b (id BIGINT GENERATED ALWAYS AS IDENTITY, n TEXT, PRIMARY KEY (id));`
  const r = await respond(`
def handle():
    first = db.execute("INSERT INTO a (n) VALUES ('x') RETURNING id").fetchone()
    db.execute("DELETE FROM a WHERE id = %s", (first[0],))
    second = db.execute("INSERT INTO a (n) VALUES ('y') RETURNING id").fetchone()
    other = db.execute("INSERT INTO b (n) VALUES ('z') RETURNING id").fetchone()
    return [first, second, other]
`, [sqlPart('links_db', schema)])
  assert.deepStrictEqual(r, [[1], [2], [1]])
})

// Why: foreign keys are off by default in SQLite but always enforced by PostgreSQL; an order booking that references
// a missing event must fail here too.
test('schema: foreign keys are enforced (23503) and REFERENCES with public. and ON DELETE parse', async () => {
  const schema = `CREATE TABLE public.events (id INTEGER PRIMARY KEY);
    CREATE TABLE tickets (id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES public.events (id) ON DELETE CASCADE);`
  const r = await respond(`
def handle():
    try:
        db.execute("INSERT INTO tickets (id, event_id) VALUES (1, 99)")
        bad = "no error"
    except Exception as e:
        bad = [type(e).__name__, e.sqlstate]
    db.execute("INSERT INTO events (id) VALUES (7)")
    db.execute("INSERT INTO tickets (id, event_id) VALUES (1, 7)")
    db.execute("DELETE FROM events WHERE id = 7")
    return [bad, db.execute("SELECT count(*) FROM tickets").fetchone()]
`, [sqlPart('links_db', schema)])
  assert.deepStrictEqual(r, [['ForeignKeyViolation', '23503'], [0]])
})

// Why: reader-visible types are part of the contract (24-FORMATS.md 1.2: "Python sees datetime / True / False"); a
// TEXT timestamp or a 0/1 boolean leaking out would break `row[2].isoformat()` and `if row[3] is True`.
test('schema: results come back as datetime, bool, UUID and parsed json, and datetimes round-trip as parameters', async () => {
  const schema = `CREATE TABLE t (id INTEGER PRIMARY KEY, at TIMESTAMPTZ, d DATE, flag BOOLEAN, u UUID, j JSON, plain TEXT);`
  const r = await respond(`
import datetime, uuid
def handle():
    moment = datetime.datetime(2026, 3, 4, 5, 6, 7, tzinfo=datetime.timezone.utc)
    ident = uuid.UUID("3b28ac94-31f2-4851-900b-c27898d2d686")
    db.execute("INSERT INTO t VALUES (1, %s, %s, %s, %s, %s, %s)", (moment, datetime.date(2026, 3, 4), True, ident, '{"k": [1, 2]}', "hi"))
    row = db.execute("SELECT at, d, flag, u, j, plain FROM t WHERE at = %s", (moment,)).fetchone()
    return {"kinds": [type(x).__name__ for x in row], "at": row[0].isoformat(), "aware": row[0].tzinfo is not None,
            "isinstance": isinstance(row[0], datetime.datetime), "d": row[1].isoformat(), "flag": row[2] is True,
            "u": str(row[3]), "json": row[4]}
`, [sqlPart('links_db', schema)])
  assert.deepStrictEqual(r, {
    kinds: ['datetime', 'date', 'bool', 'UUID', 'dict', 'str'], at: '2026-03-04T05:06:07+00:00', aware: true,
    isinstance: true, d: '2026-03-04', flag: true, u: '3b28ac94-31f2-4851-900b-c27898d2d686', json: { k: [1, 2] },
  })
})

// Why: a column renamed in the select list (`created_at AS made`) must still convert, or the same data would read as a
// datetime in one query and a string in the next.
test('schema: a renamed result column keeps its type (alias and RETURNING)', async () => {
  const r = await respond(`
def handle():
    db.execute("INSERT INTO links (code, url) VALUES ('a', 'u')")
    a = db.execute("SELECT created_at AS made FROM links").fetchone()[0]
    b = db.execute("UPDATE links SET clicks = 1 WHERE code = 'a' RETURNING created_at c").fetchone()[0]
    return [type(a).__name__, type(b).__name__]
`)
  assert.deepStrictEqual(r, ['datetime', 'datetime'])
})

// Why: each of these is outside the subset (24-FORMATS.md 1.2 and decision 3); the reader must be told WHICH feature
// and WHERE (file, line) instead of getting a SQLite message about something they never wrote.
for (const [label, text, line, needle] of [
  ['DECIMAL', 'CREATE TABLE t (price DECIMAL);', 1, /NUMERIC needs a precision and scale here, e\.g\. NUMERIC\(12,2\)/],
  ['ALTER', '-- header\nALTER TABLE t ADD COLUMN x INT;', 2, /ALTER is not allowed in db\.sql: write CREATE TABLE and CREATE INDEX only/],
  ['DROP', 'DROP TABLE t;', 1, /DROP is not allowed/],
  ['INSERT in the schema file', 'INSERT INTO t VALUES (1);', 1, /INSERT is not allowed/],
  ['trigger', 'CREATE TRIGGER x AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();', 1, /CREATE TRIGGER is not allowed in db\.sql \(triggers\)/],
  ['view', 'CREATE VIEW v AS SELECT 1;', 1, /views/],
  ['enum type', "CREATE TYPE mood AS ENUM ('a');", 1, /CREATE TYPE \(enums\)/],
  ['extension', 'CREATE EXTENSION pgcrypto;', 1, /extensions/],
  ['sequence', 'CREATE SEQUENCE s;', 1, /sequences/],
  ['array column', 'CREATE TABLE t (tags TEXT[]);', 1, /arrays are not available/],
  ['inet column', 'CREATE TABLE t (ip INET);', 1, /type INET is not available \(network types\)/],
  ['unknown type', 'CREATE TABLE t (a FOOBAR);', 1, /type FOOBAR is not available/],
  ['another schema', 'CREATE TABLE app.t (a TEXT);', 1, /schema 'app' is not available/],
  ['partitioning', 'CREATE TABLE t (a TEXT) PARTITION BY RANGE (a);', 1, /PARTITION is not available/],
  ['two primary keys', 'CREATE TABLE t (a TEXT PRIMARY KEY, b TEXT, PRIMARY KEY (b));', 1, /more than one PRIMARY KEY/],
  ['unnamed index', 'CREATE TABLE t (a TEXT);\nCREATE INDEX ON t (a);', 2, /name the index/],
  ['gin index', 'CREATE TABLE t (a TEXT);\nCREATE INDEX i ON t USING gin (a);', 2, /index method gin is not available/],
  ['generated column', 'CREATE TABLE t (a INT, b INT GENERATED ALWAYS AS (a + 1) STORED);', 1, /generated columns/],
  ['sqlite-only default', "CREATE TABLE t (a TEXT DEFAULT datetime('now'));", 1, /datetime\(\) is not available: SQLite's date and time functions.*use now\(\)/],
]) {
  test(`schema refusal: ${label} is refused with a message naming it and the line`, async () => {
    const v = await schemaRefusal(text)
    assert.strictEqual(v.file, 'db.sql')
    assert.strictEqual(v.line, line)
    assert.match(v.message, needle)
  })
}

// Why: a schema that is valid PostgreSQL but fails inside SQLite (an index on a missing table) must still be reported
// against the file's line, not crash the world.
test('schema: an index on a table that does not exist is reported with its line', async () => {
  const v = await schemaRefusal('CREATE TABLE t (a TEXT);\nCREATE INDEX i ON nothere (a);')
  assert.strictEqual(v.line, 2)
  assert.match(v.message, /no such table/)
})

// Why: the part kind must exist in the registry; a problem file naming a kind we do not simulate (yet) is a clear error
// listing what exists, not a Python traceback.
test('registry: an unknown part kind is reported with the known kinds', async () => {
  const { result } = await runWorld({ code: 'def handle():\n    return 1\n', parts: [{ name: 'x', kind: 'teleporter' }] })
  assert.strictEqual(result.ok, false)
  // Why a pattern, not the full list: every phase adds kinds; the message must list them sorted, with these among them.
  assert.match(result.violations[0].message, /no simulator for part kind 'teleporter'; known kinds: [a-z-]+(, [a-z-]+)*$/)
  for (const k of ['cache', 'sql-database', 'server', 'load-balancer']) assert.ok(result.violations[0].message.includes(k), k)
})

// ---- the URL shortener's basics ----------------------------------------------------------------------------------

// Why: this is the first thing every URL shortener solution does; if create-with-alias, the duplicate alias error and
// the lookup do not behave like psycopg, no later test on this judge can be trusted.
test('url shortener: create with alias, duplicate alias is UniqueViolation 23505 and an IntegrityError', async () => {
  const r = await respond(`
from katta import UniqueViolation, IntegrityError, DatabaseError, Error
def create(alias, url):
    try:
        db.execute("INSERT INTO links (code, url) VALUES (%s, %s)", (alias, url))
        return "created"
    except IntegrityError as e:
        return [type(e).__name__, e.sqlstate, isinstance(e, UniqueViolation), isinstance(e, DatabaseError), isinstance(e, Error)]
def handle():
    return [create("spring", "https://a.example"), create("spring", "https://b.example"),
            db.execute("SELECT url FROM links WHERE code = %s", ("spring",)).fetchone()]
`)
  assert.deepStrictEqual(r, ['created', ['UniqueViolation', '23505', true, true, true], ['https://a.example']])
})

// Why: the atomic claim is the pattern the whole judge is built to test (24-FORMATS.md 1.2): exactly one of two
// claims gets a row back, the other sees zero rows. If this were not atomic per statement the race tests could not exist.
test('url shortener: atomic claim UPDATE ... RETURNING gives the row once and nothing the second time', async () => {
  const schema = "CREATE TABLE seats (id INTEGER PRIMARY KEY, status TEXT NOT NULL DEFAULT 'free', owner TEXT);"
  const r = await respond(`
def claim(who):
    cur = db.execute("UPDATE seats SET status = 'held', owner = %s WHERE id = %s AND status = 'free' RETURNING id", (who, 1))
    return [cur.fetchall(), cur.rowcount]
def handle():
    db.execute("INSERT INTO seats (id) VALUES (1)")
    return [claim("ana"), claim("bo"), db.execute("SELECT owner FROM seats").fetchone()]
`, [sqlPart('links_db', schema)])
  assert.deepStrictEqual(r, [[[[1]], 1], [[], 0], ['ana']])
})

// Why: the rowcount rules are written down (24-FORMATS.md 1.3): DO NOTHING on a conflict is 0, DO UPDATE counts the
// row, and an upsert must not raise; a solution that relies on them breaks if we count differently.
test('INSERT ... ON CONFLICT: DO NOTHING gives rowcount 0, DO UPDATE changes the row, RETURNING follows', async () => {
  const r = await respond(`
def handle():
    a = db.execute("INSERT INTO links (code, url) VALUES ('k', 'one') ON CONFLICT (code) DO NOTHING").rowcount
    b = db.execute("INSERT INTO links (code, url) VALUES ('k', 'two') ON CONFLICT (code) DO NOTHING").rowcount
    c = db.execute("INSERT INTO links (code, url) VALUES ('k', 'three') ON CONFLICT (code) DO UPDATE SET url = EXCLUDED.url RETURNING url").fetchone()
    d = db.execute("INSERT INTO links (code, url) VALUES ('k', 'four') ON CONFLICT (code) DO NOTHING RETURNING code").fetchall()
    return [a, b, c, d, db.execute("SELECT url FROM links").fetchone()]
`)
  assert.deepStrictEqual(r, [1, 0, ['three'], [], ['three']])
})

// Why: the cursor API of 24-FORMATS.md 1.3 is what readers type from memory of psycopg: fetchone is None at the end,
// fetchall is [] when empty, rowcount/description/iteration work, and a statement without results refuses fetch.
test('cursor: fetchone, fetchall, fetchmany, rowcount, description, iteration and no-result errors', async () => {
  const r = await respond(`
from katta import ProgrammingError
def handle():
    db.execute("INSERT INTO links (code, url) VALUES ('a', 'u1'), ('b', 'u2'), ('c', 'u3')")
    cur = db.execute("SELECT code, url FROM links ORDER BY code")
    first = cur.fetchone()
    some = cur.fetchmany(1)
    rest = cur.fetchall()
    end = cur.fetchone()
    empty = db.execute("SELECT code FROM links WHERE code = %s", ("zz",))
    ins = db.execute("INSERT INTO links (code, url) VALUES ('d', 'u4')")
    try:
        ins.fetchone()
        no_result = "no error"
    except ProgrammingError as e:
        no_result = str(e)
    return {"first": first, "some": some, "rest": rest, "end": end, "rowcount": cur.rowcount,
            "names": [c.name for c in cur.description], "first_col": cur.description[0][0],
            "empty": [empty.fetchone(), empty.fetchall(), empty.rowcount], "ins_rowcount": ins.rowcount,
            "ins_description": ins.description, "no_result": no_result,
            "iterated": [row for row in db.execute("SELECT code FROM links ORDER BY code")]}
`)
  assert.deepStrictEqual(r, {
    first: ['a', 'u1'], some: [['b', 'u2']], rest: [['c', 'u3']], end: null, rowcount: 3, names: ['code', 'url'],
    first_col: 'code', empty: [null, [], 0], ins_rowcount: 1, ins_description: null,
    no_result: "the last operation didn't produce a result", iterated: [['a'], ['b'], ['c'], ['d']],
  })
})

// Why: `row_factory="dict"` is the documented way to get named columns (24-FORMATS.md 1.3), and it must apply to
// fetchone, fetchall and iteration alike.
test('row_factory="dict" returns dicts keyed by column name', async () => {
  const r = await respond(`
def handle():
    d = sql("links_db", row_factory="dict")
    d.execute("INSERT INTO links (code, url) VALUES ('a', 'u')")
    return [d.execute("SELECT code, url FROM links").fetchone(), d.execute("SELECT code AS c FROM links").fetchall(),
            [row["url"] for row in d.execute("SELECT url FROM links")]]
`)
  assert.deepStrictEqual(r, [{ code: 'a', url: 'u' }, [{ c: 'a' }], ['u']])
})

// Why: now() and gen_random_uuid() are the two ways the database itself reads the clock and chance; both must come
// from the simulated clock and the seed (the whole point of the judge), and move when the test advances time.
test('now() follows the simulated clock and gen_random_uuid() follows the seed', async () => {
  const schema = 'CREATE TABLE t (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), at TIMESTAMPTZ NOT NULL DEFAULT now(), n INTEGER);'
  const body = `
import time
def handle():
    db.execute("INSERT INTO t (n) VALUES (1)")
    time.sleep(45)
    db.execute("INSERT INTO t (n) VALUES (2)")
    return [[str(r[0]), r[1].isoformat()] for r in db.execute("SELECT id, at FROM t ORDER BY n")]
`
  const a = await respond(body, [sqlPart('links_db', schema)], { seed: 5 })
  const b = await respond(body, [sqlPart('links_db', schema)], { seed: 5 })
  const c = await respond(body, [sqlPart('links_db', schema)], { seed: 6 })
  assert.deepStrictEqual(a, b)
  assert.notDeepStrictEqual(a.map((x) => x[0]), c.map((x) => x[0]))
  assert.notStrictEqual(a[0][0], a[1][0])
  // the first insert happens at simulated 00:00:00, the second 45 s plus one write (3 ms) later
  assert.strictEqual(a[0][1], '2026-01-01T00:00:00+00:00')
  assert.strictEqual(a[1][1], '2026-01-01T00:00:45.003000+00:00')
})

// Why: SQLite's own random() and CURRENT_TIMESTAMP read the machine; if they leaked through, two runs of one seed
// would differ. They are replaced by the simulator's functions and the SQLite-only ones are refused.
test('random() and CURRENT_TIMESTAMP come from the world, not the machine', async () => {
  const body = `
def handle():
    r1 = db.execute("SELECT random()").fetchone()[0]
    ts = db.execute("SELECT CURRENT_TIMESTAMP").fetchone()[0]
    return [isinstance(r1, float), 0 <= r1 < 1, ts.isoformat()]
`
  const a = await respond(body)
  assert.deepStrictEqual(a.slice(0, 2), [true, true])
  assert.match(a[2], /^2026-01-01T00:00:00/)
})

// ---- placeholders -------------------------------------------------------------------------------------------------

// Why: psycopg's three placeholder forms and the %% escape are what readers write; a mistake in any would silently
// bind the wrong value.
test('placeholders: %s with tuple and list, %(name)s with a dict (a name used twice), %% for a literal percent', async () => {
  const r = await respond(`
def handle():
    db.execute("INSERT INTO links (code, url) VALUES (%s, %s)", ["a", "x"])
    db.execute("INSERT INTO links (code, url, clicks) VALUES (%(code)s, %(url)s, %(n)s)", {"code": "b", "url": "y", "n": 5})
    twice = db.execute("SELECT code FROM links WHERE code = %(c)s OR url = %(c)s ORDER BY code", {"c": "a"}).fetchall()
    pct = db.execute("SELECT code FROM links WHERE url LIKE %s", ("%",)).fetchall()
    mod = db.execute("SELECT clicks %% 3 FROM links WHERE code = %s", ("b",)).fetchone()
    literal = db.execute("SELECT code FROM links WHERE url LIKE 'x%'").fetchall()
    return [twice, pct, mod, literal]
`)
  assert.deepStrictEqual(r, [[['a']], [['a'], ['b']], [2], [['a']]])
})

// Why: 24-FORMATS.md 1.2 names the one-element-tuple trap; the reader's `("x")` is a str and must fail with a message
// that shows the fix, not bind the characters one by one.
test('placeholders: a bare string as parameters is refused with the one-element tuple hint', async () => {
  const r = await respond(`
from katta import ProgrammingError
def handle():
    try:
        db.execute("SELECT url FROM links WHERE code = %s", ("x"))
    except ProgrammingError as e:
        return str(e)
`)
  assert.match(r, /a single parameter is written \("x",\) with the comma/)
})

// Why: wrong counts and styles are real psycopg errors (ProgrammingError) and the most common typo in a handler.
test('placeholders: wrong count, missing name, mixed styles, $1 and ? are refused', async () => {
  const r = await respond(`
def attempt(q, p=None):
    try:
        db.execute(q, p) if p is not None else db.execute(q)
        return "ok"
    except Exception as e:
        return [type(e).__name__, e.sqlstate, str(e)]
def handle():
    return [attempt("SELECT 1 WHERE %s = %s", ("a",)), attempt("SELECT 1", ("a",)),
            attempt("SELECT %(x)s", {"y": 1}), attempt("SELECT %s, %(x)s", (1,)), attempt("SELECT $1", (1,)),
            attempt("SELECT ?", (1,)), attempt("SELECT %d", (1,)), attempt("SELECT 1 WHERE 'a' = '%s'", (1,))]
`)
  assert.deepStrictEqual(r.map((x) => x.slice(0, 2)), [
    ['ProgrammingError', null], ['ProgrammingError', null], ['ProgrammingError', null], ['ProgrammingError', null],
    ['SyntaxError', '42601'], ['SyntaxError', '42601'], ['ProgrammingError', null], ['ProgrammingError', null]])
  assert.match(r[0][2], /the query has 2 placeholders but 1 parameters were passed/)
  assert.match(r[1][2], /the query has 0 placeholders but 1 parameters were passed/)
  assert.match(r[2][2], /query parameter missing: x/)
  assert.match(r[3][2], /cannot be mixed/)
  assert.match(r[4][2], /\$1 placeholders are not available; use %s/)
  assert.match(r[5][2], /`\?` placeholders are not available/)
})

// Why: values psycopg cannot send must fail the same way; Decimal and None and float are sent.
test('parameters: unsupported Python types are refused like psycopg (dict, list, Decimal)', async () => {
  const r = await respond(`
from decimal import Decimal
def attempt(v):
    try:
        db.execute("SELECT %s", (v,))
        return "ok"
    except Exception as e:
        return [type(e).__name__, str(e)]
def handle():
    return [attempt({"a": 1}), attempt([1]), attempt(Decimal("1.5")), attempt(None), attempt(3.5)]
`)
  assert.strictEqual(r[0][0], 'ProgrammingError')
  assert.match(r[0][1], /cannot adapt type 'dict' using placeholder '%s'; pass json\.dumps\(value\)/)
  assert.deepStrictEqual([r[2], r[3], r[4]], ['ok', 'ok', 'ok'])
})

// ---- refused statements --------------------------------------------------------------------------------------------

// Why: each refusal of 24-FORMATS.md 1.2 and decision 7 must name the feature (so the reader knows what to change) and
// carry psycopg's SyntaxError class and SQLSTATE 42601 (24-FORMATS.md 1.4 table, "refused statement").
for (const [label, query, needle] of [
  // the transaction statements and locks that stay refused are in judge2-lld-sql-transactions.test.js
  ['several statements', 'SELECT 1; SELECT 2', /several statements in one string are not available/],
  ['CREATE from code', 'CREATE TABLE t (a INT)', /CREATE is not available from code: the schema lives in links_db\.sql/],
  ['ALTER from code', 'ALTER TABLE links ADD COLUMN x INT', /ALTER is not available from code/],
  ['DROP from code', 'DROP TABLE links', /DROP is not available from code/],
  ['TRUNCATE', 'TRUNCATE links', /TRUNCATE is not available; use DELETE FROM table/],
  ['COPY', 'COPY links FROM STDIN', /COPY is not available/],
  ['PRAGMA', 'PRAGMA table_info(links)', /PRAGMA is not in the SQL subset/],
  ['DELETE USING', 'DELETE FROM links USING links o WHERE o.code = links.code', /DELETE \.\.\. USING is not available/],
  ['ON CONFLICT ON CONSTRAINT', "INSERT INTO links (code, url) VALUES ('a','b') ON CONFLICT ON CONSTRAINT links_pkey DO NOTHING", /ON CONFLICT ON CONSTRAINT is not available/],
  ['LATERAL', 'SELECT 1 FROM links, LATERAL (SELECT 1) x', /LATERAL is not available/],
  ['recursive CTE', 'WITH RECURSIVE r AS (SELECT 1) SELECT * FROM r', /recursive queries are not available/],
  ['ANY array', 'SELECT 1 WHERE 1 = ANY (ARRAY[1])', /arrays are not available/],
  ['SQLite datetime()', "SELECT datetime('now')", /datetime\(\) is not available: SQLite's date and time functions.*use now\(\)/],
  ["'now' argument", "SELECT date('now')", /date\(\) is not available: SQLite's date and time functions.*CURRENT_DATE/],
  ['empty', '   -- nothing', /the query is empty/],
]) {
  test(`statement refusal: ${label} raises a clear error`, async () => {
    const r = await respond(`
def handle():
    try:
        db.execute(${JSON.stringify(query)})
        return ["no error"]
    except Exception as e:
        return [type(e).__name__, e.sqlstate, str(e)]
`)
    assert.ok(r[0] === 'SyntaxError' || r[0] === 'ProgrammingError', `class ${r[0]} for ${query}`)
    if (r[0] === 'SyntaxError') assert.strictEqual(r[1], '42601')
    assert.match(r[2], needle)
  })
}

// Why: errors from the database itself (a missing table, a typo) map to psycopg's classes; a reader catching
// UndefinedTable (for migrations) or ProgrammingError must see them.
test('errors: undefined table and column, ambiguous column and garbage SQL map to psycopg classes', async () => {
  const r = await respond(`
from katta import ProgrammingError
def attempt(q):
    try:
        db.execute(q)
        return "ok"
    except ProgrammingError as e:
        return [type(e).__name__, e.sqlstate]
def handle():
    return [attempt("SELECT * FROM nothere"), attempt("SELECT nope FROM links"), attempt("SELEC 1"),
            attempt("SELECT code FROM links a, links b"), attempt("SELECT nosuchfn(1)")]
`)
  assert.deepStrictEqual(r, [['UndefinedTable', '42P01'], ['UndefinedColumn', '42703'], ['SyntaxError', '42601'],
    ['AmbiguousColumn', '42702'], ['UndefinedFunction', '42883']])
})

// Why: an unknown database name must fail where psycopg.connect would, at creation, with the OperationalError class.
test('sql("nothere") raises OperationalError at connect time, and a closed connection raises too', async () => {
  const r = await respond(`
from katta import OperationalError
def handle():
    out = []
    try:
        sql("nothere")
    except OperationalError as e:
        out.append(str(e))
    c = sql("links_db")
    c.close()
    try:
        c.execute("SELECT 1")
    except OperationalError as e:
        out.append(str(e))
    with sql("links_db") as c2:
        out.append(c2.execute("SELECT 1").fetchone())
    return out
`)
  assert.match(r[0], /there is no SQL database called 'nothere'/)
  assert.strictEqual(r[1], 'the connection is closed')
  assert.deepStrictEqual(r[2], [1])
})

// ---- query plans (the meter reads them, plan section 6) -------------------------------------------------------------

// Why: the meter must see a full scan (a "SCAN" plan) as different from an index lookup; if the plan did not reach the
// trace the "reads the whole table" finding could not be made.
test('plans: an indexed lookup shows SEARCH ... USING INDEX, an unindexed filter shows SCAN', async () => {
  const { trace } = await runWorld({
    code: `from katta import sql
db = sql("links_db")
def handle():
    db.execute("SELECT url FROM links WHERE code = %s", ("a",))
    db.execute("SELECT code FROM links WHERE created_at > %s", ("2020-01-01",))
    db.execute("SELECT code FROM links WHERE url = %s", ("x",))
    db.execute("SELECT code FROM links ORDER BY clicks")
`, parts: [links()],
  })
  const plans = trace.hops.filter((h) => h.part === 'links_db').map((h) => h.detail.plan.map((p) => p.detail))
  assert.match(plans[0][0], /^SEARCH links USING INDEX sqlite_autoindex_links_1 \(code=\?\)$/)
  assert.match(plans[1][0], /^SEARCH links USING INDEX links_created_at_idx \(created_at>\?\)$/)
  assert.match(plans[2][0], /^SCAN links$/)
  assert.match(plans[3].join('|'), /SCAN links/)
})

// Why: "no repeated work per request": a statement run a thousand times is translated and explained once; the trace
// still carries its plan on every hop so the meter never has to look anything up.
test('plans: captured once per distinct statement, present on every hop, and the cache is bounded', async () => {
  const { trace, result } = await runWorld({
    code: `from katta import sql
db = sql("links_db")
def handle():
    for i in range(50):
        db.execute("SELECT url FROM links WHERE code = %s", (str(i),))
    for i in range(600):
        db.execute("SELECT url FROM links WHERE code = '" + str(i) + "'")
`, parts: [links()],
  })
  const hops = trace.hops.filter((h) => h.part === 'links_db')
  assert.strictEqual(hops.length, 650)
  assert.ok(hops.every((h) => h.detail.plan.length === 1))
  assert.strictEqual(hops[0].detail.plan, hops[0].detail.plan) // same facts for the same text
  assert.deepStrictEqual(hops[0].detail.plan, hops[49].detail.plan)
  // 600 formatted texts exceed the cache cap of 512, so the part keeps at most that many (the loop is itself a finding)
  assert.ok(result.part_stats.links_db.distinct_statements <= 512)
})

// Why: a hop's detail names the statement and the operation, so the result screen can say "line 14 ran this SELECT".
test('hops: operation is the SQL verb, detail has the statement text, kind and row count', async () => {
  const { trace } = await runWorld({
    code: `from katta import sql
db = sql("links_db")
def handle():
    db.execute("INSERT INTO links (code, url) VALUES (%s, %s)", ("a", "u"))
    db.execute("SELECT code FROM links")
    db.execute("DELETE FROM links WHERE code = %s", ("a",))
`, parts: [links()],
  })
  const hops = trace.hops.filter((h) => h.part === 'links_db')
  assert.deepStrictEqual(hops.map((h) => [h.operation, h.detail.kind, h.detail.rows, h.outcome]),
    [['INSERT', 'insert', 1, 'ok'], ['SELECT', 'select', 1, 'ok'], ['DELETE', 'delete', 1, 'ok']])
  assert.strictEqual(hops[1].detail.sql, 'SELECT code FROM links')
})

// ---- latency from capacity.yaml -------------------------------------------------------------------------------------

// Why: the numbers must come from the table passed in (loaded from capacity.yaml), not from constants in Python; a read
// takes sql-database point_read_typical_ms and a write write_commit_typical_ms of simulated time.
test('latency: reads and writes advance the simulated clock by the capacity.yaml numbers passed in', async () => {
  const table = loadLatencyTable()
  assert.strictEqual(table['sql-database'].read_ms, 1)
  assert.strictEqual(table['sql-database'].write_ms, 3)
  const { trace } = await runWorld({
    code: `from katta import sql
db = sql("links_db")
def handle():
    db.execute("INSERT INTO links (code, url) VALUES ('a', 'u')")
    db.execute("SELECT code FROM links")
`, parts: [links()],
  })
  const hops = trace.hops.filter((h) => h.part === 'links_db')
  assert.deepStrictEqual(hops.map((h) => [h.start_ms, h.end_ms]), [[0, 3], [3, 4]])
  assert.strictEqual(trace.end_ms, 4)
  const custom = await runWorld({
    code: `from katta import sql
db = sql("links_db")
def handle():
    db.execute("SELECT 1")
`, parts: [links()], latency: { ...table, 'sql-database': { ...table['sql-database'], read_ms: 40 } },
  })
  assert.strictEqual(custom.trace.end_ms, 40)
})

// Why: a part kind with no latency numbers must be reported, not silently given zero (which would hide every slow path).
test('latency: a world built without the table for a kind reports it', async () => {
  const { result } = await runWorld({ code: 'def handle():\n    return 1\n', parts: [links()], latency: {} })
  assert.strictEqual(result.ok, false)
  assert.match(result.violations[0].message, /no latency numbers for part kind 'sql-database'/)
})

// ---- faults and Stateful --------------------------------------------------------------------------------------------

// Why: a database that is down must raise psycopg's OperationalError (the class a reader's retry or 503 path catches),
// keep its data across a restart (a process restart is not a wipe) and record the failure in the trace.
test('faults: kill raises OperationalError, restart brings the same data back, the hop outcome says OperationalError', async () => {
  const code = `from katta import sql, OperationalError
db = sql("links_db")
def put():
    db.execute("INSERT INTO links (code, url) VALUES ('a', 'u')")
def read():
    try:
        return db.execute("SELECT url FROM links").fetchall()
    except OperationalError as e:
        return ["down", str(e)]
`
  const { traces } = await runWorld({
    code, parts: [links()],
    calls: [{ module: 'app', function: 'put' },
      { module: 'app', function: 'read', actions: [{ part: 'links_db', action: 'kill' }] },
      { module: 'app', function: 'read', actions: [{ part: 'links_db', action: 'restart' }] }],
  })
  assert.deepStrictEqual(traces[2].response, [['u']])
  assert.strictEqual(traces[1].response[0], 'down')
  assert.match(traces[1].response[1], /connection failed/)
  assert.strictEqual(traces[1].hops[1].outcome, 'OperationalError')
  assert.strictEqual(traces[1].hops[1].end_ms - traces[1].hops[1].start_ms, 1) // a refused connection answers at once (1 ms)
})

// Why: a slow database must end in psycopg's QueryCanceled (57014) after the statement timeout and must NOT apply the
// write (the server cancels and rolls back); without it "the database is slow" tests could not exist.
test('faults: slow beyond the statement timeout raises QueryCanceled 57014 after the timeout and does not apply the write', async () => {
  const code = `from katta import sql, QueryCanceled
db = sql("links_db")
def put():
    try:
        db.execute("INSERT INTO links (code, url) VALUES ('a', 'u')")
        return "ok"
    except QueryCanceled as e:
        return [type(e).__name__, e.sqlstate, str(e)]
def count():
    return db.execute("SELECT count(*) FROM links").fetchone()
`
  const { traces } = await runWorld({
    code, parts: [links()],
    calls: [{ module: 'app', function: 'put', actions: [{ part: 'links_db', action: 'slow', args: { extra_ms: 10000 } }] },
      { module: 'app', function: 'count', actions: [{ part: 'links_db', action: 'slow', args: { extra_ms: 0 } }] }],
  })
  assert.deepStrictEqual(traces[0].response, ['QueryCanceled', '57014', 'canceling statement due to statement timeout'])
  assert.strictEqual(traces[0].hops[1].end_ms - traces[0].hops[1].start_ms, 5000)
  assert.deepStrictEqual(traces[1].response, [0])
})

// Why: a slow-but-under-timeout database must just cost more simulated time (the latency tests on the engine side
// rely on traces showing the extra time).
test('faults: slow under the timeout adds its milliseconds to every statement', async () => {
  const { trace } = await runWorld({
    code: `from katta import sql
db = sql("links_db")
def handle():
    db.execute("SELECT 1")
`, parts: [links()],
    calls: [{ module: 'app', function: 'handle', actions: [{ part: 'links_db', action: 'slow', args: { extra_ms: 200 } }] }],
  })
  assert.strictEqual(trace.end_ms, 201)
})

// Why: flush (the "cache/database emptied" fault and test setup) empties tables but keeps the schema, and restarts the
// id counters; snapshot lets a test assert on stored rows without a reader query.
test('Stateful: flush empties every table and resets ids; snapshot lists stored rows', async () => {
  const schema = 'CREATE TABLE a (id SERIAL PRIMARY KEY, n TEXT);'
  const code = `from katta import sql
db = sql("links_db")
def put():
    return db.execute("INSERT INTO a (n) VALUES ('x') RETURNING id").fetchone()
`
  const { traces, result } = await runWorld({
    code, parts: [sqlPart('links_db', schema)],
    calls: [{ module: 'app', function: 'put' }, { module: 'app', function: 'put', actions: [{ part: 'links_db', action: 'snapshot' }] },
      { module: 'app', function: 'put', actions: [{ part: 'links_db', action: 'flush' }, { part: 'links_db', action: 'snapshot' }] }],
  })
  assert.deepStrictEqual(traces.map((t) => t.response), [[1], [2], [1]])
  assert.deepStrictEqual(result.action_results[0].result, { tables: { a: { columns: ['id', 'n'], rows: [[1, 'x']] } } })
  assert.deepStrictEqual(result.action_results[2].result, { tables: { a: { columns: ['id', 'n'], rows: [] } } })
})

// Why: Failable and Stateful are optional abilities; the world must refuse an action a part cannot do with a clear
// message instead of failing somewhere inside the part (a load balancer cannot be flushed, an unknown action is a typo).
test('actions: an unknown part or action is reported, not raised', async () => {
  const { result } = await runWorld({
    code: 'def handle():\n    return 1\n', parts: [links()],
    calls: [{ module: 'app', function: 'handle', actions: [{ part: 'nothere', action: 'kill' }, { part: 'links_db', action: 'explode' }] }],
  })
  assert.match(result.action_results[0].error, /no part called 'nothere'/)
  assert.match(result.action_results[1].error, /unknown action 'explode'/)
})

// ---- determinism and isolation ---------------------------------------------------------------------------------------

// Why: the judge's promise is "same seed, same trace" in the browser and on the server; any wall-clock or machine
// randomness in the SQL simulator would show as a difference here (statements, plans, times, uuids, row order).
test('determinism: the same seed gives identical traces, a different seed changes only the seeded values', async () => {
  const schema = 'CREATE TABLE t (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), at TIMESTAMPTZ DEFAULT now(), n INTEGER);'
  const code = `from katta import sql
db = sql("links_db")
def handle():
    for i in range(5):
        db.execute("INSERT INTO t (n) VALUES (%s)", (i,))
    return [str(r[0]) for r in db.execute("SELECT id FROM t ORDER BY n")]
`
  const run = (seed) => runWorld({ code, parts: [sqlPart('links_db', schema)], seed })
  const [a, b, c] = [await run(11), await run(11), await run(12)]
  assert.strictEqual(JSON.stringify(a.result), JSON.stringify(b.result))
  assert.notDeepStrictEqual(a.trace.response, c.trace.response)
  assert.strictEqual(JSON.stringify(a.trace.hops), JSON.stringify(c.trace.hops)) // same statements, plans and times
})

// Why: each part has its own database; two SQL parts must not see each other's tables (a reader that "uses the wrong
// database" has to fail, which the wiring tests of later phases depend on).
test('isolation: two SQL parts are two databases', async () => {
  const r = await respond(`
from katta import UndefinedTable
def handle():
    other = sql("other_db")
    db.execute("INSERT INTO links (code, url) VALUES ('a', 'u')")
    try:
        other.execute("SELECT * FROM links")
        return "shared"
    except UndefinedTable:
        return other.execute("SELECT count(*) FROM notes").fetchone()
`, [links(), sqlPart('other_db', 'CREATE TABLE notes (id INTEGER PRIMARY KEY);')])
  assert.deepStrictEqual(r, [0])
})

// Why: the reader holds a connection object; it must not be able to climb from it to the part or the world (the
// sandbox refuses the attributes that would lead there).
test('sandbox: the connection offers no path to the part, the world or sqlite', async () => {
  const { result } = await runWorld({
    code: `from katta import sql
db = sql("links_db")
def handle():
    return db._send.__closure__
`, parts: [links()],
  })
  assert.strictEqual(result.ok, false)
  assert.ok(result.violations.some((v) => v.rule === 'attribute' && /__closure__/.test(v.message)))
  const imp = await runWorld({ code: 'import sqlite3\ndef handle():\n    return 1\n', parts: [links()] })
  assert.strictEqual(imp.result.ok, false)
  assert.ok(imp.result.violations.some((v) => v.rule === 'import'))
})

// Why: the stats are what the meter reads for read/write mix and distinct statements; a wrong count would skew costs.
test('stats: statements, reads, writes, rows and errors are counted', async () => {
  const { result } = await runWorld({
    code: `from katta import sql, IntegrityError
db = sql("links_db")
def handle():
    db.execute("INSERT INTO links (code, url) VALUES ('a', 'u')")
    try:
        db.execute("INSERT INTO links (code, url) VALUES ('a', 'u')")
    except IntegrityError:
        pass
    db.execute("SELECT code FROM links")
    db.execute("SELECT code FROM links")
`, parts: [links()],
  })
  assert.deepStrictEqual(result.part_stats.links_db, {
    statements: 3, reads: 2, writes: 1, rows_returned: 2, rows_changed: 1, errors: 1, distinct_statements: 2,
  })
})

// ---- review fixes: determinism, types, NULL order, rowcount, division by zero -------------------------------------

// Why: `SELECT date()` / `time()` read the machine's clock in SQLite, so two runs of one seed would differ. Every
// SQLite date and time function is refused whatever its arguments, in every spelling SQLite reads (quoted, backtick,
// brackets), and the message names the replacements. A column called date or time is a plain name and still works.
test('determinism: every SQLite date/time function is refused, with or without arguments and however it is spelled', async () => {
  for (const sql of [
    'SELECT date()', 'SELECT time()', 'SELECT datetime()', "SELECT date('now')", "SELECT datetime('now', 'localtime')",
    "SELECT strftime('%s', 'now')", 'SELECT julianday()', 'SELECT unixepoch()', "SELECT timediff('now', 'now')",
    'SELECT "date"()', "SELECT DATE ('2020-01-01')",
    "SELECT code FROM links WHERE created_at > date('now')",
  ]) {
    const r = await respond(`
def handle():
    try:
        db.execute(${JSON.stringify(sql)})
        return "ran"
    except Exception as e:
        return [type(e).__name__, str(e)]
`)
    assert.strictEqual(r[0], 'SyntaxError', sql)
    assert.match(r[1], /not available/, sql)
    assert.match(r[1], /now\(\)/, sql)
  }
  // the backtick and bracket spellings are refused as such (PostgreSQL has neither)
  for (const sql of ['SELECT `time`()', 'SELECT [datetime]()']) {
    const r = await respond(`
def handle():
    try:
        db.execute(${JSON.stringify(sql)})
        return "ran"
    except Exception as e:
        return [type(e).__name__, str(e)]
`)
    assert.strictEqual(r[0], 'SyntaxError', sql)
    assert.match(r[1], /not PostgreSQL/, sql)
  }
  const ok = await respond(`
def handle():
    db.execute("INSERT INTO ev (date, time) VALUES ('d', 't')")
    return db.execute("SELECT date, time FROM ev").fetchall()
`, [sqlPart('links_db', 'CREATE TABLE ev (date TEXT, time TEXT);')])
  assert.deepStrictEqual(ok, [['d', 't']])
})

// Why: psycopg returns datetime for any timestamptz output, not only for plain columns; max(created_at), now() and
// coalesce(created_at, now()) came back as str, so `.isoformat()` worked at work and failed here (or the reverse).
// A plain TEXT column that holds timestamp-shaped text must stay a str (its declared type decides).
test('types: timestamp expressions come back as datetime, plain TEXT stays text, expression columns are named like PostgreSQL', async () => {
  const schema = `${LINKS_SQL}\nCREATE TABLE notes (id SERIAL PRIMARY KEY, body TEXT NOT NULL, born DATE);`
  const r = await respond(`
def kinds(q):
    cur = db.execute(q)
    row = cur.fetchone()
    return [[type(v).__name__, d.name] for v, d in zip(row, cur.description)]
def handle():
    db.execute("INSERT INTO links (code, url) VALUES ('a', 'u')")
    db.execute("INSERT INTO notes (body, born) VALUES ('2026-01-01T00:00:00.000000+00:00', '2020-02-03')")
    return {
        "max": kinds("SELECT max(created_at) FROM links"),
        "min_alias": kinds("SELECT min(created_at) AS first FROM links"),
        "now": kinds("SELECT now()"),
        "coalesce": kinds("SELECT coalesce(created_at, now()) FROM links"),
        "alias": kinds("SELECT created_at AS made FROM links"),
        "date": kinds("SELECT current_date"),
        "max_date": kinds("SELECT max(born) FROM notes"),
        "plain_text": kinds("SELECT body FROM notes"),
        "max_text": kinds("SELECT max(body) FROM notes"),
        "count": kinds("SELECT count(*) FROM links"),
    }
`, [sqlPart('links_db', schema)])
  assert.deepStrictEqual(r.max, [['datetime', 'max']])
  assert.deepStrictEqual(r.min_alias, [['datetime', 'first']])
  assert.deepStrictEqual(r.now, [['datetime', 'now']])
  assert.deepStrictEqual(r.coalesce[0][0], 'datetime')
  assert.deepStrictEqual(r.alias, [['datetime', 'made']])
  assert.deepStrictEqual(r.date, [['date', 'current_date']])
  assert.deepStrictEqual(r.max_date[0][0], 'date')
  assert.deepStrictEqual(r.plain_text[0][0], 'str')
  assert.deepStrictEqual(r.max_text[0][0], 'str')
  assert.deepStrictEqual(r.count[0][0], 'int')
})

// Why: PostgreSQL sorts NULLs last on ASC and first on DESC, SQLite the other way round; a leaderboard that lists
// "unranked" players first would look right here and wrong at work. An explicit NULLS clause is the reader's choice.
test('order by: NULLs sort as PostgreSQL does (last on ASC, first on DESC) and an explicit NULLS clause is kept', async () => {
  const r = await respond(`
def col(q):
    return [row[0] for row in db.execute(q).fetchall()]
def handle():
    for code, rank in (("n", None), ("a", 2), ("b", 1), ("m", None)):
        db.execute("INSERT INTO t (code, rank) VALUES (%s, %s)", (code, rank))
    return {
        "asc": col("SELECT rank FROM t ORDER BY rank"),
        "explicit_asc": col("SELECT rank FROM t ORDER BY rank ASC"),
        "desc": col("SELECT rank FROM t ORDER BY rank DESC"),
        "asc_first": col("SELECT rank FROM t ORDER BY rank NULLS FIRST"),
        "desc_last": col("SELECT rank FROM t ORDER BY rank DESC NULLS LAST"),
        "two_terms": col("SELECT code FROM t ORDER BY rank DESC, code"),
        "limit": col("SELECT rank FROM t ORDER BY rank LIMIT 2 OFFSET 1"),
        "subquery": col("SELECT rank FROM (SELECT rank FROM t ORDER BY rank DESC LIMIT 3) ORDER BY rank"),
        "expr": col("SELECT code FROM t ORDER BY coalesce(rank, 0) + 1 DESC, code"),
        "window": col("SELECT row_number() OVER (ORDER BY rank) FROM t ORDER BY 1"),
    }
`, [sqlPart('links_db', 'CREATE TABLE t (code TEXT PRIMARY KEY, rank BIGINT); CREATE INDEX t_rank ON t (rank);')])
  assert.deepStrictEqual(r.asc, [1, 2, null, null])
  assert.deepStrictEqual(r.explicit_asc, [1, 2, null, null])
  assert.deepStrictEqual(r.desc, [null, null, 2, 1])
  assert.deepStrictEqual(r.asc_first, [null, null, 1, 2])
  assert.deepStrictEqual(r.desc_last, [2, 1, null, null])
  assert.deepStrictEqual(r.two_terms, ['m', 'n', 'a', 'b'])
  assert.deepStrictEqual(r.limit, [2, null])
  assert.deepStrictEqual(r.subquery, [2, null, null])
  assert.deepStrictEqual(r.expr, ['a', 'b', 'm', 'n'])
  assert.deepStrictEqual(r.window, [1, 2, 3, 4])
})

// Why: the NULLS rewrite must not cost the index. An ORDER BY on an indexed column still reads the index in order
// (no temp b-tree), or the plan-reading meter would flag a sort that PostgreSQL does not do.
test('order by: the NULLS rewrite keeps an indexed ORDER BY free of a sort step', async () => {
  const { trace, result } = await runWorld({
    code: `from katta import sql
db = sql("links_db")
def handle():
    db.execute("SELECT code FROM links ORDER BY created_at DESC LIMIT 5")
    db.execute("SELECT code FROM links ORDER BY created_at LIMIT 5")
`, parts: [links()],
  })
  assert.ok(result.ok)
  for (const hop of trace.hops.filter((h) => h.detail)) {
    const plan = hop.detail.plan.map((p) => p.detail).join(' | ')
    assert.match(plan, /USING INDEX links_created_at_idx|USING COVERING INDEX links_created_at_idx/)
    assert.doesNotMatch(plan, /TEMP B-TREE/)
  }
})

// Why: the driver reports rowcount -1 (we returned 0) for a statement that starts with WITH, so a CTE-based
// "claim and update" looked like it changed nothing. The count comes from SQLite's changes() for every DML shape.
test('rowcount: WITH ... UPDATE / DELETE / INSERT and RETURNING forms report the rows changed', async () => {
  const r = await respond(`
def handle():
    db.execute("INSERT INTO links (code, url) VALUES ('a', 'u'), ('b', 'u'), ('c', 'v')")
    out = {}
    out["with_update"] = db.execute("WITH hot AS (SELECT code FROM links WHERE url = 'u') UPDATE links SET clicks = clicks + 1 WHERE code IN (SELECT code FROM hot)").rowcount
    out["with_update_none"] = db.execute("WITH hot AS (SELECT code FROM links WHERE url = 'zzz') UPDATE links SET clicks = 5 WHERE code IN (SELECT code FROM hot)").rowcount
    out["with_returning"] = db.execute("WITH hot AS (SELECT code FROM links WHERE url = 'u') UPDATE links SET clicks = clicks + 1 WHERE code IN (SELECT code FROM hot) RETURNING code").rowcount
    out["with_delete"] = db.execute("WITH gone AS (SELECT code FROM links WHERE url = 'v') DELETE FROM links WHERE code IN (SELECT code FROM gone)").rowcount
    out["with_insert"] = db.execute("WITH src AS (SELECT 'x' AS c, 'w' AS u) INSERT INTO links (code, url) SELECT c, u FROM src").rowcount
    out["plain_update"] = db.execute("UPDATE links SET clicks = 0").rowcount
    out["plain_none"] = db.execute("DELETE FROM links WHERE code = 'nope'").rowcount
    out["select"] = db.execute("SELECT code FROM links").rowcount
    return out
`)
  assert.deepStrictEqual(r, {
    with_update: 2, with_update_none: 0, with_returning: 2, with_delete: 1, with_insert: 1, plain_update: 3, plain_none: 0, select: 3,
  })
})

// Why: SQLite returns NULL for 1/0 and PostgreSQL raises DivisionByZero (22012); a handler that forgets to guard
// `hits / total` must fail here, not quietly store NULL. SQLite still does the arithmetic (integer division, NULL
// propagation, precedence) so only the divisor is checked; a guard (NULLIF, CASE) works as in PostgreSQL.
test('division: a zero divisor raises DivisionByZero 22012 for / and %, every guard and valid form still works', async () => {
  const r = await respond(`
def attempt(q, p=None):
    try:
        row = db.execute(q, p).fetchone()
        value = row[0] if row else None
        # Why tagged: PostgreSQL's NUMERIC (7.0 / 2, or a number over SUM of BIGINT) reaches Python as Decimal
        return ["ok", f"Decimal {float(value)}" if type(value).__name__ == "Decimal" else value]
    except Exception as e:
        return [type(e).__name__, e.sqlstate]
def handle():
    db.execute("INSERT INTO m (id, a, b) VALUES (1, 10, 0), (2, 10, 4), (3, NULL, 2)")
    return {
        "literal": attempt("SELECT 1 / 0"),
        "float": attempt("SELECT 1.5 / 0.0"),
        "modulo": attempt("SELECT 5 % 0"),
        "param_modulo": attempt("SELECT 5 %% %s", (0,)),
        "column": attempt("SELECT a / b FROM m WHERE id = 1"),
        "param": attempt("SELECT %s / %s", (1, 0)),
        "paren": attempt("SELECT 8 / (2 - 2)"),
        "chain": attempt("SELECT 100 / 5 / 0"),
        "in_where": attempt("SELECT id FROM m WHERE a / b > 1"),
        "in_order": attempt("SELECT id FROM m WHERE id < 3 ORDER BY a / b DESC"),
        "function_divisor": attempt("SELECT 1 / abs(0)"),
        "ok_int": attempt("SELECT 7 / 2"),
        "ok_chain": attempt("SELECT 100 / 5 / 2"),
        "ok_mixed": attempt("SELECT 2 * 6 / 4 + 1"),
        "ok_neg": attempt("SELECT 9 / -3"),
        "ok_float": attempt("SELECT 7.0 / 2"),
        "ok_mod": attempt("SELECT 7 % 4"),
        "ok_null": attempt("SELECT a / b FROM m WHERE id = 3"),
        "nullif": attempt("SELECT a / NULLIF(b, 0) FROM m WHERE id = 1"),
        "case_guard": attempt("SELECT CASE WHEN b = 0 THEN -1 ELSE a / b END FROM m WHERE id = 1"),
        "case_divisor": attempt("SELECT 8 / CASE WHEN 1 = 1 THEN 4 ELSE 0 END"),
        "count": attempt("SELECT 10 / count(*) FROM m"),
        "window": attempt("SELECT a / sum(b) OVER (PARTITION BY id) FROM m WHERE id = 2"),
        "qualified": attempt("SELECT m.a / m.b FROM m WHERE id = 2"),
    }
`, [sqlPart('links_db', 'CREATE TABLE m (id BIGINT PRIMARY KEY, a BIGINT, b BIGINT);')])
  const zero = ['DivisionByZero', '22012']
  for (const k of ['literal', 'float', 'modulo', 'param_modulo', 'column', 'param', 'paren', 'chain', 'in_where', 'in_order', 'function_divisor']) {
    assert.deepStrictEqual(r[k], zero, k)
  }
  assert.deepStrictEqual(r.ok_int, ['ok', 3])
  assert.deepStrictEqual(r.ok_chain, ['ok', 10])
  assert.deepStrictEqual(r.ok_mixed, ['ok', 4])
  assert.deepStrictEqual(r.ok_neg, ['ok', -3])
  assert.deepStrictEqual(r.ok_float, ['ok', 'Decimal 3.5'])
  assert.deepStrictEqual(r.ok_mod, ['ok', 3])
  assert.deepStrictEqual(r.ok_null, ['ok', null])
  assert.deepStrictEqual(r.nullif, ['ok', null])
  assert.deepStrictEqual(r.case_guard, ['ok', -1])
  assert.deepStrictEqual(r.case_divisor, ['ok', 2])
  assert.deepStrictEqual(r.count, ['ok', 3])
  assert.deepStrictEqual(r.window, ['ok', 'Decimal 2.5'])
  assert.deepStrictEqual(r.qualified, ['ok', 2])
})

// Why: a failed division must leave the data as it was (the statement is atomic, as in PostgreSQL), and the error is a
// psycopg DataError so the reader's `except DataError` / `except DatabaseError` catch it.
test('division: the failing UPDATE changes nothing and the error is a DataError', async () => {
  const r = await respond(`
from katta import DataError, DatabaseError, DivisionByZero
def handle():
    db.execute("INSERT INTO m (id, a, b) VALUES (1, 10, 5), (2, 10, 0)")
    try:
        db.execute("UPDATE m SET a = a / b")
        caught = None
    except DivisionByZero as e:
        caught = [isinstance(e, DataError), isinstance(e, DatabaseError)]
    return [caught, db.execute("SELECT a FROM m ORDER BY id").fetchall()]
`, [sqlPart('links_db', 'CREATE TABLE m (id BIGINT PRIMARY KEY, a BIGINT, b BIGINT);')])
  assert.deepStrictEqual(r, [[true, true], [[10], [10]]])
})

// Why: pins a known edge so a later change is deliberate. PostgreSQL returns NULL for `NULL / 0` (a strict function is
// not called for a NULL argument); this simulator raises because only the divisor is checked. The refusal of a divisor
// the rewrite cannot find is also pinned: it names the fix instead of letting the zero pass silently.
test('division: pinned edges (NULL / 0 raises, an unrecognisable divisor is refused with the fix)', async () => {
  const r = await respond(`
def attempt(q):
    try:
        return ["ok", db.execute(q).fetchone()[0]]
    except Exception as e:
        return [type(e).__name__, str(e)]
def handle():
    return [attempt("SELECT NULL / 0"), attempt("SELECT 1 / FROM"), attempt("SELECT 4 / (2)")]
`, [sqlPart('links_db', 'CREATE TABLE m (id BIGINT PRIMARY KEY);')])
  assert.deepStrictEqual(r[0], ['DivisionByZero', 'division by zero'])
  assert.strictEqual(r[1][0], 'SyntaxError')
  assert.match(r[1][1], /wrap the right-hand side in parentheses/)
  assert.deepStrictEqual(r[2], ['ok', 2])
})

// ---- finished worlds ---------------------------------------------------------------------------------------------

// Why: the collector does not count SQLite's memory, so finished worlds left to it piled their databases up until a
// correct verdict ("Doesn't Scale") turned into "Memory Limit Exceeded". Every way a world ends must close them.
test('a finished world closes its databases: run_test, its race schedules, run_world and a dropped session', async () => {
  const runtime = await getPythonRuntime()
  const request = {
    seed: 1,
    files: { 'app.py': 'from katta import sql\ndb = sql("links_db")\ndef handle():\n    return db.execute("SELECT 1").fetchone()[0]\n' },
    parts: [links()],
    latency: loadLatencyTable(),
  }
  const at_once = [{ module: 'app', function: 'handle' }, { module: 'app', function: 'handle' }]
  const out = runtime.evalTrusted(`
import json, sqlite3
from katta import entry, race
from katta.parts.sql import SqlPart

def is_open(db):
    try:
        db.execute("SELECT 1")
        return True
    except sqlite3.ProgrammingError:
        return False

# Why a spy: the databases must be looked at after their worlds are gone
made, init = [], SqlPart.__init__
def spy(self, *args):
    init(self, *args)
    made.append(self._db)

request = json.loads(${JSON.stringify(JSON.stringify(request))})
left = lambda: [len(made), sum(map(is_open, made))]
SqlPart.__init__ = spy
try:
    entry.run_test(json.dumps({**request, "steps": []}))
    test_run = left()
    raced = race.run_race({**request, "setup": [], "requests": ${JSON.stringify(at_once)}})
    after_race = left()
    entry.run_world(json.dumps({**request, "calls": [{"module": "app", "function": "handle"}]}))
    world_run = left()
    for n in range(entry.MAX_SESSIONS + 1):
        entry.send_request(json.dumps({**request, "session": f"closing-{n}"}))
    sessions = sum(map(is_open, made))
    for sid in list(entry._SESSIONS):
        entry._drop_session(sid)
finally:
    SqlPart.__init__ = init
[test_run, raced["ok"], after_race, world_run, sessions, left()[1], entry.MAX_SESSIONS]
`)
  const [testRun, raced, afterRace, worldRun, sessions, atEnd, kept] = out
  assert.strictEqual(raced, true)
  assert.deepStrictEqual([testRun[1], afterRace[1], worldRun[1]], [0, 0, 0])
  assert.ok(testRun[0] >= 1 && afterRace[0] > testRun[0] && worldRun[0] > afterRace[0], 'the spy saw each world')
  // Why `kept`: the sessions still open are the only databases that may be
  assert.deepStrictEqual([sessions, atEnd], [kept, 0])
})
