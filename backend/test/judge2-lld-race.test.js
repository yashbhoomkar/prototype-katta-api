// tests: the race runner (plan phase L5, api #152): two reader requests "at the same time" in one Pyodide, switched at
// every call to a part by deterministic replay (katta/race.py). The URL shortener's alias race is the witness: a wrong
// create-link must be caught on some schedule, a correct one must pass every schedule. Reader functions are called
// through the world as run_world does (L6's main.py does not exist yet); a response is `[status, body]`.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { getPythonRuntime, sqlPart, loadLatencyTable } = require('./judge2LldKit')

let rt
before(async () => { rt = await getPythonRuntime() })

// Why no timestamp column: the one-at-a-time orders would store different times, and the spike's comparison is on
// rows; the real check (L9) compares against the behaviour model instead.
const UNIQUE_SQL = 'CREATE TABLE links (code TEXT PRIMARY KEY, url TEXT NOT NULL);'
// Why a table without any unique rule: the classic wrong design, where two creates of one alias both succeed.
const LOOSE_SQL = 'CREATE TABLE links (code TEXT NOT NULL, url TEXT NOT NULL);'

// Why SELECT then INSERT: the check-then-act pattern the race exists to break (plan section 4, step 7).
const CHECK_THEN_INSERT = `
from katta import sql
db = sql("links_db")
def create(alias, url):
    if db.execute("SELECT 1 FROM links WHERE code = %s", (alias,)).fetchone():
        return [409, {"error": "alias_taken"}]
    db.execute("INSERT INTO links (code, url) VALUES (%s, %s)", (alias, url))
    return [201, {"code": alias, "url": url}]
`
// Why the same check plus a caught UniqueViolation: the correct design of the plan's walk-through.
const CHECK_INSERT_CATCH = `
from katta import sql, UniqueViolation
db = sql("links_db")
def create(alias, url):
    if db.execute("SELECT 1 FROM links WHERE code = %s", (alias,)).fetchone():
        return [409, {"error": "alias_taken"}]
    try:
        db.execute("INSERT INTO links (code, url) VALUES (%s, %s)", (alias, url))
    except UniqueViolation:
        return [409, {"error": "alias_taken"}]
    return [201, {"code": alias, "url": url}]
`
// Why ON CONFLICT: the other correct design, one atomic statement whose rowcount says who won.
const ON_CONFLICT = `
from katta import sql
db = sql("links_db")
def create(alias, url):
    cur = db.execute("INSERT INTO links (code, url) VALUES (%s, %s) ON CONFLICT (code) DO NOTHING", (alias, url))
    if cur.rowcount == 0:
        return [409, {"error": "alias_taken"}]
    return [201, {"code": alias, "url": url}]
`

// Two creates of the alias "sale" for two different URLs, raced.
function race(code, { schema = UNIQUE_SQL, seed = 7, setup = [], extra = {}, requests } = {}) {
  return rt.runRace({
    seed,
    files: { 'app.py': code },
    parts: [sqlPart('links_db', schema)],
    latency: loadLatencyTable(),
    setup,
    requests: requests || [
      { module: 'app', function: 'create', args: ['sale', 'https://a.example/1'] },
      { module: 'app', function: 'create', args: ['sale', 'https://b.example/2'] },
    ],
    ...extra,
  })
}

// Why: a schedule's answers read best as the status per request, or the error kind that escaped (a 500 in L6).
const statuses = (s) => s.responses.map((r) => (r.response ? r.response[0] : r.error))
// Why: tests name schedules by their label ("A1 B A"), never by their position in the list.
const byLabel = (result, label) => result.schedules.find((s) => s.label === label)

