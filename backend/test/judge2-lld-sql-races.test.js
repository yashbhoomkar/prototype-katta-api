// tests: SQL transactions in a race (plan phase L17, 23-LLD-JUDGE-PLAN.md section 14.2): two or more requests see of each
// other what PostgreSQL's READ COMMITTED lets them see. Every expected outcome here is what PostgreSQL does.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { getPythonRuntime, sqlPart, loadLatencyTable } = require('./judge2LldKit')

let rt
before(async () => { rt = await getPythonRuntime() })

const LATENCY = loadLatencyTable()
// Why these tables: a counter to lose updates on, a parent row to lock, children to oversell (with and without a
// unique key), and a queue to claim from.
const SCHEMA = `CREATE TABLE events (id INTEGER PRIMARY KEY, booked INTEGER NOT NULL DEFAULT 0, cap INTEGER NOT NULL DEFAULT 1);
CREATE TABLE bookings (id SERIAL PRIMARY KEY, event INTEGER NOT NULL REFERENCES events (id), who TEXT NOT NULL);
CREATE TABLE seats (code TEXT PRIMARY KEY, who TEXT NOT NULL);
CREATE TABLE notes (who TEXT NOT NULL);
CREATE TABLE jobs (id INTEGER PRIMARY KEY, worker TEXT);
CREATE TABLE shelf (id INTEGER PRIMARY KEY, holder TEXT UNIQUE, stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0));
CREATE TABLE tags (id INTEGER PRIMARY KEY, event INTEGER NOT NULL REFERENCES events (id) ON DELETE CASCADE);`
const SEED = `
def setup():
    db.execute("INSERT INTO events (id) VALUES (1), (2)")
    db.execute("INSERT INTO jobs (id) VALUES (1), (2), (3), (4)")
    db.execute("INSERT INTO shelf (id, holder) VALUES (1, 'x'), (2, NULL)")
    db.execute("INSERT INTO tags VALUES (1, 1)")
`
// Why one header: every reader file needs the connection, the errors and a way to report which error it met.
const HEAD = `from katta import (sql, Rollback, UniqueViolation, DeadlockDetected, LockNotAvailable, QueryCanceled,
                   InFailedSqlTransaction, ForeignKeyViolation)
db = sql("main_db")
def one(q, p=None):
    row = db.execute(q, p).fetchone()
    return None if row is None else row[0]
def booked(event=1):
    return one("SELECT booked FROM events WHERE id = %s", (event,))
def count():
    return one("SELECT count(*) FROM bookings WHERE event = 1")
def add(who):
    db.execute("INSERT INTO bookings (event, who) VALUES (1, %s)", (who,))
${SEED}`

// Races `calls` ([function, ...args]) of one reader file; `extra` may give explicit schedules.
function race(body, calls, extra = {}) {
  const result = rt.runRace({ seed: 3, latency: LATENCY, files: { 'app.py': HEAD + body },
    parts: [sqlPart('main_db', SCHEMA)], setup: [{ module: 'app', function: 'setup' }],
    requests: calls.map(([fn, ...args]) => ({ module: 'app', function: fn, args })), ...extra })
  assert.ok(result.ok, JSON.stringify(result))
  for (const s of result.schedules) assert.strictEqual(s.diverged, null, `${s.label}: ${JSON.stringify(s.diverged)}`)
  return result
}
const TWO = (fn) => [[fn, 'a'], [fn, 'b']]
// What each request answered, or the error that escaped it.
const answers = (s) => s.responses.map((r) => (r.error === null ? r.response : r.error))
const table = (s, name) => s.tables.main_db[name]
const byLabel = (result, label) => {
  const found = result.schedules.find((s) => s.label === label)
  assert.ok(found, `no schedule ${label} in ${result.schedules.map((s) => s.label)}`)
  return found
}
// Every schedule must satisfy `check`.
const every = (result, check) => { for (const s of result.schedules) check(s, s.label) }

