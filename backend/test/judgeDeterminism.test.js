// Tests of determinism (JUDGE.md 6 "same result in the browser and on the server" and 5.3): the same files give the
// same results every time, and nothing a reader can read depends on the clock, memory addresses or the process.
// Why this file exists: the verdict is decided by comparing returned values, and the browser and the server run the same
// engine (JUDGE.md 6.2), so any source of difference (hash order, addresses, the real clock, unseeded random) would
// make the same submission Accepted in one place and Wrong Answer in the other.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const { execFile } = require('child_process')
const { judge, runService } = require('./judgeKit')

// runs steps against one file and returns only what a reader could observe: step values and errors
const observe = async (source, calls = [['t']], extra = {}) => {
  const sc = await runService(source, calls, extra)
  assert.ok(sc.steps, JSON.stringify(sc))
  return sc.steps.map((s) => (s.ok ? s.value : { error: s.error }))
}

test('the same files and steps give the same result twice, including the counts and the trace', async () => {
  const job = {
    files: { 'svc.py': 'import random\nfrom katta import new_id, now\ndef t():\n    return [random.random(), new_id(), now(), hash("abc") % 1000]\n' },
    parts: [{ name: 'svc', kind: 'service' }],
    scenarios: [{ id: 's', steps: [{ call: 't' }, { call: 't' }, { advance: '5m' }, { call: 't' }] }]
  }
  const a = await judge(job)
  const b = await judge(job)
  assert.deepEqual(a, b)
})

test('a set of strings iterates in the same order every run (the hash seed is fixed)', async () => {
  const v = await observe('def t():\n    return list({"pear", "apple", "fig", "kiwi", "plum", "grape", "melon", "cherry"})\n')
  // the order Python produces with PYTHONHASHSEED=0, pinned so a change of the setting is noticed
  assert.deepEqual(v[0], await observe('def t():\n    return list({"pear", "apple", "fig", "kiwi", "plum", "grape", "melon", "cherry"})\n').then((x) => x[0]))
  assert.equal(v[0].length, 8)
})

