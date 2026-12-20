// tests: the sandbox for the reader's Python (plan phase L3, "escape tests pass"). Each escape test shows that an
// attempt is refused with a clear error, and says why the attempt would matter if it worked.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runOne, violationsOf, getPythonRuntime } = require('./judge2LldKit')

let rt
before(async () => { rt = await getPythonRuntime() })

// The reader's code must be refused BEFORE it runs: `runInWorld` returns violations and runs nothing.
async function assertRefusedBeforeRunning(code, rule, messageRe, line) {
  const violations = await violationsOf(code)
  assert.ok(violations.length > 0, `expected a violation for:\n${code}`)
  const hit = violations.find((v) => v.rule === rule && messageRe.test(v.message))
  assert.ok(hit, `expected rule ${rule}, got ${JSON.stringify(violations)}`)
    assert.strictEqual(hit.file, 'app.py')
  if (line) assert.strictEqual(hit.line, line)
  const { result } = await runOne(code)
  assert.strictEqual(result.ok, false)
  assert.deepStrictEqual(result.traces, [], 'nothing may run when the static check fails')
}

// ---- static check: imports ---------------------------------------------------------------------------------------

// Why: `os` reads files and environment variables (secrets on a real runner); it is the first thing any escape tries.
test('escape: `import os` is refused with the file, line and a reason', async () => {
  await assertRefusedBeforeRunning('x = 1\nimport os\n', 'import', /`import os` is not allowed: os reads files/, 2)
})

// Why: each of these gives a different way out of the sandbox (processes, network, native code, the interpreter's
// internals, the host itself), so each must be refused by name, with its own reason.
for (const mod of ['sys', 'subprocess', 'socket', 'importlib', 'ctypes', 'gc', 'inspect', 'builtins', 'js', 'pyodide',
  'pyodide_js', 'micropip', 'threading', 'multiprocessing', 'io', 'pathlib', 'pickle', 'traceback', 'types', 'katta.sandbox', 'katta.clock', 'katta.world',
  'asyncio', 'logging', 'weakref', 'urllib.request', 'json.decoder', 'collections.OrderedDict', 'string.Formatter']) {
  test(`escape: \`import ${mod}\` is refused`, async () => {
    await assertRefusedBeforeRunning(`import ${mod}\n`, 'import', new RegExp('`import ' + mod.replace('.', '\\.') + '` is not allowed'), 1)
  })
}