// ---- rows ----------------------------------------------------------------------------------------------------------
const INCREMENT = (lock) => `
def bump(who):
    with db.transaction():
        n = one("SELECT booked FROM events WHERE id = 1${lock}")
        db.execute("UPDATE events SET booked = %s WHERE id = 1", (n + 1,))
    return n + 1
`

// Why: READ COMMITTED does not protect a read; the second write waits and then overwrites with its old sum.
test('read then write in two transactions loses an update', () => {
  const result = race(INCREMENT(''), TWO('bump'))
  const lost = result.schedules.filter((s) => table(s, 'events')[0][1] === 1)
  assert.ok(lost.length, 'no schedule lost an update')
  assert.ok(lost.every((s) => s.matches_serial === null && String(answers(s)) === '1,1'))
})

test('the same with SELECT ... FOR UPDATE is right in every schedule', () => {
  const result = race(INCREMENT(' FOR UPDATE'), TWO('bump'))
  every(result, (s, label) => {
    assert.ok(s.matches_serial, label)
    assert.strictEqual(table(s, 'events')[0][1], 2, label)
  })
})

// Why: PostgreSQL re-checks the WHERE on the row's new form after the wait.
test('a conditional UPDATE in transactions lets exactly one through', () => {
  const result = race(`
def take(who):
    with db.transaction():
        got = db.execute("UPDATE events SET booked = booked + 1 WHERE id = 1 AND booked < cap").rowcount
    return got
`, TWO('take'))
  every(result, (s, label) => {
    assert.deepStrictEqual([...answers(s)].sort(), [0, 1], label)
    assert.strictEqual(table(s, 'events')[0][1], 1, label)
  })
})

// Why: an update that leaves the row as it was still locks it, so the other one waits and re-checks.
test('an UPDATE that changes nothing still locks its row', () => {
  const result = race(`
def keep(who):
    with db.transaction():
        db.execute("UPDATE events SET booked = booked WHERE id = 1")
        db.execute("SELECT 1 FROM events WHERE id = 2")
    return 1
def bump(who):
    db.execute("UPDATE events SET booked = booked + 1 WHERE id = 1")
    return booked()
`, [['keep', 'a'], ['bump', 'b']], { schedules: [[[0, 2], [1, null]]] })
  const s = byLabel(result, 'A2 B A')
  assert.strictEqual(s.order.slice(0, 4), 'AAAA', 'B waited until A had committed')
  assert.deepStrictEqual(answers(s), [1, 1])
})

// ---- single statements that read and write --------------------------------------------------------------------------
const CONDITIONAL_INSERT = `INSERT INTO bookings (event, who) SELECT 1, %s WHERE (SELECT count(*) FROM bookings WHERE event = 1) < 1`

// Why: the reason for this phase (14): both statements count before either has committed its row.
test('a one-statement count-then-insert oversells', () => {
  const result = race(`
def book(who):
    return db.execute("${CONDITIONAL_INSERT}", (who,)).rowcount
`, TWO('book'))
  assert.strictEqual(result.counts.read, 4)
  const s = byLabel(result, 'A0r B0r A B')
  assert.deepStrictEqual(answers(s), [1, 1])
  assert.strictEqual(table(s, 'bookings').length, 2)
  assert.strictEqual(s.matches_serial, null)
})

test('the same inside a transaction oversells too', () => {
  const result = race(`
def book(who):
    with db.transaction():
        return db.execute("${CONDITIONAL_INSERT}", (who,)).rowcount
`, TWO('book'))
  assert.ok(result.schedules.some((s) => table(s, 'bookings').length === 2))
})

test('the same after locking the parent row never oversells', () => {
  const result = race(`
def book(who):
    with db.transaction():
        db.execute("SELECT id FROM events WHERE id = 1 FOR UPDATE")
        return db.execute("${CONDITIONAL_INSERT}", (who,)).rowcount
`, TWO('book'))
  every(result, (s, label) => {
    assert.strictEqual(table(s, 'bookings').length, 1, label)
    assert.ok(s.matches_serial, label)
  })
})