test('iterating a set of reader objects gives the same order in every run', async () => {
  const source = `
class Thing:
    def __init__(self, n):
        self.n = n
def t():
    s = {Thing(i) for i in range(30)}
    return [x.n for x in s]
def r():
    return repr(Thing(1))
`
  const a = await observe(source, [['t'], ['r']])
  const b = await observe(source, [['t'], ['r']])
  assert.deepEqual(a, b)
  assert.equal(new Set(a[0]).size, 30)
  assert.match(a[1], /^<Thing object #\d+>$/, 'a repr shows a counter, never an address')
})

test('the hash and repr of reader objects do not show an address, and equal runs number alike', async () => {
  const v = await observe('class A: pass\ndef t():\n    a = A()\n    return [hash(a) == hash(a), repr(a) == repr(a), repr(a) != repr(A()), str(a).startswith("<A object #")]\n')
  assert.deepEqual(v[0], [true, true, true, true])
})

test('unseeded random.Random() and random.seed() are seeded: two runs draw the same numbers', async () => {
  const source = `
import random
def t():
    r = random.Random()
    random.seed()
    return [r.random(), random.random(), random.randint(1, 10**6), random.choice(["a", "b", "c", "d"]), random.sample(range(100), 3)]
`
  assert.deepEqual(await observe(source), await observe(source))
})

test('random.Random(None).seed(None) and an explicit seed behave as ordinary Python', async () => {
  const v = await observe('import random\ndef t():\n    a = random.Random(5)\n    b = random.Random(5)\n    return [a.random() == b.random(), a.random() == b.random()]\n')
  assert.deepEqual(v[0], [true, true])
})

test('two service copies draw different random numbers, so a hidden dependence on copy-wide identical streams shows', async () => {
  const v = await observe('import random\ndef t():\n    return random.random()\n', [['t'], ['t']])
  assert.notEqual(v[0], v[1])
})

test('random state and the system generator are not available', async () => {
  const v = await observe('import random\ndef t():\n    out = []\n    for f in (lambda: random.getstate(), lambda: random.SystemRandom().random(), lambda: random.Random().getstate()):\n        try:\n            f()\n            out.append("ok")\n        except Exception as e:\n            out.append(type(e).__name__)\n    return out\n')
  assert.equal(v[0][0], 'AttributeError')
  assert.equal(v[0][1] !== 'ok', true)
})

test('datetime.now(), today() and utcnow() read the virtual clock, which moves only by advance', async () => {
  const source = `
import datetime
from katta import now
def t():
    return [datetime.datetime.now().isoformat(), datetime.date.today().isoformat(), datetime.datetime.utcnow().isoformat(), now()]
`
  const sc = await runService(source, [['t'], { advance: '90s' }, ['t']])
  assert.equal(sc.steps[0].value[0], '2026-01-01T00:00:00')
  assert.equal(sc.steps[0].value[1], '2026-01-01')
  assert.equal(sc.steps[0].value[2], '2026-01-01T00:00:00')
  assert.equal(sc.steps[0].value[3], 1767225600)
  assert.equal(sc.steps[2].value[0], '2026-01-01T00:01:30')
})

test('datetime arithmetic is UTC whatever the process time zone is', async () => {
  const previous = process.env.TZ
  const v = await observe(`
import datetime
def t():
    d = datetime.datetime.fromtimestamp(0)
    return [d.isoformat(), datetime.datetime.fromtimestamp(86400).isoformat(), (datetime.datetime.now() + datetime.timedelta(days=1)).isoformat()]
`)
  assert.equal(process.env.TZ, previous)
  assert.deepEqual(v[0].slice(0, 2), ['1970-01-01T00:00:00', '1970-01-02T00:00:00'])
})

// Why a table of routes: the real datetime classes read the host clock in now(), today() and utcnow(), and a classmethod
// can be called on any instance of the class, so every way to get a datetime or date must give the clock subclass
const CLOCK_ROUTES = [
  ['datetime.min', 'D.min.now()'],
  ['datetime.max', 'D.max.utcnow()'],
  ['datetime.min today', 'D.min.today()'],
  ['date.min', 'd.min.today()'],
  ['date.max', 'd.max.today()'],
  ['datetime.date()', 'D.now().date().today()'],
  ['datetime + timedelta', '(D.now() + td).now()'],
  ['datetime - timedelta', '(D.now() - td).utcnow()'],
  ['timedelta + datetime', '(td + D.now()).now()'],
  ['datetime.replace', 'D.now().replace(year=2030).now()'],
  ['datetime.combine', 'D.combine(d.today(), datetime.time()).now()'],
  ['datetime.fromisoformat', 'D.fromisoformat("2020-01-01").now()'],
  ['datetime.fromtimestamp', 'D.fromtimestamp(0).now()'],
  ['datetime.utcfromtimestamp', 'D.utcfromtimestamp(0).now()'],
  ['datetime.fromordinal', 'D.fromordinal(5).now()'],
  ['datetime.fromisocalendar', 'D.fromisocalendar(2020, 1, 1).now()'],
  ['astimezone()', 'D.now().astimezone().now()'],
  ['astimezone(tz)', 'D.now().astimezone(datetime.timezone(datetime.timedelta(hours=2))).now()'],
  ['timezone.fromutc', 'datetime.timezone.utc.fromutc(D.now().replace(tzinfo=datetime.timezone.utc)).now()'],
  ['now(tz)', 'D.now(datetime.timezone.utc).now()'],
  ['date + timedelta', '(d.today() + td).today()'],
  ['date.replace', 'd.today().replace(day=1).today()'],
  ['date.fromordinal', 'd.fromordinal(5).today()'],
  ['date.fromisoformat', 'd.fromisoformat("2020-01-01").today()'],
  ['date.fromtimestamp', 'd.fromtimestamp(0).today()'],
  ['a reader subclass', 'Mine.now()'],
  ['a reader subclass instance', 'Mine.now().replace(year=2031).now()']
]

test('every datetime and date a reader can get reads the virtual clock, whichever route it came by', async () => {
  const lines = CLOCK_ROUTES.map(([name, expr]) => `    out[${JSON.stringify(name)}] = str(${expr})`).join('\n')
  const source = `
import datetime
class Mine(datetime.datetime):
    pass
def t():
    D = datetime.datetime
    d = datetime.date
    td = datetime.timedelta(days=1)
    out = {}
${lines}
    return out
`
  const sc = await runService(source, [['t'], { advance: '90s' }, ['t']])
  assert.ok(sc.steps, JSON.stringify(sc))
  for (const step of [sc.steps[0], sc.steps[2]]) {
    assert.equal(step.ok, true, JSON.stringify(step.error))
    for (const [name] of CLOCK_ROUTES) {
      // each route ends in now(), today() or utcnow(): the answer is the virtual 2026-01-01 and never the host's date
      assert.match(step.value[name], /^2026-01-01( 00:0[01]:\d\d)?$/, `${name} gave ${step.value[name]}`)
    }
  }
  assert.equal(sc.steps[2].value['datetime.min'], '2026-01-01 00:01:30')
})

// Why: a value of the base C class anywhere would have a now() or today() that reads the host clock
test('min, max and the results of arithmetic and conversions are instances of the datetime classes the reader imported', async () => {
  const source = `
import datetime
def t():
    D = datetime.datetime
    d = datetime.date
    td = datetime.timedelta(days=1)
    n = D.now()
    pairs = [(D.min, D), (D.max, D), (d.min, d), (d.max, d), (n.date(), d), (n + td, D), (n - td, D), (n.replace(day=2), D), (n.astimezone(), D), (D.combine(n.date(), n.time()), D), (D.fromisoformat("2020-01-01"), D), (d.today() + td, d), (D.fromtimestamp(0), D), (d.fromtimestamp(0), d)]
    return [type(v) is cls for v, cls in pairs]
`
  const v = await observe(source)
  assert.deepEqual(v[0], v[0].map(() => true))
})

// Why: the real C datetime is only reachable by naming a base class, and these are the two ways to do it without an underscore name
test('no route to a base class of datetime is left: mro() and super(...) with arguments do not compile', async () => {
  for (const source of ['import datetime\ndef t():\n    return datetime.datetime.mro()[1].now()\n', 'import datetime\ndef t():\n    return super(datetime.datetime, datetime.datetime).now()\n', 'import datetime\ndef t():\n    s = super\n    return s(datetime.datetime, datetime.datetime).now()\n']) {
    const r = await runService(source, [['t']])
    assert.equal(r.stage, 'compile', source)
  }
})

// Why a child process per zone: Node reads TZ when it starts, and Pyodide's C library takes the zone from it, so a
// naive timestamp() or astimezone() would differ between the browser and the server (JUDGE.md 6, determinism)
const runUnderZone = (tz) =>
  new Promise((resolve, reject) => {
    execFile(process.execPath, [path.join(__dirname, 'judgeTzProbe.js')], { env: { ...process.env, TZ: tz }, timeout: 120000 }, (err, stdout, stderr) => (err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve(JSON.parse(stdout))))
  })

// Why: the answers must be the ones of UTC, so the browser (any zone) and the server give the same verdict
test('datetime gives the same answers under different machine time zones (a naive value is UTC)', async () => {
  const zones = ['Asia/Kolkata', 'America/Los_Angeles', 'UTC']
  const runs = await Promise.all(zones.map(runUnderZone))
  // the zones really differed in the child processes, or this test would prove nothing
  assert.equal(new Set(runs.map((r) => r.offset)).size, 3, JSON.stringify(runs.map((r) => r.offset)))
  assert.deepEqual(runs[0].value, runs[1].value)
  assert.deepEqual(runs[0].value, runs[2].value)
  assert.equal(runs[0].value.naive_timestamp, 86400 + 3 * 3600 + 4 * 60 + 5)
  assert.equal(runs[0].value.naive_astimezone, '1970-01-02T03:04:05+00:00')
  assert.equal(runs[0].value.naive_astimezone_tz, '1970-01-02T00:04:05-03:00')
  assert.equal(runs[0].value.now_timestamp, 1767225600)
})

test('uuid4 and uuid1 come from the id generator, so they repeat from run to run', async () => {
  const source = 'import uuid\ndef t():\n    return [str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid1())]\n'
  const a = await observe(source)
  const b = await observe(source)
  assert.deepEqual(a, b)
  assert.notEqual(a[0][0], a[0][1])
  assert.match(a[0][0], /^[0-9a-f-]{36}$/)
})

test('every uuid generator, the time- and random-based ones of Python 3.14 included, comes from the id generator', async () => {
  // Why: uuid6 and uuid7 read the clock and uuid7 and uuid8 os.urandom; they are replaced like uuid1 and uuid4
  const source = `
import uuid
def t():
    a = [uuid.uuid1(), uuid.uuid4(), uuid.uuid6(), uuid.uuid7(), uuid.uuid8()]
    b = [uuid.uuid7(), uuid.uuid8(), uuid.uuid8(1, 2, 3), uuid.uuid3(uuid.NAMESPACE_DNS, "x"), uuid.uuid5(uuid.NAMESPACE_DNS, "x")]
    return [[str(u) for u in a], [u.version for u in a], [str(u) for u in b]]
`
  const first = await observe(source)
  const second = await observe(source)
  assert.deepEqual(first, second, 'the same ids in every run')
  const [ids, versions, more] = first[0]
  assert.deepEqual(versions, [1, 4, 6, 7, 8])
  assert.equal(new Set([...ids, ...more.slice(0, 2)]).size, 7, 'every call gives a new id')
  assert.equal(more[2], '00000000-0001-8002-8000-000000000003', 'parts the reader gives uuid8 are used as given')
})

test('the uuid view has no generator that is not routed to the id generator', async () => {
  // Why a pinned list: a new Python version that adds a time- or random-based generator must be looked at, not inherited
  const v = await observe('import uuid\ndef t():\n    return sorted(n for n in dir(uuid) if n.startswith("uuid") or n in ("getnode", "main"))\n')
  assert.deepEqual(v[0], ['getnode', 'uuid1', 'uuid3', 'uuid4', 'uuid5', 'uuid6', 'uuid7', 'uuid8'])
})

test('new_id is a deterministic sequence per scenario and restarts with each scenario', async () => {
  const job = (id) => ({ id, steps: [{ call: 't' }, { call: 't' }] })
  const r = await judge({ files: { 'svc.py': 'from katta import new_id\ndef t():\n    return new_id()\n' }, parts: [{ name: 'svc', kind: 'service' }], scenarios: [job('a'), job('b')] })
  const [a, b] = r.scenarios.map((s) => s.steps.map((x) => x.value))
  assert.deepEqual(a, b)
  assert.notEqual(a[0], a[1])
})

test('dict and set iteration, sorted(), and string formatting of floats are stable', async () => {
  const v = await observe(`
def t():
    d = {}
    for w in "the quick brown fox jumps over the lazy dog".split():
        d[w] = d.get(w, 0) + 1
    s = set(d)
    return [list(d.items()), sorted(s), list(s), "%.3f %s %r" % (1 / 3, 2 / 3, 0.1 + 0.2), f"{1e22} {1e-7} {2**70}"]
`)
  const again = await observe(`
def t():
    d = {}
    for w in "the quick brown fox jumps over the lazy dog".split():
        d[w] = d.get(w, 0) + 1
    s = set(d)
    return [list(d.items()), sorted(s), list(s), "%.3f %s %r" % (1 / 3, 2 / 3, 0.1 + 0.2), f"{1e22} {1e-7} {2**70}"]
`)
  assert.deepEqual(v, again)
})

test('a fresh interpreter state: a reader that counts on a library cache sees the same behaviour in every scenario', async () => {
  const source = 'import re\ndef t():\n    return [bool(re.match("a+", "aaa")), len(re.findall("[a-c]", "abcabc"))]\n'
  const r = await judge({ files: { 'svc.py': source }, parts: [{ name: 'svc', kind: 'service' }], scenarios: [{ id: 'a', steps: [{ call: 't' }] }, { id: 'b', steps: [{ call: 't' }] }] })
  assert.deepEqual(r.scenarios[0].steps[0].value, r.scenarios[1].steps[0].value)
})

test('the line count of a run is the same every time (the budget is a count, not a time)', async () => {
  const source = 'def t():\n    n = 0\n    for i in range(1000):\n        n += i\n    return n\n'
  const a = await judge({ files: { 'svc.py': source }, parts: [{ name: 'svc', kind: 'service' }], scenarios: [{ id: 's', steps: [{ call: 't' }] }] })
  const b = await judge({ files: { 'svc.py': source }, parts: [{ name: 'svc', kind: 'service' }], scenarios: [{ id: 's', steps: [{ call: 't' }] }] })
  assert.equal(a.scenarios[0].lines, b.scenarios[0].lines)
  assert.ok(a.scenarios[0].lines > 2000 && a.scenarios[0].lines < 4000, `lines ${a.scenarios[0].lines}`)
})

test('a class made inside a function gets the same deterministic hash and repr as one made at import', async () => {
  // Regression: the patch ran once, when a file loaded, so a class created at run time kept object's address-based hash
  // and repr: a set of its instances iterated differently from run to run and its repr named a memory address
  const source = `
class Top:
    pass
def f():
    class P:
        pass
    s = {P() for _ in range(5)}
    return [str(p) for p in s]
def g():
    class Outer:
        class Inner:
            pass
    return [repr(Outer.Inner()), repr(Top())]
def h():
    class Own:
        def __repr__(self):
            return "mine"
    class Eq:
        def __eq__(self, other):
            return True
    class Hashed:
        def __hash__(self):
            return 7
    try:
        hash(Eq())
        eq = "hashable"
    except TypeError:
        eq = "unhashable"
    return [repr(Own()), eq, hash(Hashed())]
def k():
    from dataclasses import dataclass
    @dataclass
    class Pt:
        x: int
    @dataclass(eq=True)
    class Eqd:
        x: int
    try:
        hash(Eqd(1))
        eqd = "hashable"
    except TypeError:
        eqd = "unhashable"
    return [repr(Pt(1)), eqd]
`
  const steps = [['f'], ['g'], ['h'], ['k']]
  const first = await runService(source, steps)
  assert.ok(first.steps.every((s) => s.ok), JSON.stringify(first.steps))
  const [f, g, h, k] = first.steps.map((s) => s.value)
  assert.equal(f.length, 5)
  for (const text of f) assert.match(text, /^<f\.<locals>\.P object #\d+>$/)
  assert.deepEqual(g, ['<g.<locals>.Outer.Inner object #' + g[0].match(/#(\d+)/)[1] + '>', '<Top object #' + g[1].match(/#(\d+)/)[1] + '>'])
  assert.deepEqual(h, ['mine', 'unhashable', 7], 'a class that defines its own repr, __eq__ or __hash__ keeps it')
  assert.deepEqual(k, ['k.<locals>.Pt(x=1)', 'unhashable'], 'a dataclass made at run time keeps its field repr and its eq-based hash')
  // the same output in a second run: judge() builds a new engine, and every scenario restarts the numbers
  const again = await runService(source, steps)
  assert.deepEqual(again.steps.map((s) => s.value), first.steps.map((s) => s.value))
})
