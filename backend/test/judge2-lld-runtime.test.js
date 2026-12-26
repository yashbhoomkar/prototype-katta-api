// tests: the LLD runtime's basics (plan phase L3): the clock, seeded randomness, the trace, and determinism.
// One Pyodide is loaded for the whole file (the runtime is cached per process); each test runs fresh worlds in it.
const { test, before } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { runOne, getPythonRuntime } = require('./judge2LldKit')
const { RUNTIME_DIR, RUNTIME_FILES, FOREIGN_FILES } = require('../judge2/lld/runtime/files')
const { getPythonRuntime: again } = require('../judge2/lld/env/pyodideNode')

let rt
before(async () => { rt = await getPythonRuntime() })

// Why: the browser bundle is built from the same list, so a .py file missing from it would work on the server
// (it reads the disk) and silently break in the browser.
test('the runtime file list matches the .py files on disk', () => {
  const onDisk = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) { if (entry.name !== '__pycache__') walk(full) } else if (entry.name.endsWith('.py')) onDisk.push(path.relative(RUNTIME_DIR, full))
    }
  }
  walk(path.join(RUNTIME_DIR, 'katta'))
  assert.deepStrictEqual([...onDisk].sort(), [...RUNTIME_FILES, ...FOREIGN_FILES].sort())
  // Why: whoever writes Python must not download what only compiled programs need
  assert.deepStrictEqual(RUNTIME_FILES.filter((f) => f.startsWith('katta/foreign/')), [])
})

// Why: loading Pyodide takes seconds; a second caller must get the same loaded runtime, not start another load.
test('Pyodide is loaded once per process', async () => {
  assert.strictEqual(await again(), rt)
})

// Why: string hashing is randomised per process unless pinned, and set order of strings would then differ between
// runs (and between browser and server) even with the same seed.
test('string hashing is pinned so set order cannot vary between runs', () => {
  assert.strictEqual(rt.evalTrusted('import sys\nsys.flags.hash_randomization'), 0)
})

const DRAWS = `
import json, random, uuid, secrets, time
from datetime import datetime
def handle():
    return {
        'uuid': str(uuid.uuid4()), 'token': secrets.token_hex(8), 'r': random.random(), 'pick': random.choice(['a', 'b', 'c', 'd']),
        'now': datetime.now().isoformat(), 't': time.time(), 'set': list({'alpha', 'beta', 'gamma', 'delta'}),
    }
`

// Why: the whole judge depends on "same seed, same trace" (traces are compared between browser and server).
test('same seed gives identical traces and draws; a different seed gives different ones', async () => {
  const a = await runOne(DRAWS, 'handle', { seed: 42 })
  const b = await runOne(DRAWS, 'handle', { seed: 42 })
  const c = await runOne(DRAWS, 'handle', { seed: 43 })
  assert.strictEqual(a.trace.error, null)
  assert.strictEqual(JSON.stringify(a.result), JSON.stringify(b.result))
  assert.notStrictEqual(a.trace.response.uuid, c.trace.response.uuid)
  assert.notStrictEqual(a.trace.response.token, c.trace.response.token)
  assert.notStrictEqual(a.trace.response.r, c.trace.response.r)
})