// Why: the witness of L-G10. Without a unique rule, the switch after A's SELECT lets both requests insert "sale".
test('a check-then-insert without a unique rule is caught: one schedule answers 201 twice', () => {
  const result = race(CHECK_THEN_INSERT, { schema: LOOSE_SQL })
  assert.ok(result.ok, JSON.stringify(result))
  assert.deepStrictEqual(statuses(byLabel(result, 'A B')), [201, 409])
  assert.deepStrictEqual(statuses(byLabel(result, 'B A')), [409, 201])
  const bad = byLabel(result, 'A1 B A')
  assert.deepStrictEqual(statuses(bad), [201, 201])
  assert.strictEqual(bad.order, 'ABBA')
  assert.strictEqual(bad.tables.links_db.links.length, 2, 'two rows for one alias')
  assert.strictEqual(bad.matches_serial, null)
  assert.ok(result.schedules.filter((s) => s.matches_serial === null).length >= 2, 'both switch directions fail')
})

// Why: a unique rule without catching its error is the other common mistake; the loser gets a 500 (an escaped error).
test('a unique rule without catching UniqueViolation is caught: one schedule ends in an escaped error', () => {
  const result = race(CHECK_THEN_INSERT)
  const bad = byLabel(result, 'A1 B A')
  assert.deepStrictEqual(statuses(bad), ['UniqueViolation', 201])
  assert.strictEqual(bad.matches_serial, null)
  assert.strictEqual(bad.traces[0].error.file, 'app.py', 'the traceback points at the reader line')
  assert.strictEqual(bad.traces[0].error.line, 7)
})

// Why: a correct design must pass every schedule, or the race test would force one particular answer.
for (const [name, code, calls] of [['unique rule and a caught UniqueViolation', CHECK_INSERT_CATCH, 2],
  ['INSERT ... ON CONFLICT DO NOTHING with rowcount', ON_CONFLICT, 1]]) {
  test(`a correct create-link passes every schedule: ${name}`, () => {
    const result = race(code)
    assert.ok(result.ok, JSON.stringify(result))
    assert.strictEqual(result.schedules[0].calls[0], calls, "A, running first, makes every call")
    for (const s of result.schedules) {
      assert.ok(s.matches_serial, `${s.label} (${s.order}) matches no one-at-a-time order: ${JSON.stringify(s.responses)}`)
      assert.strictEqual(s.diverged, null)
      assert.strictEqual(s.tables.links_db.links.length, 1)
    }
  })
}

// Why: the plan's rule 3, "same seed, same result", must hold for races too (browser and server compare them).
test('the same race twice gives identical results, and the schedules are the expected ones', () => {
  const a = race(CHECK_INSERT_CATCH)
  const b = race(CHECK_INSERT_CATCH)
  assert.strictEqual(JSON.stringify(a), JSON.stringify(b))
  // 2 calls each: serial orders, one single switch each way, one double switch each way.
  assert.deepStrictEqual(a.schedules.map((s) => s.label), ['A B', 'B A', 'A1 B A', 'B1 A B', 'A1 B1 A B', 'B1 A1 B A'])
  assert.deepStrictEqual(a.counts, { serial: 2, single: 2, double: 2, capped: false })
})

// Why: replayed calls must not be counted twice by the meter or drawn twice in the trace, and the replayed hops keep
// the times they had, so a trace never runs backwards.
test('a replayed request has each hop once, the part sees each call once, and times stay in order', () => {
  const s = byLabel(race(CHECK_INSERT_CATCH), 'A1 B A')
  assert.deepStrictEqual(s.attempts, [2, 1])
  assert.strictEqual(s.part_stats.links_db.statements + s.part_stats.links_db.errors, 4)
  const hops = s.traces[0].hops.filter((h) => h.part === 'links_db')
  assert.deepStrictEqual(hops.map((h) => [h.operation, h.outcome]), [['SELECT', 'ok'], ['INSERT', 'UniqueViolation']])
  for (const t of s.traces) {
    for (const h of t.hops) assert.ok(h.end_ms >= h.start_ms)
    assert.ok(t.end_ms >= t.start_ms)
  }
  // B ran entirely between A's SELECT and A's INSERT.
  const bHops = s.traces[1].hops.filter((h) => h.part === 'links_db')
  assert.ok(hops[0].end_ms <= bHops[0].start_ms && bHops[1].end_ms <= hops[1].start_ms)
})