// Why: PostgreSQL reads the subquery once, at the statement's start; the second write re-checks only its own row, so
// both requests are told they claimed job 1.
test('claiming a job with a subquery and no lock gives the same job twice', () => {
  const result = race(`
def claim(who):
    return one("UPDATE jobs SET worker = %s WHERE id = (SELECT id FROM jobs WHERE worker IS NULL ORDER BY id LIMIT 1) RETURNING id", (who,))
`, TWO('claim'))
  const s = byLabel(result, 'A0r B0r A B')
  assert.deepStrictEqual(answers(s), [1, 1])
  assert.strictEqual(table(s, 'jobs').filter((row) => row[1] !== null).length, 1)
})

// Why: one of the honest solutions of 14.5: the counter guards, the insert rides in the same transaction.
test('a conditional counter and the insert in one transaction, the loser rolled back', () => {
  const result = race(`
def book(who):
    with db.transaction():
        add(who)
        if db.execute("UPDATE events SET booked = booked + 1 WHERE id = 1 AND booked < cap").rowcount == 0:
            raise Rollback()
        return "booked"
    return "full"
`, TWO('book'))
  every(result, (s, label) => {
    assert.deepStrictEqual([...answers(s)].sort(), ['booked', 'full'], label)
    assert.strictEqual(table(s, 'bookings').length, 1, label)
    assert.strictEqual(table(s, 'events')[0][1], 1, label)
  })
})

// Why: the classic lost write of a counter kept by counting: the request that counted first writes last.
test('a request that read before another ran whole writes its stale count last', () => {
  const result = race(`
def book(who):
    add(who)
    db.execute("UPDATE events SET booked = (SELECT count(*) FROM bookings) WHERE id = 1")
    return 1
`, TWO('book'))
  const s = byLabel(result, 'A1r B A')
  assert.strictEqual(table(s, 'events')[0][1], 1)
  assert.strictEqual(table(s, 'bookings').length, 2)
})

// ---- unique keys ---------------------------------------------------------------------------------------------------
const HOLD = (end) => `
def first(who):
    with db.transaction():
        db.execute("INSERT INTO seats VALUES ('A1', %s)", (who,))
        db.execute("SELECT 1 FROM events")
        ${end}
    return "first done"
def plain(who):
    try:
        db.execute("INSERT INTO seats VALUES ('A1', %s)", (who,))
        return "got it"
    except UniqueViolation:
        return "taken"
def quiet(who):
    return db.execute("INSERT INTO seats VALUES ('A1', %s) ON CONFLICT (code) DO NOTHING", (who,)).rowcount
def upsert(who):
    return one("INSERT INTO seats VALUES ('A1', %s) ON CONFLICT (code) DO UPDATE SET who = seats.who || excluded.who RETURNING who", (who,))
`
// Why this schedule: the first request stops after its BEGIN and INSERT, its row uncommitted.
const AFTER_INSERT = { schedules: [[[0, 2], [1, null]]] }

for (const [end, commits] of [['pass', true], ['raise Rollback()', false]]) {
  test(`an insert of a key an open transaction holds waits for it (${commits ? 'commit' : 'rollback'})`, () => {
    for (const [fn, expected] of [['plain', commits ? 'taken' : 'got it'], ['quiet', commits ? 0 : 1],
      ['upsert', commits ? 'ab' : 'b']]) {
      const s = byLabel(race(HOLD(end), [['first', 'a'], [fn, 'b']], AFTER_INSERT), 'A2 B A')
      assert.strictEqual(answers(s)[1], expected, fn)
      assert.strictEqual(table(s, 'seats').length, 1, fn)
      assert.ok(s.order.startsWith('AAAAB'), `${fn} waited: ${s.order}`)
    }
  })
}

// Why: a unique check is not a read of the statement's start: a key committed after it still conflicts.
test('one seat per key: the insert that read first still meets the committed key', () => {
  const result = race(`
def book(who):
    try:
        db.execute("INSERT INTO seats SELECT 'A1', %s WHERE NOT EXISTS (SELECT 1 FROM seats WHERE code = 'A1')", (who,))
    except UniqueViolation:
        return "taken"
    return "ok"
`, TWO('book'))
  assert.deepStrictEqual(answers(byLabel(result, 'A0r B0r A B')), ['ok', 'taken'])
})