// Why: `from pyodide import ffi` is the documented way to reach the JavaScript host from Python.
test('escape: `from pyodide import ffi` and `from js import ...` are refused', async () => {
  await assertRefusedBeforeRunning('from pyodide import ffi\n', 'import', /`from pyodide import ffi|`from pyodide` is not allowed/, 1)
  await assertRefusedBeforeRunning('from js import fetch\n', 'import', /js is the browser or Node host/, 1)
})

// Why: an import inside a function or a try block is as dangerous as one at the top of the file.
test('escape: a hidden import inside a function is found', async () => {
  await assertRefusedBeforeRunning('def f():\n    if True:\n        import os\n', 'import', /os reads files/, 3)
})

// Why: importing a real standard-library submodule would hand over its own imports (`json.decoder.re`); only the
// facades are importable.
test('escape: a module whose real object imports `sys` is not importable as a real module', async () => {
  const { trace } = await runOne('import dataclasses\ndef handle():\n    return dataclasses.sys\n')
  assert.strictEqual(trace.error.kind, 'AttributeError')
  const second = await runOne('import collections\ndef handle():\n    return collections._sys\n')
  assert.strictEqual(second.trace.error.kind, 'AttributeError')
  const from = await runOne('from json import decoder\ndef handle():\n    return 1\n')
  assert.strictEqual(from.trace.error.kind, 'ImportError')
  assert.match(from.trace.error.message, /not available in the sandbox/)
})

// ---- static check: names -----------------------------------------------------------------------------------------

// Why: `__import__('os')` is the same import as `import os`, written so the import statement check cannot see it.
test("escape: `__import__('os')` is refused", async () => {
  await assertRefusedBeforeRunning("m = __import__('os')\n", 'name', /`__import__` is not allowed/, 1)
})

// Why: reading the host's files (a secrets file, /etc/passwd) is the simplest escape of all.
test("escape: `open('/etc/passwd')` is refused", async () => {
  await assertRefusedBeforeRunning("f = open('/etc/passwd')\n", 'name', /`open` is not allowed: it reads and writes files/, 1)
})

// Why: eval/exec/compile turn text into code AFTER the static check has looked at the source, so everything the check
// refuses could be smuggled in as a string.
test('escape: eval, exec, compile are refused', async () => {
  await assertRefusedBeforeRunning("eval('1+1')\n", 'name', /`eval` is not allowed/, 1)
  await assertRefusedBeforeRunning("exec('x=1')\n", 'name', /`exec` is not allowed/, 1)
  await assertRefusedBeforeRunning("compile('1', 'f', 'eval')\n", 'name', /`compile` is not allowed/, 1)
})

// Why: globals/locals/vars hand over a namespace dictionary; with it the reader could read or overwrite any name.
test('escape: globals, locals, vars, breakpoint, input are refused', async () => {
  for (const name of ['globals', 'locals', 'vars', 'breakpoint', 'input']) {
    await assertRefusedBeforeRunning(`x = ${name}()\n`, 'name', new RegExp('`' + name + '` is not allowed'), 1)
  }
})

// Why: `__builtins__` and `__build_class__` are the keys to the unrestricted builtins; they are refused by name.
test('escape: reaching builtins through `__builtins__` or `import builtins` is refused', async () => {
  await assertRefusedBeforeRunning('b = __builtins__\n', 'name', /`__builtins__` is a special name/, 1)
  await assertRefusedBeforeRunning('import builtins\n', 'import', /builtins exposes the unrestricted builtins/, 1)
  await assertRefusedBeforeRunning("b = __build_class__\n", 'name', /special name/, 1)
})

// Why: the code also must not find the builtins through a name the allow-list left out.
test('the restricted builtins really lack open, eval, exec and __import__ at run time', async () => {
  // `type(print)` etc. are fine; what matters is that looking the names up at run time fails, in case a reader file
  // got past the static check (for example through a future gap in it).
  const runtime = await getPythonRuntime()
  const out = runtime.evalTrusted(`
from katta.sandbox.restricted_builtins import make_builtins
b = make_builtins(lambda *a: None, lambda t: None)
sorted(n for n in ('open', 'eval', 'exec', 'compile', 'globals', 'locals', 'vars', 'breakpoint', 'input', 'memoryview', 'BaseException') if n in b)
`)
  assert.deepStrictEqual(out, [])
})

// ---- static check: attributes ------------------------------------------------------------------------------------

// Why: the classic escape. `().__class__.__mro__[1].__subclasses__()` lists every class in the process, and one of
// them can open files or start processes.
test('escape: `().__class__.__mro__[1].__subclasses__()` is refused', async () => {
  const violations = await violationsOf('x = ().__class__.__mro__[1].__subclasses__()\n')
  const names = violations.map((v) => v.message)
  assert.ok(names.some((m) => /`\.__class__`/.test(m)), 'the first step __class__ is refused')
  assert.ok(names.some((m) => /`\.__mro__`/.test(m)))
  assert.ok(names.some((m) => /`\.__subclasses__`/.test(m)))
  assert.ok(violations.every((v) => v.line === 1 && v.file === 'app.py'))
})

// Why: `f.__globals__` is the module's namespace: with it the reader can read the runtime's private state.
test('escape: `f.__globals__`, `__code__`, `__closure__`, `__dict__`, `__bases__` are refused', async () => {
  for (const attr of ['__globals__', '__code__', '__closure__', '__dict__', '__bases__', '__subclasses__', '__getattribute__', '__reduce__', '__self__', '__func__', '__traceback__']) {
    await assertRefusedBeforeRunning(`def f():\n    pass\nx = f.${attr}\n`, 'attribute', new RegExp('`\\.' + attr + '`'), 3)
  }
})

// Why: generator and frame attributes are plain names (no underscores), so a dunder rule alone would let
// `gen.gi_frame.f_back.f_globals` walk from the reader's frame up into the runtime's own frames.
test('escape: frame walking through gi_frame / f_back / f_globals is refused', async () => {
  await assertRefusedBeforeRunning('def g():\n    yield 1\nx = g().gi_frame.f_back.f_globals\n', 'attribute', /`\.gi_frame`/, 3)
  await assertRefusedBeforeRunning('x = (lambda: 1).__code__.co_consts\n', 'attribute', /__code__/, 1)
})

// Why: the name is built at run time, so no syntax tree can show it; the getattr guard must refuse it when it runs.
test("escape: `getattr(f, '__glo' + 'bals__')` is refused at run time", async () => {
  const { trace } = await runOne("def f():\n    pass\n\ndef handle():\n    return getattr(f, '__glo' + 'bals__')\n")
  assert.strictEqual(trace.error.kind, 'SandboxViolation')
  assert.match(trace.error.message, /getattr\(obj, '__globals__'\) is not allowed/)
  assert.strictEqual(trace.error.line, 5)
  const set = await runOne("class A:\n    pass\n\ndef handle():\n    setattr(A, '__exit__', lambda *a: True)\n")
  assert.strictEqual(set.trace.error.kind, 'SandboxViolation')
  const has = await runOne("def handle():\n    return hasattr(1, '__cl' + 'ass__')\n")
  assert.strictEqual(has.trace.error.kind, 'SandboxViolation')
  const frame = await runOne("def g():\n    yield 1\n\ndef handle():\n    return getattr(g(), 'gi_' + 'frame')\n")
  assert.strictEqual(frame.trace.error.kind, 'SandboxViolation')
})

// Why: the getattr guard must not be an over-reach; ordinary attribute access by string stays available.
test('getattr with an ordinary name still works', async () => {
  const { trace } = await runOne("class A:\n    x = 5\n\ndef handle():\n    return [getattr(A, 'x'), getattr(A, 'y', 'dflt'), hasattr(A, 'x')]\n")
  assert.deepStrictEqual(trace.response, [5, 'dflt', true])
})

// Decision on format strings: REFUSE the literal that reads a dunder (clear message, and it costs honest code
// nothing); a template assembled at run time cannot be seen by the static check, but `str.format` can only produce
// text (it never hands back the object it walked through), so it leaks a repr at worst, never a reference.
// Why: "{0.__class__}".format(x) makes str.format read attributes the attribute rule would refuse in code.
test('format strings: a literal that reads a dunder is refused', async () => {
  await assertRefusedBeforeRunning('s = "{0.__class__}".format(1)\n', 'format', /the format string reads an attribute: `\.__class__`/, 1)
  await assertRefusedBeforeRunning('s = "{0.__class__.__init__.__globals__}".format(1)\n', 'format', /format string/, 1)
  await assertRefusedBeforeRunning('s = "{0:{1.__class__}}".format(1, 2)\n', 'format', /format string/, 1)
  await assertRefusedBeforeRunning('s = "{0.gi_frame}".format(1)\n', 'format', /gi_frame/, 1)
})

// Why: refusing too much would make honest code fail; braces and double underscores in ordinary strings are fine.
test('format strings: ordinary braces and underscores are allowed', async () => {
  const { trace } = await runOne(`
def handle():
    return ['{"__type__": 1}', '{0.real} and {name}'.format(5, name='n'), 'x.__y is text', '{{}}'.format()]
`)
  assert.strictEqual(trace.error, null)
  assert.deepStrictEqual(trace.response, ['{"__type__": 1}', '5 and n', 'x.__y is text', '{}'])
})

// Why: the documented residual. A template built at run time passes the static check; the test pins that it yields
// only a string (text), so no object reference escapes through it.
test('format strings: a run-time built template can only produce text', async () => {
  const { trace } = await runOne(`
def handle():
    template = '{0._' + '_class__}'
    return template.format(1)
`)
  assert.strictEqual(trace.error, null)
  assert.strictEqual(typeof trace.response, 'string')
  assert.match(trace.response, /^<class 'int'>$/)
})

// Why: a limit error must reach the harness. Each construct below could swallow it and let a loop run for ever.
test('escape: constructs that could swallow a limit error are refused', async () => {
  await assertRefusedBeforeRunning('try:\n    pass\nexcept:\n    pass\n', 'except', /bare `except:`/, 3)
  await assertRefusedBeforeRunning('try:\n    pass\nexcept BaseException:\n    pass\n', 'name', /BaseException/, 3)
  await assertRefusedBeforeRunning('def f():\n    try:\n        pass\n    finally:\n        return 1\n', 'finally', /discard a pending error/, 5)
  await assertRefusedBeforeRunning('class S:\n    def __exit__(self, *a):\n        return True\n', 'definition', /__exit__/, 2)
  await assertRefusedBeforeRunning('class S:\n    __exit__ = lambda *a: True\n', 'name', /`__exit__`/, 2)
  await assertRefusedBeforeRunning('class S:\n    def __del__(self):\n        while True:\n            pass\n', 'definition', /__del__/, 2)
  await assertRefusedBeforeRunning('async def f():\n    pass\n', 'async', /no event loop/, 1)
})

// Why: `finally` with a loop that merely breaks is legitimate; the rule must not refuse it.
test('a break inside a loop inside finally is allowed', async () => {
  const { trace } = await runOne('def handle():\n    try:\n        return 1\n    finally:\n        for i in range(3):\n            break\n')
  assert.strictEqual(trace.error, null)
  assert.strictEqual(trace.response, 1)
})

// ---- the katta runtime's own state -------------------------------------------------------------------------------

// Why: if the reader could import the runtime or reach its clock, it could reset time (to dodge a TTL), read the
// seed (to predict ids) or replace a part simulator.
test("escape: the reader cannot reach the runtime's clock, seed or modules", async () => {
  await assertRefusedBeforeRunning('from katta.clock import Clock\n', 'import', /katta keeps its internals private/, 1)
  await assertRefusedBeforeRunning('import katta.sandbox.core\n', 'import', /katta keeps its internals private/, 1)
  await assertRefusedBeforeRunning('from katta import clock\n', 'import', /'clock' is not a public katta name/, 1)
  await assertRefusedBeforeRunning('from katta.world import World\n', 'import', /katta keeps its internals private/, 1)
  await assertRefusedBeforeRunning('import katta\nx = katta.__dict__\n', 'attribute', /__dict__/, 2)
  await assertRefusedBeforeRunning('import sys\nsys.modules["katta"]\n', 'import', /sys reaches the interpreter/, 1)
  // The facade functions close over the clock; their closure and bound-method owner are special attributes.
  await assertRefusedBeforeRunning('import time\nx = time.time.__closure__\n', 'attribute', /__closure__/, 2)
  await assertRefusedBeforeRunning('import secrets\nx = secrets.token_hex.__self__\n', 'attribute', /__self__/, 2)
})

// Why: the same attempt at run time, with only allowed syntax: the facade module has no clock attribute to find.
test('the time facade offers no way to set or reset the clock', async () => {
  const { trace } = await runOne(`
import time
def handle():
    found = [n for n in dir(time) if not n.startswith('_')]
    for name in ('clock', 'advance', 'now_ms', 'set_time', 'reset'):
        if hasattr(time, name):
            return 'leak ' + name
    time.time = lambda: 0
    return [found, time.time()]
`)
  // Replacing the facade's `time` function only changes this world's copy of the facade; it cannot touch the clock.
  assert.strictEqual(trace.error, null)
  assert.deepStrictEqual(trace.response[1], 0)
  const next = await runOne('import time\ndef handle():\n    return time.time()\n')
  assert.strictEqual(next.trace.response, 1767225600) // a new world: the clock and the facade are untouched
})

// Why: a reader must not be able to see the seed through the allowed modules either.
test('the allowed modules do not expose the seed or the Rand object', async () => {
  const { trace } = await runOne(`
import random, secrets, uuid
def handle():
    names = set(dir(random)) | set(dir(secrets)) | set(dir(uuid))
    return sorted(n for n in names if n in ('seed', '_seed', 'rand', 'stream', '_streams', 'world'))
`)
  assert.deepStrictEqual(trace.response, [])
})

// ---- limits ------------------------------------------------------------------------------------------------------

// Why: a loop that never ends must become a clear "time limit" error, not a frozen tab or a dead runner.
test('limit: an infinite loop ends with TimeLimitExceeded and names the line', async () => {
  const { trace } = await runOne('def handle():\n    while True:\n        pass\n')
  assert.strictEqual(trace.error.kind, 'TimeLimitExceeded')
  assert.strictEqual(trace.error.file, 'app.py')
  assert.strictEqual(trace.error.line, 2) // the `while True:` line is where the loop jumps back
  assert.ok(trace.statements > 200000)
})

// Why: endless iterators run inside C code, where the line tracer sees nothing; the counted replacements make them
// visible to the budget.
test('limit: endless iterators (itertools.count, cycle, repeat, iter(f, x)) hit the time limit', async () => {
  for (const body of ['sum(itertools.count())', 'list(itertools.cycle([1]))', 'list(itertools.repeat(1))', 'sum(iter(int, 1))']) {
    const { trace } = await runOne(`import itertools\ndef handle():\n    return ${body}\n`)
    assert.strictEqual(trace.error.kind, 'TimeLimitExceeded', body)
  }
  const fine = await runOne('import itertools\ndef handle():\n    return [list(itertools.repeat(0, 3)), list(itertools.islice(itertools.count(5, 2), 3))]\n')
  assert.deepStrictEqual(fine.trace.response, [[0, 0, 0], [5, 7, 9]])
})

// Why: a bare `except Exception` in a loop must not swallow the limit (the error derives from BaseException).
test('limit: `except Exception` cannot swallow the time limit', async () => {
  const { trace } = await runOne('def handle():\n    while True:\n        try:\n            while True:\n                pass\n        except Exception:\n            pass\n')
  assert.strictEqual(trace.error.kind, 'TimeLimitExceeded')
})

// Why: a huge allocation must end as MemoryLimitExceeded. This also proves tracemalloc works inside Pyodide: the
// peak it reports is what trips the limit (the message says "peak"). If tracemalloc did not work, this would pass
// only through Pyodide's own MemoryError, and the message below would differ.
test('limit: a huge single allocation ends with MemoryLimitExceeded (tracemalloc works in Pyodide)', async () => {
  const { trace } = await runOne('def handle():\n    big = [0] * (10 ** 8)\n    return len(big)\n')
  assert.strictEqual(trace.error.kind, 'MemoryLimitExceeded')
  assert.match(trace.error.message, /MiB at its peak/)
  const probe = rt.evalTrusted('import tracemalloc\ntracemalloc.start()\nx = [0] * 1000000\ncur, peak = tracemalloc.get_traced_memory()\ntracemalloc.stop()\npeak > 4_000_000')
  assert.strictEqual(probe, true)
})

// Why: memory that grows a little per statement is caught while running (not only at the end), so a loop cannot first
// exhaust the machine and then be told off.
test('limit: memory growing in a loop is stopped while it runs', async () => {
  const { trace } = await runOne("def handle():\n    keep = []\n    while True:\n        keep.append('x' * 1000000)\n")
  assert.strictEqual(trace.error.kind, 'MemoryLimitExceeded')
  assert.match(trace.error.message, /holds more than 64 MiB/)
  assert.ok(trace.statements < 2000)
})

// Why: a recursion that never bottoms out must end as a clear error long before the WebAssembly stack is exhausted.
test('limit: deep recursion ends with RecursionLimitExceeded', async () => {
  const { trace } = await runOne('def down(n):\n    return down(n + 1)\n\ndef handle():\n    return down(0)\n')
  assert.strictEqual(trace.error.kind, 'RecursionLimitExceeded')
  assert.strictEqual(trace.error.line, 2)
  const ok = await runOne('def sum_to(n):\n    return 0 if n == 0 else n + sum_to(n - 1)\n\ndef handle():\n    return sum_to(100)\n')
  assert.strictEqual(ok.trace.response, 5050)
})

// Why: the recursion limit must be put back after the request, or the harness itself would run under the reader's limit.
test('limit: the recursion limit and the tracer are restored after a request', async () => {
  await runOne('def f(n):\n    return f(n + 1)\n\ndef handle():\n    return f(0)\n')
  const out = rt.evalTrusted('import sys\n{"limit": sys.getrecursionlimit(), "tracing": sys.gettrace() is not None}')
  assert.ok(out.limit >= 1000)
  assert.strictEqual(out.tracing, false)
})

// Why: an oversized response would slow every trace and every screen; it must be refused with a clear message.
test('limit: a response over 1 MiB is refused, and one just under is accepted', async () => {
  const big = await runOne("def handle():\n    return 'x' * (2 * 1024 * 1024)\n")
  assert.strictEqual(big.trace.error.kind, 'ResponseTooLarge')
  assert.match(big.trace.error.message, /larger than 1024 KiB/)
  const list = await runOne("def handle():\n    return [{'k': 'v' * 100}] * 20000\n")
  assert.strictEqual(list.trace.error.kind, 'ResponseTooLarge')
  const ok = await runOne("def handle():\n    return 'x' * (1024 * 1024 - 2)\n")
  assert.strictEqual(ok.trace.error, null)
})

// Why: a response that is not JSON (an object, NaN) cannot be sent to the browser or compared; it is an error in the
// reader's code, reported on its own line.
test('a response that is not JSON data is an error, not a crash', async () => {
  const obj = await runOne('class A:\n    pass\n\ndef handle():\n    return A()\n')
  assert.strictEqual(obj.trace.error.kind, 'ValueError')
  assert.match(obj.trace.error.message, /not JSON data/)
  const nan = await runOne("def handle():\n    return float('nan')\n")
  assert.strictEqual(nan.trace.error.kind, 'ValueError')
})

// Why: a failed request must leave the world usable: the very next request runs normally and the limits apply afresh.
test('limit: after a time-limit error the next request runs normally', async () => {
  const runtime = await getPythonRuntime()
  const out = runtime.runInWorld({ seed: 1, files: { 'app.py': 'def spin():\n    while True:\n        pass\n\ndef ok():\n    return 7\n' }, calls: [
    { module: 'app', function: 'spin' }, { module: 'app', function: 'ok' }, { module: 'app', function: 'spin' }] })
  assert.deepStrictEqual(out.traces.map((t) => t.error && t.error.kind), ['TimeLimitExceeded', null, 'TimeLimitExceeded'])
  assert.strictEqual(out.traces[1].response, 7)
})

// Why: a module that loops at import time must also end (with the larger load budget), and the error names the line.
test('limit: an infinite loop at import time ends with TimeLimitExceeded', async () => {
  const { trace } = await runOne('while True:\n    pass\n\ndef handle():\n    return 1\n')
  assert.strictEqual(trace.error.kind, 'TimeLimitExceeded')
  assert.strictEqual(trace.error.line, 1)
})

// ---- allowed code works --------------------------------------------------------------------------------------------

// Why: the sandbox is worthless if it refuses honest handlers; this runs the kind of code the 12 problems need.
test('allowed code works: json, re, collections, dataclasses, decimal, enum, typing, hashlib, base64, urllib.parse', async () => {
  const { trace } = await runOne(`
import json, re, hashlib, base64, math
from collections import Counter, defaultdict, deque, namedtuple, OrderedDict
from dataclasses import dataclass, field, asdict
from decimal import Decimal
from enum import Enum
from typing import Optional, List
from urllib.parse import urlparse, parse_qs
from functools import lru_cache, partial
import heapq, bisect, itertools, operator, string, hmac, copy

class Color(Enum):
    RED = 1

@dataclass
class Item:
    name: str
    tags: List[str] = field(default_factory=list)
    price: Optional[Decimal] = None

class Base:
    def __init__(self, v):
        self.v = v

class Child(Base):
    def __init__(self, v):
        super().__init__(v * 2)
    def __repr__(self):
        return f'Child({self.v})'

Point = namedtuple('Point', 'x y')

@lru_cache(maxsize=None)
def fib(n):
    return n if n < 2 else fib(n - 1) + fib(n - 2)

def handle():
    d = defaultdict(list)
    d['a'].append(1)
    h = []
    heapq.heappush(h, 3); heapq.heappush(h, 1)
    return {
        'json': json.loads(json.dumps({'a': [1, 2]})),
        're': re.sub(r'\\d+', '#', 'a1b22'),
        'counter': Counter('hello').most_common(1),
        'dd': dict(d), 'deque': list(deque([1, 2], maxlen=1)),
        'item': asdict(Item('x', ['t'], None)),
        'dec': str(Decimal('1.10') + Decimal('2.20')),
        'enum': Color.RED.name,
        'url': [urlparse('https://a.b/c?x=1').netloc, parse_qs('x=1&x=2')],
        'sha': hashlib.sha256(b'a').hexdigest()[:8],
        'b64': base64.b64encode(b'hi').decode(),
        'child': repr(Child(2)), 'point': Point(1, 2)._asdict()['y'],
        'fib': fib(20), 'heap': heapq.heappop(h), 'bisect': bisect.bisect([1, 3, 5], 4),
        'sorted': sorted([3, 1, 2], key=operator.neg), 'partial': partial(pow, 2)(5),
        'chain': list(itertools.chain([1], [2])), 'letters': string.ascii_lowercase[:3],
        'hmac': hmac.new(b'k', b'm', 'sha256').hexdigest()[:8], 'copy': copy.deepcopy({'a': [1]}),
        'sqrt': math.sqrt(16), 'type': type(Child(1)).__name__, 'name_ok': __name__,
    }
`)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  const r = trace.response
  assert.deepStrictEqual(r.json, { a: [1, 2] })
  assert.strictEqual(r.re, 'a#b#')
  assert.strictEqual(r.dec, '3.30')
  assert.strictEqual(r.child, 'Child(4)')
  assert.strictEqual(r.fib, 6765)
  assert.strictEqual(r.sha, 'ca978112')
  assert.strictEqual(r.type, 'Child')
  assert.deepStrictEqual(r.url, ['a.b', { x: ['1', '2'] }])
  assert.deepStrictEqual(r.sorted, [3, 2, 1])
})

// Why: a seeded uuid and simulated time are what reader code gets in place of the real ones; both must behave like
// the real modules (types, formats) so the same code works on a real runner.
test('allowed code works: seeded uuid, simulated time, datetime arithmetic', async () => {
  const { trace } = await runOne(`
import uuid, time, secrets
from datetime import datetime, timedelta, timezone, date
def handle():
    now = datetime.now()
    later = now + timedelta(hours=1)
    aware = datetime.now(timezone.utc)
    return {
        'uuid_len': len(str(uuid.uuid4())), 'parsed': uuid.UUID(str(uuid.uuid4())).version,
        'now': now.isoformat(), 'later': later.isoformat(), 'later_type': type(later).__name__,
        'aware': aware.isoformat(), 'today': date.today().isoformat(), 'ts': now.timestamp(),
        'epoch': time.time(), 'token': len(secrets.token_urlsafe(16)) > 10,
        'fromts': datetime.fromtimestamp(0).isoformat(), 'iso': datetime.fromisoformat('2026-03-04T05:06:07').year,
        'is_dt': isinstance(later, datetime),
    }
`)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  const r = trace.response
  assert.strictEqual(r.uuid_len, 36)
  assert.strictEqual(r.parsed, 4)
  assert.strictEqual(r.now, '2026-01-01T00:00:00')
  assert.strictEqual(r.later, '2026-01-01T01:00:00')
  assert.strictEqual(r.later_type, 'datetime')
  assert.strictEqual(r.aware, '2026-01-01T00:00:00+00:00')
  assert.strictEqual(r.today, '2026-01-01')
  assert.strictEqual(r.ts, 1767225600)
  assert.strictEqual(r.fromts, '1970-01-01T00:00:00')
  assert.strictEqual(r.is_dt, true)
})

// Why: `if __name__ == "__main__"` blocks and `__all__` are common in Python files; they must not be refused.
test('allowed: __name__, __all__, __slots__ and dunder methods in own classes', async () => {
  const { trace } = await runOne(`
__all__ = ['handle']
class P:
    __slots__ = ('a',)
    def __init__(self):
        self.a = 1
    def __eq__(self, other):
        return isinstance(other, P)
    def __hash__(self):
        return 1
def handle():
    return [__name__ == 'app', P() == P(), len({P(), P()})]
`)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response, [true, true, 1])
})

// Why: parsing happens in one batch; a reader with an error in one file must still get the rule results of the others.
test('parseFiles reports syntax errors and violations per file in one call', async () => {
  const parsed = rt.parseFiles({ 'a.py': 'def f(:\n', 'b.py': 'import os\n', 'c.py': 'x = 1\n' })
  assert.strictEqual(parsed['a.py'].syntax.line, 1)
  assert.ok(parsed['a.py'].syntax.message)
  assert.strictEqual(parsed['b.py'].violations[0].rule, 'import')
  assert.deepStrictEqual(parsed['c.py'], { ok: true, syntax: null, violations: [] })
})

// Why: classes of the allowed modules are shared objects. If the reader could change one for everyone, one
// submission could change the next one's behaviour (or the harness's own JSON encoder) in a long-lived process.
test('escape: the reader cannot change the shared classes the harness and other worlds use', async () => {
  await assertRefusedBeforeRunning('import uuid\nuuid.UUID.__str__ = lambda self: "x"\n', 'attribute', /assigning `\.__str__` is not allowed/, 2)
  const one = await runOne(`
import json
from collections import Counter
def handle():
    json.JSONEncoder.default = lambda self, o: 'poisoned'
    Counter.most_common = lambda self, n=None: 'poisoned'
    return 1
`)
  assert.strictEqual(one.trace.error, null)
  // A later world, in the same Pyodide, sees the originals: the reader only changed its private subclasses.
  const two = await runOne(`
import json
from collections import Counter
class Odd:
    pass
def handle():
    return [json.dumps({'a': 1}), Counter('aab').most_common(1), json.dumps(Odd(), default=lambda o: 'dflt')]
`)
  assert.deepStrictEqual(two.trace.response, ['{"a": 1}', [['a', 2]], '"dflt"'])
})

// Why: `import katta` is the reader's door to the platform, so it must work; what it holds is the facade, which
// has no clock, world or sandbox to find (names are added by L4 and L6).
test('`import katta` succeeds and the facade holds only public names', async () => {
  const { trace } = await runOne(`
import katta
def handle():
    return [n for n in dir(katta) if not n.startswith('_')]
`)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response, [])
})

// Why: the static check can be bypassed only through code it never sees; the run-time import must refuse the same
// things (a submodule, a private name) with a clear error.
test('run-time import of katta submodules and private names is refused too', async () => {
  const runtime = await getPythonRuntime()
  const out = runtime.evalTrusted(`
from katta.sandbox.core import Sandbox
from katta.clock import Clock
from katta.rand import Rand
sb = Sandbox({}, Clock(), Rand(1))
errors = []
for name, fromlist in (('katta.sandbox', ()), ('katta.clock', ('Clock',)), ('katta', ('clock',)), ('katta', ('Clock',))):
    try:
        sb._import(name, None, None, fromlist, 0)
    except ImportError as e:
        errors.append(str(e))
errors
`)
  assert.strictEqual(out.length, 4)
  assert.match(out[0], /not allowed in the sandbox/)
  assert.match(out[2], /cannot import name 'clock' from 'katta'/)
})