// Why: an error a recorded call raised must be raised again identically on the replay (same class, same SQLSTATE,
// caught by the same `except`), or a replayed request would take another path.
test('an exception from a recorded call is raised again identically on the replay', () => {
  const code = `
from katta import sql, UniqueViolation
db = sql("links_db")
def create(alias, url):
    try:
        db.execute("INSERT INTO links (code, url) VALUES (%s, %s)", (alias, url))
        first = "inserted"
    except UniqueViolation as e:
        first = [type(e).__name__, e.sqlstate]
    row = db.execute("SELECT url FROM links WHERE code = %s", (alias,)).fetchone()
    return [200, {"first": first, "url": row[0]}]
`
  const setup = [{ module: 'app', function: 'create', args: ['sale', 'https://first.example'] }]
  const result = race(code, { setup })
  const replayed = byLabel(result, 'A1 B A')
  assert.deepStrictEqual(replayed.attempts, [2, 1])
  for (const r of replayed.responses) {
    assert.deepStrictEqual(r.response, [200, { first: ['UniqueViolation', '23505'], url: 'https://first.example' }])
  }
  assert.ok(result.schedules.every((s) => s.matches_serial))
})

// Why: the pause must reach the race runner through any `except Exception` the reader writes, and a `finally` that
// calls a part while the pause unwinds must not reach the part (else the paused attempt would leave an extra row).
test('the pause cannot be swallowed by except Exception, and a finally cannot reach a part while pausing', () => {
  const code = `
from katta import sql, UniqueViolation
db = sql("links_db")
def create(alias, url):
    try:
        try:
            if db.execute("SELECT 1 FROM links WHERE code = %s", (alias,)).fetchone():
                return [409, {"error": "alias_taken"}]
            db.execute("INSERT INTO links (code, url) VALUES (%s, %s)", (alias, url))
            return [201, {"code": alias}]
        except UniqueViolation:
            return [409, {"error": "alias_taken"}]
        except Exception as e:
            return [500, {"swallowed": type(e).__name__}]
    finally:
        db.execute("INSERT INTO audit (alias) VALUES (%s)", (alias,))
`
  const schema = `${UNIQUE_SQL}\nCREATE TABLE audit (alias TEXT NOT NULL);`
  const result = race(code, { schema })
  for (const s of result.schedules) {
    assert.ok(s.matches_serial, `${s.label}: ${JSON.stringify(s.responses)}`)
    assert.strictEqual(s.tables.links_db.audit.length, 2, `${s.label}: one audit row per finished request`)
    assert.ok(!JSON.stringify(s.responses).includes('swallowed'))
  }
})

// Why: bare `except:` would catch the pause, so it must stay refused before anything runs (decided: refuse, not
// tolerate; the static check already refuses it for the time and memory limits).
test('a bare except is refused before the race runs', async () => {
  const result = race('def create(alias, url):\n    try:\n        return 1\n    except:\n        return 2\n')
  assert.strictEqual(result.ok, false)
  assert.strictEqual(result.violations[0].rule, 'except')
  assert.strictEqual(result.schedules.length, 0)
})

// Why: a request that fails before its first part call, or makes none, has no switch point; the race still runs the
// two orders and reports the error as the request's answer.
test('a request that raises before any part call, and one with no part calls, race cleanly', () => {
  const code = `
from katta import sql
db = sql("links_db")
def create(alias, url):
    if not url.startswith("https://"):
        raise ValueError("bad url")
    return [200, {"ok": alias}]
`
  const result = race(code, { requests: [
    { module: 'app', function: 'create', args: ['sale', 'ftp://x'] },
    { module: 'app', function: 'create', args: ['sale', 'https://ok.example'] },
  ] })
  assert.ok(result.ok)
  assert.deepStrictEqual(result.counts, { serial: 2, single: 0, double: 0, capped: false })
  for (const s of result.schedules) {
    assert.deepStrictEqual(statuses(s), ['ValueError', 200])
    assert.deepStrictEqual(s.calls, [0, 0])
  }
})