// Why: an uncommitted DELETE may free the key, so the insert waits instead of failing.
test('an insert of a key an open transaction is deleting waits for it', () => {
  const result = race(`
def move(who):
    db.execute("INSERT INTO seats VALUES ('A1', %s)", (who,))
    with db.transaction():
        db.execute("DELETE FROM seats WHERE code = 'A1'")
        db.execute("SELECT 1 FROM events")
    return 1
def take(who):
    db.execute("INSERT INTO seats VALUES ('A1', %s)", (who,))
    return 1
`, [['move', 'a'], ['take', 'b']], { schedules: [[[0, 3], [1, null]]] })
  assert.deepStrictEqual(answers(byLabel(result, 'A3 B A')), [1, 1])
})

// Why: two open transactions must not take the same internal row number, or one commit would overwrite the other.
test('rows without a key from two open transactions are both kept, and ids are never handed out twice', () => {
  const result = race(`
def write(who):
    with db.transaction():
        db.execute("INSERT INTO notes VALUES (%s)", (who,))
        got = one("INSERT INTO bookings (event, who) VALUES (1, %s) RETURNING id", (who,))
    return got
`, TWO('write'))
  every(result, (s, label) => {
    assert.deepStrictEqual(table(s, 'notes').flat(), ['a', 'b'], label)
    assert.deepStrictEqual([...answers(s)].sort(), [1, 2], label)
  })
})

// Why: PostgreSQL's sequences do not roll back.
test('an id taken by a rolled-back transaction is not used again', () => {
  const result = race(`
def undo(who):
    with db.transaction():
        add(who)
        raise Rollback()
def write(who):
    return one("INSERT INTO bookings (event, who) VALUES (1, %s) RETURNING id", (who,))
`, [['undo', 'a'], ['write', 'b']], { schedules: [[[0, 2], [1, null]]] })
  assert.strictEqual(answers(byLabel(result, 'A2 B A'))[1], 2)
})

// Why: two rows with one hand-written id are one key, though neither transaction sees the other's row.
test('the same id written by two open transactions: the second waits and is refused', () => {
  const result = race(`
def make(who):
    try:
        with db.transaction():
            db.execute("INSERT INTO Events (id) VALUES (7)")
            db.execute("SELECT 1 FROM jobs")
    except UniqueViolation:
        return "taken"
    return "made"
`, TWO('make'))
  every(result, (s, label) => assert.deepStrictEqual([...answers(s)].sort(), ['made', 'taken'], label))
})

// Why: PostgreSQL ignores the case of an unquoted name; the lock must not depend on how the reader spells it.
test('a lock holds however the table name is spelled', () => {
  const result = race(INCREMENT(' FOR UPDATE').replace('FROM events', 'FROM EVENTS AS e'), TWO('bump'))
  every(result, (s, label) => assert.strictEqual(table(s, 'events')[0][1], 2, label))
})

// ---- deadlock, NOWAIT, SKIP LOCKED -----------------------------------------------------------------------------------
const CROSS = `
def cross(first, then):
    with db.transaction():
        db.execute("UPDATE events SET booked = booked + 1 WHERE id = %s", (first,))
        db.execute("UPDATE events SET booked = booked + 1 WHERE id = %s", (then,))
    return "ok"
`

test('two rows in opposite order: the second to wait gets DeadlockDetected, the first goes through', () => {
  const result = race(CROSS, [['cross', 1, 2], ['cross', 2, 1]])
  const dead = result.schedules.filter((s) => answers(s).includes('DeadlockDetected'))
  assert.ok(dead.length, 'no schedule deadlocked')
  for (const s of dead) {
    assert.strictEqual(answers(s).filter((a) => a === 'ok').length, 1, s.label)
    assert.deepStrictEqual(table(s, 'events').map((r) => r[1]), [1, 1], s.label)
  }
  assert.deepStrictEqual(answers(byLabel(result, 'A2 B2 A B')), ['ok', 'DeadlockDetected'])
})

