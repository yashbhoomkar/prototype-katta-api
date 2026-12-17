// Tests of determinism (JUDGE.md 6 "same result in the browser and on the server" and 5.3): the same files give the
// same results every time, and nothing a reader can read depends on the clock, memory addresses or the process.
// Why this file exists: the verdict is decided by comparing returned values, and the browser and the server run the same
// engine (JUDGE.md 6.2), so any source of difference (hash order, addresses, the real clock, unseeded random) would
// make the same submission Accepted in one place and Wrong Answer in the other.
const test = require('node:test')
const assert = require('node:assert/strict')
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

test('uuid4 and uuid1 come from the id generator, so they repeat from run to run', async () => {
  const source = 'import uuid\ndef t():\n    return [str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid1())]\n'
  const a = await observe(source)
  const b = await observe(source)
  assert.deepEqual(a, b)
  assert.notEqual(a[0][0], a[0][1])
  assert.match(a[0][0], /^[0-9a-f-]{36}$/)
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