// Why: the paused attempt's changes to module memory must be undone, or the replay applies them twice. Covered: a
// module dict, a list behind a default argument, a closure cell, a class attribute and a reader instance in a list.
test('module memory a paused attempt changed is put back before the replay', () => {
  const code = `
from katta import sql
db = sql("links_db")
COUNTS = {"n": 0}
class Tally:
    total = 0
    def __init__(self):
        self.seen = 0
BOX = [Tally()]
def _make():
    cell = 0
    def bump():
        nonlocal cell
        cell += 1
        return cell
    return bump
bump = _make()
def create(alias, url, log=[]):
    COUNTS["n"] += 1
    log.append(alias)
    Tally.total += 1
    BOX[0].seen += 1
    c = bump()
    db.execute("SELECT 1 FROM links WHERE code = %s", (alias,))
    db.execute("INSERT INTO links (code, url) VALUES (%s, %s) ON CONFLICT (code) DO NOTHING", (alias, url))
    return [200, [COUNTS["n"], len(log), Tally.total, BOX[0].seen, c]]
`
  const result = race(code)
  for (const s of result.schedules) {
    const seen = s.responses.map((r) => r.response[1]).sort()
    assert.deepStrictEqual(seen, [[1, 1, 1, 1, 1], [2, 2, 2, 2, 2]], `${s.label}: ${JSON.stringify(seen)}`)
  }
  // In "A1 B A", A's first attempt ran first but was undone, so B counted first.
  const s = byLabel(result, 'A1 B A')
  assert.deepStrictEqual(s.responses.map((r) => r.response[1][0]), [2, 1])
})

// Why: when a replay cannot reproduce the first attempt (here A's path depends on memory B changed, which cannot
// happen across real server copies), the schedule must say "diverged", never report a made-up answer.
test('a replay that takes another path is reported as diverged', () => {
  const code = `
from katta import sql
db = sql("links_db")
TAKEN = set()
def create(alias, url):
    if alias in TAKEN:
        return [409, {"error": "alias_taken"}]
    db.execute("SELECT 1 FROM links WHERE code = %s", (alias,))
    TAKEN.add(alias)
    db.execute("INSERT INTO links (code, url) VALUES (%s, %s) ON CONFLICT (code) DO NOTHING", (alias, url))
    return [201, {"code": alias}]
`
  const s = byLabel(race(code), 'A1 B A')
  assert.strictEqual(s.diverged.request, 0)
  assert.match(s.diverged.message, /finished after 0 calls when run again, but had made 1/)
})

// Why: the schedule count must stay bounded however many calls a handler makes, and the sample must be seeded.
test('the number of schedules is capped, and the sample depends only on the seed', () => {
  const code = `
from katta import sql
db = sql("links_db")
def create(alias, url):
    for i in range(20):
        db.execute("SELECT 1 FROM links WHERE code = %s", (alias,))
    return [200, {}]
`
  const a = race(code, { extra: { max_double: 4 } })
  // 19 switch points each way = 38 singles, over the cap of 32; 19 * 19 * 2 doubles, sampled to 4.
  assert.deepStrictEqual(a.counts, { serial: 2, single: 32, double: 4, capped: true })
  assert.strictEqual(a.schedules.length, 38)
  const b = race(code, { extra: { max_double: 4 } })
  assert.deepStrictEqual(a.schedules.map((s) => s.label), b.schedules.map((s) => s.label))
})