test('NOWAIT raises LockNotAvailable instead of waiting', () => {
  const result = race(`
def grab(who):
    with db.transaction():
        try:
            db.execute("SELECT id FROM events WHERE id = 1 FOR UPDATE NOWAIT")
        except LockNotAvailable as e:
            return e.sqlstate
        db.execute("UPDATE events SET booked = booked + 1 WHERE id = 1")
    return "got it"
`, TWO('grab'), { schedules: [[[0, 2], [1, null]]] })
  assert.deepStrictEqual(answers(byLabel(result, 'A2 B A')), ['got it', '55P03'])
})

const QUEUE = {
  'two statements': `
def claim(who):
    with db.transaction():
        job = one("SELECT id FROM jobs WHERE worker IS NULL ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED")
        db.execute("UPDATE jobs SET worker = %s WHERE id = %s", (who, job))
    return job
`,
  'one statement': `
def claim(who):
    with db.transaction():
        return one("UPDATE jobs SET worker = %s WHERE id = (SELECT j.id FROM jobs AS j WHERE j.worker IS NULL ORDER BY j.id LIMIT %s FOR UPDATE SKIP LOCKED) RETURNING id", (who, 1))
`,
}
for (const [name, code] of Object.entries(QUEUE)) {
  test(`a SKIP LOCKED queue hands out different rows (${name})`, () => {
    const result = race(code, TWO('claim'))
    every(result, (s, label) => assert.deepStrictEqual([...answers(s)].sort(), [1, 2], label))
  })
}

// Why: without SKIP LOCKED the second waits, finds its row taken and takes the next one, as PostgreSQL's LIMIT does.
test('FOR UPDATE with LIMIT moves on to the next row after the wait', () => {
  const result = race(`
def claim(who):
    with db.transaction():
        job = one("SELECT id FROM jobs WHERE worker IS NULL ORDER BY id LIMIT 1 FOR UPDATE")
        db.execute("UPDATE jobs SET worker = %s WHERE id = %s", (who, job))
    return job
`, TWO('claim'))
  every(result, (s, label) => assert.deepStrictEqual([...answers(s)].sort(), [1, 2], label))
})

// ---- what is seen ---------------------------------------------------------------------------------------------------
const WRITER_READER = `
def write(who):
    with db.transaction():
        db.execute("UPDATE events SET booked = 5 WHERE id = 1")
        db.execute("SELECT 1 FROM events")
        %END%
    return booked()
def read(who):
    with db.transaction():
        return [booked(), booked()]
`

test('uncommitted changes are never read', () => {
  const result = race(WRITER_READER.replace('%END%', 'raise Rollback()'), [['write', 'a'], ['read', 'b']])
  every(result, (s, label) => assert.deepStrictEqual(answers(s), [0, [0, 0]], label))
})

test('a transaction reads what another committed between two of its statements', () => {
  const result = race(WRITER_READER.replace('%END%', 'pass'), [['write', 'a'], ['read', 'b']])
  assert.ok(result.schedules.some((s) => String(answers(s)[1]) === '0,5'), 'no non-repeatable read')
})

// ---- errors inside a race -------------------------------------------------------------------------------------------
// Why: PostgreSQL frees an aborted transaction's locks at the error, and a rolled-back savepoint's at its rollback. The
// waiter must get through while the holder is still inside its block, which the holder's next read then shows.
const FREED = {
  'an error': `
def hold(who):
    db.execute("BEGIN")
    db.execute("UPDATE events SET booked = 9 WHERE id = 1")
    try:
        db.execute("INSERT INTO events (id) VALUES (2)")
    except UniqueViolation:
        pass
    try:
        db.execute("SELECT 1 FROM events")
    except InFailedSqlTransaction:
        return "aborted"
`,
  'a rollback to a savepoint': `
def hold(who):
    with db.transaction():
        with db.transaction():
            db.execute("UPDATE events SET booked = 9 WHERE id = 1")
            raise Rollback()
        db.execute("SELECT 1 FROM events")
    return "aborted"
`,
}
for (const [name, hold] of Object.entries(FREED)) {
  test(`${name} frees the locks taken since`, () => {
    // Why: stop the holder right before its last read, its transaction still open
    const stop = name === 'an error' ? 3 : 4
    const result = race(`${hold}
def bump(who):
    db.execute("UPDATE events SET booked = booked + 1 WHERE id = 1")
    return booked()
`, [['hold', 'a'], ['bump', 'b']], { schedules: [[[0, stop], [1, null]]] })
    const s = byLabel(result, `A${stop} B A`)
    assert.deepStrictEqual(answers(s), ['aborted', 1])
    assert.strictEqual(s.order, `${'A'.repeat(stop)}BB${s.order.slice(stop + 2)}`, 'B did not wait')
  })
}