// Why: a seeded uuid4 must still be a valid version-4 uuid, or code that parses or validates ids would fail
// only in the judge.
test('seeded uuid4 is a valid version 4 uuid and successive calls differ', async () => {
  const { trace } = await runOne(`
import uuid
def handle():
    a, b = uuid.uuid4(), uuid.uuid4()
    return {'a': str(a), 'b': str(b), 'va': a.version, 'vb': b.version}
`)
  assert.strictEqual(trace.response.va, 4)
  assert.strictEqual(trace.response.vb, 4)
  assert.notStrictEqual(trace.response.a, trace.response.b)
  assert.match(trace.response.a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
})

// Why: reader code that builds its own `random.Random()` with no seed would otherwise read the operating system's
// entropy and break repeatability.
test('random.Random() without a seed is seeded from the world', async () => {
  const code = 'import random\ndef handle():\n    return random.Random().random()\n'
  const a = await runOne(code, 'handle', { seed: 5 })
  const b = await runOne(code, 'handle', { seed: 5 })
  const c = await runOne(code, 'handle', { seed: 6 })
  assert.strictEqual(a.trace.response, b.trace.response)
  assert.notStrictEqual(a.trace.response, c.trace.response)
})

// Why: the clock must stand still unless the runtime moves it, or two identical requests would see different times.
test('simulated time does not move by itself, only when the runtime advances it', async () => {
  const code = `
import time
from datetime import datetime
def handle():
    a = time.time()
    total = 0
    for i in range(1000):
        total += i
    b = time.time()
    return {'same': a == b, 't': a, 'mono': time.monotonic(), 'iso': datetime.now().isoformat()}
`
  const runtime = await getPythonRuntime()
  const out = runtime.runInWorld({ seed: 1, files: { 'app.py': code }, calls: [
    { module: 'app', function: 'handle' },
    { module: 'app', function: 'handle' },
    { module: 'app', function: 'handle', advance_ms: 2500 },
  ] })
  const [r1, r2, r3] = out.traces.map((t) => t.response)
  assert.strictEqual(r1.same, true)
  assert.deepStrictEqual(r1, r2) // two requests with no advance in between see the same instant
  assert.strictEqual(r3.t - r1.t, 2.5)
  assert.strictEqual(r1.iso, '2026-01-01T00:00:00')
  assert.strictEqual(r3.iso, '2026-01-01T00:00:02.500000')
  assert.strictEqual(out.clock_ms, 2500)
})

// Why: `time.sleep` is the one clock-moving call a reader can make; it must cost simulated time only (no real wait)
// and must be capped so one call cannot push every later timeout past its deadline.
test('time.sleep advances the simulated clock by exactly that much and is capped', async () => {
  const { trace, result } = await runOne(`
import time
def handle():
    t0 = time.monotonic()
    time.sleep(1.5)
    return time.monotonic() - t0
`)
  assert.strictEqual(trace.response, 1.5)
  assert.strictEqual(result.clock_ms, 1500)
  const big = await runOne('import time\ndef handle():\n    time.sleep(3600)\n')
  assert.strictEqual(big.trace.error.kind, 'ValueError')
})

// Why: the clock's own rules (integers, never backwards) are what keep hop times in a trace meaningful.
test('Clock accepts only whole non-negative milliseconds and never goes backwards', () => {
  const out = rt.evalTrusted(`
from katta.clock import Clock
c = Clock()
c.advance(10)
errors = []
for bad in (1.5, -1, True, '3'):
    try:
        c.advance(bad)
    except (TypeError, ValueError) as e:
        errors.append(type(e).__name__)
try:
    c.advance_to(5)
except ValueError:
    errors.append('back')
{'now': c.now_ms, 'errors': errors}
`)
  assert.strictEqual(out.now, 10)
  assert.deepStrictEqual(out.errors, ['TypeError', 'ValueError', 'TypeError', 'TypeError', 'back'])
})

// Why: this is the reason streams are named: adding one draw in one place must not shift another place's numbers.
test('named random streams are independent of each other', () => {
  const out = rt.evalTrusted(`
from katta.rand import Rand
plain = Rand(7)
a_only = [plain.stream('a').random() for _ in range(3)]
busy = Rand(7)
busy.stream('b').random(); busy.stream('b').random(); busy.uuid4()
a_after_b = [busy.stream('a').random() for _ in range(3)]
other = [Rand(8).stream('a').random() for _ in range(3)]
{'same': a_only == a_after_b, 'differs_by_seed': a_only != other,
 'streams_differ': Rand(7).stream('a').random() != Rand(7).stream('b').random()}
`)
  assert.deepStrictEqual(out, { same: true, differs_by_seed: true, streams_differ: true })
})

// Why: uuid4 and tokens draw from their own streams, so a handler that generates one more token must not change
// the ids another part generates.
test('uuid and token draws do not shift the general random stream', () => {
  const out = rt.evalTrusted(`
from katta.rand import Rand
a = Rand(3); b = Rand(3)
b.uuid4(); b.token_hex(16); b.token_urlsafe(8)
{'same': a.stream('random').random() == b.stream('random').random(),
 'hex_len': len(Rand(3).token_hex(5)), 'urlsafe_pad': '=' in Rand(3).token_urlsafe(5)}
`)
  assert.deepStrictEqual(out, { same: true, hex_len: 10, urlsafe_pad: false })
})

// Why: the trace is what the meter, the result screen and the browser/server parity check read; its shape is fixed
// by plan section 3, so a test pins it.
test('the trace has the planned shape: hops, response, and the source lines that ran', async () => {
  const { trace } = await runOne(`import json

def helper(x):
    return x * 2

def handle():
    value = helper(21)
    if value > 100:
        return {'big': True}
    return {'value': value}
`)
  assert.strictEqual(trace.error, null)
  assert.deepStrictEqual(trace.response, { value: 42 })
  assert.deepStrictEqual(trace.lines, [['app.py', 7], ['app.py', 4], ['app.py', 8], ['app.py', 10]]) // line 9 never ran
  assert.strictEqual(trace.hops.length, 1)
  assert.deepStrictEqual(Object.keys(trace.hops[0]).sort(), ['copy', 'end_ms', 'operation', 'outcome', 'part', 'start_ms'])
  assert.deepStrictEqual({ ...trace.hops[0] }, { part: 'app', copy: 1, operation: 'handle', outcome: 'ok', start_ms: 0, end_ms: 0 })
  assert.strictEqual(trace.statements, 4)
  assert.strictEqual(JSON.stringify(JSON.parse(JSON.stringify(trace))), JSON.stringify(trace)) // plain JSON only
})

// Why: module loading is set-up, not part of a request; its lines must not appear as "run" in request traces, or
// two identical requests would have different traces.
test('lines run while importing a module are not part of a request trace', async () => {
  const runtime = await getPythonRuntime()
  const out = runtime.runInWorld({ seed: 1, files: { 'app.py': 'X = 1\nY = 2\ndef handle():\n    return X\n' }, calls: [
    { module: 'app', function: 'handle' }, { module: 'app', function: 'handle' }] })
  assert.deepStrictEqual(out.traces[0].lines, [['app.py', 4]])
  assert.deepStrictEqual(out.traces[1].lines, [['app.py', 4]])
})

// Why: a failed request must say which of the reader's lines raised ("line 14 of link_server.py"), and must not
// stop the world: the next request still runs.
test('an error in the reader code is reported with file and line, and the world keeps going', async () => {
  const runtime = await getPythonRuntime()
  const code = 'def boom():\n    data = {}\n    return data["missing"]\n\ndef ok():\n    return 1\n'
  const out = runtime.runInWorld({ seed: 1, files: { 'app.py': code }, calls: [
    { module: 'app', function: 'boom' }, { module: 'app', function: 'ok' }] })
  assert.deepStrictEqual(out.traces[0].error, { kind: 'KeyError', message: "'missing'", file: 'app.py', line: 3 })
  assert.strictEqual(out.traces[0].hops[0].outcome, 'KeyError')
  assert.strictEqual(out.traces[1].response, 1)
})

// Why: print is useful to readers while debugging, but must not reach the host's stdout or grow without bound.
test('print is captured into the trace and capped', async () => {
  const { trace } = await runOne(`
def handle():
    print('hello', 3)
    for i in range(500):
        print(i)
    return 1
`)
  assert.strictEqual(trace.logs[0], 'hello 3')
  assert.strictEqual(trace.logs.length, 200)
})

// Why: requests in one world must not see each other's captured output.
test('captured output is per request', async () => {
  const runtime = await getPythonRuntime()
  const out = runtime.runInWorld({ seed: 1, files: { 'app.py': 'def a():\n    print("one")\n\ndef b():\n    print("two")\n' }, calls: [
    { module: 'app', function: 'a' }, { module: 'app', function: 'b' }] })
  assert.deepStrictEqual(out.traces.map((t) => t.logs), [['one'], ['two']])
})

// Why: a reader's own files import each other; the sandbox's import must serve them (and only them) by name.
test('reader files can import each other, including packages', async () => {
  const runtime = await getPythonRuntime()
  const out = runtime.runInWorld({ seed: 1, files: {
    'app.py': 'from lib.util import double\nimport helpers\ndef handle():\n    return [double(2), helpers.TRIPLE]\n',
    'lib/util.py': 'def double(x):\n    return x * 2\n',
    'helpers.py': 'TRIPLE = 3\n',
  }, calls: [{ module: 'app', function: 'handle' }] })
  assert.deepStrictEqual(out.traces[0].response, [4, 3])
})

// Why: calls, args and kwargs cross from JS as JSON; this pins that they arrive intact and in order.
test('calls pass args and kwargs, and an unknown function is a clear error', async () => {
  const ok = await runOne('def handle(a, b=2, *, c=3):\n    return [a, b, c]\n', 'handle', { args: [1], kwargs: { c: 9 } })
  assert.deepStrictEqual(ok.trace.response, [1, 2, 9])
  const missing = await runOne('def handle():\n    return 1\n', 'nope')
  assert.strictEqual(missing.trace.error.kind, 'SandboxViolation')
  assert.match(missing.trace.error.message, /no function 'nope'/)
})