// Why: explicit schedules are how more than two requests run until L9 enumerates them; three creates, one winner.
test('explicit schedules run three requests', () => {
  const result = race(CHECK_INSERT_CATCH, {
    requests: ['a', 'b', 'c'].map((x) => ({ module: 'app', function: 'create', args: ['sale', `https://${x}.example`] })),
    extra: { schedules: [[[0, 1], [1, 1], [2, null]], [[2, 1], [0, null]]] },
  })
  assert.ok(result.ok, JSON.stringify(result))
  assert.deepStrictEqual(result.schedules.map((s) => s.label), ['A1 B1 C A B', 'C1 A B C'])
  for (const s of result.schedules) {
    assert.deepStrictEqual(statuses(s).filter((x) => x === 201).length, 1)
    assert.strictEqual(s.tables.links_db.links.length, 1)
  }
})

// ---- code review of PR 155 -----------------------------------------------------------------------------------------
const { outsidePart } = require('./judge2LldKit')
// Why a second, minimal outside service: the http client's calls carry an HttpRequest, the object the replay could
// not compare before the fix.
const PAY = `outside_service:
  name: payments
  base_path: /v1
  endpoints:
    - route: "GET /charges/{id}"
      success: { status: 200, body: { id: string, status: string } }
`
const ZERO_COUNTS = { serial: 0, single: 0, double: 0, capped: false }

// Why: HttpRequest has no __eq__, so comparing raw arguments called every switched schedule of an http race diverged;
// the replay must compare what the call asked (method, path, query, headers, body), not object identity.
test('a race whose requests call an outside service over http replays without diverging', () => {
  const code = `
from katta import http
pay = http("payments")
def create(alias, url):
    a = pay.get("/v1/charges/" + alias, params={"u": url}, headers={"X-Trace": alias})
    b = pay.get("/v1/charges/" + alias)
    return [200, [a.status_code, b.status_code]]
`
  const result = rt.runRace({
    seed: 3, files: { 'app.py': code }, parts: [outsidePart('payments', PAY)], latency: loadLatencyTable(),
    requests: [{ module: 'app', function: 'create', args: ['x', 'u1'] }, { module: 'app', function: 'create', args: ['x', 'u2'] }],
  })
  assert.ok(result.ok, JSON.stringify(result.error))
  assert.deepStrictEqual(byLabel(result, 'A1 B A').attempts, [2, 1], 'A was paused and replayed')
  for (const s of result.schedules) assert.strictEqual(s.diverged, null, `${s.label}: ${JSON.stringify(s.diverged)}`)
})

// Why: the snapshot used to rebuild every dict (`dict(dict.items(d))`), which ran a reader key's __hash__ outside
// any limit; one that raises escaped run_race. The pairs are now read without hashing.
test('a dict key whose __hash__ raises does not break the memory snapshot', () => {
  const code = `
from katta import sql, UniqueViolation
db = sql("links_db")
class Key:
    def __init__(self):
        self.broken = False
    def __hash__(self):
        if self.broken:
            raise ValueError("no hash now")
        return 7
    def __eq__(self, other):
        return self is other
CACHE = {}
def warm(alias, url):
    k = Key()
    CACHE[k] = 1
    k.broken = True
    return [200, {}]
def create(alias, url):
    if db.execute("SELECT 1 FROM links WHERE code = %s", (alias,)).fetchone():
        return [409, {"error": "alias_taken"}]
    try:
        db.execute("INSERT INTO links (code, url) VALUES (%s, %s)", (alias, url))
    except UniqueViolation:
        return [409, {"error": "alias_taken"}]
    return [201, {"code": alias}]
`
  const result = race(code, { setup: [{ module: 'app', function: 'warm', args: ['w', 'w'] }] })
  assert.ok(result.ok, JSON.stringify(result.error))
  for (const s of result.schedules) assert.ok(s.matches_serial, s.label)
})