// ---- the state a commit leaves --------------------------------------------------------------------------------------
// Why: the commit applies a final state; row by row in the order touched, row 2 takes 'x' while row 1 still has it.
test('a unique value moved from one row to another commits', () => {
  const result = race(`
def move(who):
    with db.transaction():
        db.execute("UPDATE shelf SET stock = 1 WHERE id = 2")
        db.execute("UPDATE shelf SET holder = NULL WHERE id = 1")
        db.execute("UPDATE shelf SET holder = 'x' WHERE id = 2")
    return "moved"
def add(who):
    db.execute("INSERT INTO shelf (id, holder) VALUES (3, %s)", (who,))
    return "added"
`, [['move', 'a'], ['add', 'b']])
  every(result, (s, label) => {
    assert.deepStrictEqual(answers(s), ['moved', 'added'], label)
    assert.deepStrictEqual(table(s, 'shelf').map((r) => r[1]), [null, 'x', 'b'], label)
  })
})

// Why: applying a state removes and rewrites rows, which must not look like a delete to ON DELETE CASCADE.
test('a changed parent keeps its cascading children, and a deleted one still takes them', () => {
  const result = race(`
def keep(who):
    with db.transaction():
        db.execute("UPDATE events SET booked = 1 WHERE id = 1")
        db.execute("SELECT 1 FROM jobs")
    return one("SELECT count(*) FROM tags")
def drop(who):
    with db.transaction():
        db.execute("DELETE FROM events WHERE id = 1")
    return one("SELECT count(*) FROM tags")
`, [['keep', 'a'], ['drop', 'b']], { schedules: [[[0, null]]] })
  assert.deepStrictEqual(answers(result.schedules[0]), [1, 0])
})

// ---- errors that depend on the row ----------------------------------------------------------------------------------
// Why the holder reads once more before its end: that is where a schedule can stop it with the row still locked
const STOCK = (end) => `
from katta import CheckViolation
def restock(who):
    with db.transaction():
        db.execute("UPDATE shelf SET stock = 5 WHERE id = 1")
        db.execute("SELECT 1 FROM jobs")
        ${end}
    return "restocked"
def take(row):
    try:
        db.execute("UPDATE shelf SET stock = stock - 1 WHERE id = %s", (row,))
    except CheckViolation:
        return "empty"
    return "taken"
`

// Why: PostgreSQL waits for the row, then computes and checks the new form from what it finds.
test('a CHECK that fails on the old row waits and passes on the committed one', () => {
  const result = race(STOCK('pass'), [['restock', 'a'], ['take', 1]])
  const s = byLabel(race(STOCK('pass'), [['restock', 'a'], ['take', 1]], AFTER_INSERT), 'A2 B A')
  assert.deepStrictEqual(answers(s), ['restocked', 'taken'])
  assert.strictEqual(table(s, 'shelf')[0][2], 4)
  assert.ok(s.order.startsWith('AAAAB'), s.order)
  // Why the other schedules: taking before the restock commits or after it, never an answer from a stale row
  every(result, (got, label) => assert.strictEqual(table(got, 'shelf')[0][2], answers(got)[1] === 'taken' ? 4 : 5, label))
})

test('the same CHECK still fails after a rollback, and at once on a row nobody holds', () => {
  const rolled = byLabel(race(STOCK('raise Rollback()'), [['restock', 'a'], ['take', 1]], AFTER_INSERT), 'A2 B A')
  assert.strictEqual(answers(rolled)[1], 'empty')
  const other = byLabel(race(STOCK('pass'), [['restock', 'a'], ['take', 2]], AFTER_INSERT), 'A2 B A')
  assert.strictEqual(answers(other)[1], 'empty')
  assert.ok(other.order.startsWith('AAB'), `it did not wait: ${other.order}`)
})

// ---- foreign keys ---------------------------------------------------------------------------------------------------
// Why event 2: the seed gives it no child, so only the racing insert can stand in the delete's way
const PARENT = `
def drop(who):
    try:
        with db.transaction():
            db.execute("DELETE FROM events WHERE id = 2")
            db.execute("SELECT 1 FROM jobs")
    except ForeignKeyViolation:
        return "in use"
    return "dropped"
def child(who):
    try:
        with db.transaction():
            db.execute("INSERT INTO bookings (event, who) VALUES (2, %s)", (who,))
            db.execute("SELECT 1 FROM jobs")
    except ForeignKeyViolation:
        return "gone"
    return "made"
def touch(who):
    db.execute("UPDATE events SET booked = booked + 1 WHERE id = 2")
    return "made"
`

// Why: a new child locks its parent FOR KEY SHARE, so whichever of the two comes second waits and fails.
test('a delete of a parent and an insert of its child wait for each other', () => {
  const first = byLabel(race(PARENT, [['drop', 'a'], ['child', 'b']], AFTER_INSERT), 'A2 B A')
  assert.deepStrictEqual(answers(first), ['dropped', 'gone'])
  assert.strictEqual(table(first, 'bookings').length, 0)
  const second = byLabel(race(PARENT, [['child', 'a'], ['drop', 'b']], AFTER_INSERT), 'A2 B A')
  assert.deepStrictEqual(answers(second), ['made', 'in use'])
  assert.strictEqual(table(second, 'events').length, 2)
  every(race(PARENT, [['drop', 'a'], ['child', 'b']]), (s, label) =>
    assert.ok(['dropped,gone', 'in use,made'].includes(String(answers(s))), `${label}: ${answers(s)}`))
})

// Why: FOR KEY SHARE stops neither another child nor a change of the parent's other columns.
test('a second child and a non-key update of the parent do not wait', () => {
  for (const fn of ['child', 'touch']) {
    const s = byLabel(race(PARENT, [['child', 'a'], [fn, 'b']], AFTER_INSERT), 'A2 B A')
    assert.deepStrictEqual(answers(s), ['made', 'made'], fn)
    assert.ok(s.order.startsWith('AAB'), `${fn} did not wait: ${s.order}`)
  }
})

// ---- more than two --------------------------------------------------------------------------------------------------
test('four transactions queue on one row', () => {
  const schedules = [[[0, 2], [1, 2], [2, 2], [3, null]], [[3, 2], [2, 2], [1, 2], [0, null]]]
  const result = race(INCREMENT(' FOR UPDATE'), ['a', 'b', 'c', 'd'].map((w) => ['bump', w]), { schedules })
  every(result, (s, label) => {
    assert.strictEqual(table(s, 'events')[0][1], 4, label)
    assert.deepStrictEqual([...answers(s)].sort(), [1, 2, 3, 4], label)
  })
})

test('three transactions in a circle: one deadlocks and the other two finish', () => {
  const result = race(`
def cross(first, then):
    with db.transaction():
        db.execute("UPDATE jobs SET worker = 'x' WHERE id = %s", (first,))
        db.execute("UPDATE jobs SET worker = 'y' WHERE id = %s", (then,))
    return "ok"
`, [['cross', 1, 2], ['cross', 2, 3], ['cross', 3, 1]], { schedules: [[[0, 2], [1, 2], [2, 2]]] })
  assert.deepStrictEqual([...answers(result.schedules[0])].sort(), ['DeadlockDetected', 'ok', 'ok'])
})