// Why: putting back a changed dict whose keys are reader objects must hash them; that runs under the request limits
// and a loop there ends the race with an error instead of hanging it.
test('a dict key whose __hash__ loops while memory is put back ends the race with an error', () => {
  const code = `
from katta import sql
db = sql("links_db")
class Key:
    def __init__(self):
        self.loop = False
    def __hash__(self):
        while self.loop:
            pass
        return 7
    def __eq__(self, other):
        return self is other
CACHE = {}
def warm(alias, url):
    CACHE[Key()] = 1
    return [200, {}]
def create(alias, url):
    db.execute("SELECT 1 FROM links WHERE code = %s", (alias,))
    CACHE[alias] = url
    for k in list(CACHE):
        if not isinstance(k, str):
            k.loop = True
    db.execute("INSERT INTO links (code, url) VALUES (%s, %s) ON CONFLICT (code) DO NOTHING", (alias, url))
    return [201, {"code": alias}]
`
  const result = race(code, { setup: [{ module: 'app', function: 'warm', args: ['w', 'w'] }] })
  assert.strictEqual(result.ok, false)
  assert.match(result.error, /TimeLimitExceeded/)
  assert.deepStrictEqual(result.counts, ZERO_COUNTS)
})

// Why: a replay that used every record and then returned without reaching the call it was paused at (here an
// in-memory check B changed) used to pass as a real answer; it must be reported as diverged.
test('a replay that returns before the call it was paused at is reported as diverged', () => {
  const code = `
from katta import sql
db = sql("links_db")
TAKEN = set()
def create(alias, url):
    db.execute("SELECT 1 FROM links WHERE code = %s", (alias,))
    if alias in TAKEN:
        return [409, {"error": "alias_taken"}]
    db.execute("INSERT INTO links (code, url) VALUES (%s, %s) ON CONFLICT (code) DO NOTHING", (alias, url))
    TAKEN.add(alias)
    return [201, {"code": alias}]
`
  const s = byLabel(race(code), 'A1 B A')
  assert.strictEqual(s.diverged.request, 0)
  assert.match(s.diverged.message, /without reaching call #2/)
})

// Why: a part call in a module's top-level code is set-up; recorded as the importing request's call it made correct
// code diverge (the module stays imported, so a replay never repeats it) and added switch points.
test('a part call made while a module is imported is not a request call', () => {
  const code = CHECK_INSERT_CATCH.replace('db = sql("links_db")\n',
    'db = sql("links_db")\nWARM = db.execute("SELECT count(*) FROM links").fetchone()[0]\n')
  const result = race(code)
  assert.ok(result.ok, JSON.stringify(result.error))
  assert.deepStrictEqual(result.schedules.map((s) => s.label), ['A B', 'B A', 'A1 B A', 'B1 A B', 'A1 B1 A B', 'B1 A1 B A'])
  for (const s of result.schedules) {
    assert.strictEqual(s.diverged, null, `${s.label}: ${JSON.stringify(s.diverged)}`)
    assert.ok(s.matches_serial, s.label)
    assert.ok(!s.traces.some((t) => t.hops.some((h) => h.operation === 'SELECT' && h.detail && /count/.test(JSON.stringify(h.detail)))))
  }
})

// Why: every answer carries `counts`, and bad input is refused up front instead of failing inside a schedule.
test('early refusals carry zero counts, and bad input is refused with an error', () => {
  const refused = (extra, requests) => {
    const r = race(CHECK_INSERT_CATCH, { extra, requests })
    assert.strictEqual(r.ok, false)
    assert.deepStrictEqual(r.counts, ZERO_COUNTS)
    assert.deepStrictEqual(r.schedules, [])
    return r.error
  }
  const one = { module: 'app', function: 'create', args: ['sale', 'https://a.example'] }
  assert.match(refused({ max_single: null }), /max_single/)
  assert.match(refused({ max_double: -1 }), /max_double/)
  assert.match(refused({ schedules: [[[5, 1]]] }), /out of range/)
  assert.match(refused({ schedules: [[[0, -2]]] }), /live calls/)
  assert.match(refused({}, Array(27).fill(one)), /at most 26/)
  assert.match(refused({}, [one, one, one]), /explicit `schedules`/)
  const bad = race('def create(alias, url):\n    try:\n        return 1\n    except:\n        return 2\n')
  assert.deepStrictEqual(bad.counts, ZERO_COUNTS)
})