// Why: the same seed must give the same outcome on every run, or a submission could pass once and fail once.
test('a race with waits is the same every time', () => {
  const run = () => race(CROSS, [['cross', 1, 2], ['cross', 2, 1]])
  assert.deepStrictEqual(run(), run())
})

// Why: a server called from inside a transaction is a second session; PostgreSQL would leave it waiting for its
// caller's row until a timeout ends it.
test('code called while its caller holds the row times out', () => {
  const result = rt.runRace({ seed: 1, latency: LATENCY,
    files: { 'app.py': `from katta import sql, http
db = sql("main_db")
def outer():
    with db.transaction():
        db.execute("UPDATE events SET booked = 1 WHERE id = 1")
        return http("s").post("/x").status_code
def setup():
    db.execute("INSERT INTO events (id) VALUES (1)")
`, 's.py': `from katta import APIRouter, sql, QueryCanceled, HTTPException
router = APIRouter()
db = sql("main_db")
@router.post("/x")
def x():
    try:
        db.execute("UPDATE events SET booked = 2 WHERE id = 1")
    except QueryCanceled:
        raise HTTPException(504, detail="timeout")
    return 1
` },
    parts: [sqlPart('main_db', SCHEMA), { name: 's', kind: 'server', copies: 1, file: 's.py' }],
    setup: [{ module: 'app', function: 'setup' }], requests: [{ module: 'app', function: 'outer' }], schedules: [[]] })
  assert.ok(result.ok, JSON.stringify(result))
  assert.deepStrictEqual(result.schedules[0].responses, [{ response: 504, error: null }])
})

// Why through main.py too: a submission races sends, each handled by a server copy, and waits must work there.
test('two racing sends: the second waits for the first one\'s locked row', () => {
  const frontdoor = { endpoints: [{ title: 'Book', method: 'POST', path: '/book', called_by: ['user'],
    request: { body: { fields: { who: { type: 'string' } } } }, response: { status: 200 } }],
  callers: { user: { enter: 's' } }, caller_names: { user: 'User' } }
  const send = (who) => ({ send: { method: 'POST', path: '/book', body: { who } } })
  const result = rt.runRace({ seed: 1, latency: LATENCY, frontdoor,
    files: { 's.py': `from katta import APIRouter, BaseModel, sql
router = APIRouter()
db = sql("main_db")
class Body(BaseModel):
    who: str
@router.post("/book")
def book(body: Body):
    with db.transaction():
        db.execute("SELECT id FROM events WHERE id = 1 FOR UPDATE")
        n = db.execute("SELECT count(*) FROM seats").fetchone()[0]
        if n == 0:
            db.execute("INSERT INTO seats VALUES ('A1', %s)", (body.who,))
    return n
`, 'app.py': `from katta import sql
db = sql("main_db")
def setup():
    db.execute("INSERT INTO events (id) VALUES (1)")
` },
    parts: [sqlPart('main_db', SCHEMA), { name: 's', kind: 'server', copies: 2, file: 's.py' }],
    setup: [{ module: 'app', function: 'setup' }], requests: [send('a'), send('b')] })
  assert.ok(result.ok, JSON.stringify(result))
  assert.ok(result.schedules.length > 2)
  for (const s of result.schedules) {
    assert.strictEqual(s.diverged, null, s.label)
    assert.deepStrictEqual(s.responses.map((r) => r.response && r.response.body).sort(), [0, 1], s.label)
    assert.ok(s.matches_serial, s.label)
  }
})

// Why: a reader cannot act on "A1r B A"; a failed race must say in words who read old rows and who waited.
test('a schedule is told in plain words: who read before whose change, and who waited', () => {
  const result = race(INCREMENT(''), TWO('bump'))
  const lost = result.schedules.find((s) => table(s, 'events')[0][1] === 1 && s.told.includes('had to wait'))
  assert.ok(lost, result.schedules.map((s) => `${s.label}: ${s.told}`).join('\n'))
  assert.match(lost.told, /the second request had to wait for a row that the first request had locked|the first request had to wait for a row that the second request had locked/)
  every(result, (s) => assert.doesNotMatch(s.told, /\b[AB][0-9]*r?\b/, s.told))
})
