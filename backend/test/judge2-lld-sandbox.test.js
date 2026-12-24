// tests: the sandbox for the reader's Python (plan phase L3, "escape tests pass"). Each escape test shows that an
// attempt is refused with a clear error, and says why the attempt would matter if it worked.
const { test, before } = require('node:test')
const assert = require('node:assert')
const { runOne, violationsOf, getPythonRuntime, loadLatencyTable } = require('./judge2LldKit')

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

// Why: the same attempt at run time, with only allowed syntax: the facade module has no clock attribute to find, and
// replacing one of its functions is refused (library modules are shared, so they cannot be assigned to).
test('the time facade offers no way to set or reset the clock', async () => {
  const { trace } = await runOne(`
import time
def handle():
    for name in ('clock', 'advance', 'now_ms', 'set_time', 'reset'):
        if hasattr(time, name):
            return 'leak ' + name
    time.time = lambda: 0
    return time.time()
`)
  assert.strictEqual(trace.error.kind, 'SandboxViolation')
  assert.match(trace.error.message, /setting 'time' on a library module is not allowed/)
  const next = await runOne('import time\ndef handle():\n    return time.time()\n')
  assert.strictEqual(next.trace.response, 1767225600) // a new world: the clock is untouched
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
// Static dunder stores are refused by the attribute rule; ordinary names are refused when the store runs.
test('escape: the reader cannot change the shared classes the harness and other worlds use', async () => {
  await assertRefusedBeforeRunning('import uuid\nuuid.UUID.__str__ = lambda self: "x"\n', 'attribute', /assigning `\.__str__` is not allowed/, 2)
  const one = await runOne(`
import json
def handle():
    json.JSONEncoder.default = lambda self, o: 'poisoned'
`)
  assert.strictEqual(one.trace.error.kind, 'SandboxViolation')
  assert.match(one.trace.error.message, /setting 'default' on class 'JSONEncoder' is not allowed/)
  const two = await runOne(`
import json
class Odd:
    pass
def handle():
    return [json.dumps({'a': 1}), json.dumps(Odd(), default=lambda o: 'dflt')]
`)
  assert.deepStrictEqual(two.trace.response, ['{"a": 1}', '"dflt"'])
})

// ---- classes built from strings (code review of PR 124) ------------------------------------------------------------

// Why: this is the demonstrated escape. A class built with 3-argument `type` can carry a field name that is not an
// identifier; the real `dataclass` pasted that name into source it ran with the real builtins and returned
// `os.listdir('/')`. It must now be refused, and nothing may leak.
test('escape: the dataclass field-name injection (3-argument type + dataclass) is refused', async () => {
  const { trace } = await runOne(`
import dataclasses
def handle():
    name = "x,setattr(self,'leak',__import__('os'))"
    A = type("A", (), {"x": 0, "__annotations__": {name: int}, name: dataclasses.field(init=False, repr=False, default=0)})
    B = dataclasses.dataclass(A)
    a = B()
    a == B()
    return a.leak.listdir("/")
`)
  assert.strictEqual(trace.error.kind, 'SandboxViolation')
  assert.match(trace.error.message, /type\(name, bases, dict\) is not allowed: define classes with a class statement/)
  assert.strictEqual(trace.response, null)
})

// Why: 3-argument `type` alone lets string keys (dunders the static check refuses, such as `__exit__` or
// `__annotations__`) into a class, and `type(int)` or `type(type(1))` would give the real metaclass back to call the
// same way; every route must be refused, while one-argument `type(x)` keeps working.
test('escape: 3-argument type() is refused in every form, one-argument type() still works', async () => {
  const forms = [
    "type('A', (), {'__exit__': lambda *a: True})",
    "type(int)('A', (), {})",
    "type(type(1))('A', (), {})",
    "type(type(type(1)))('A', (), {})",
  ]
  for (const form of forms) {
    const { trace } = await runOne(`def handle():\n    return ${form}\n`)
    assert.strictEqual(trace.error.kind, 'SandboxViolation', form)
    assert.match(trace.error.message, /not allowed: define classes with a class statement/, form)
  }
  const meta = await runOne("class M(type):\n    pass\n\nclass A(metaclass=type):\n    pass\n\ndef handle():\n    return 1\n")
  assert.strictEqual(meta.trace.error.kind, 'SandboxViolation')
  const ok = await runOne(`
class Child(Exception):
    pass
def handle():
    c = Child()
    return [type(c).__name__, isinstance(Child, type), isinstance(5, type), issubclass(Child, type), type(5) is int,
            type(int) is type, type(None).__name__, type(c) == Child, isinstance(c, (int, Child)), type[int] is not None]
`)
  assert.strictEqual(ok.trace.error, null, JSON.stringify(ok.trace.error))
  assert.deepStrictEqual(ok.trace.response, ['Child', true, false, false, true, true, 'NoneType', true, true, true])
})

// Why: the second layer must hold on its own. Even if some other route produced a class with a hostile annotation or
// field name, the `dataclass` of the facade refuses it before the real one can run `exec` on it. This builds the
// hostile class with the REAL `type` (trusted code), which reader code can no longer do.
test('defence in depth: the dataclass facade refuses non-identifier and special field names by itself', () => {
  const out = rt.evalTrusted(`
from katta.clock import Clock
from katta.rand import Rand
from katta.sandbox.imports import build_modules
from katta.sandbox.errors import SandboxViolation
dc = build_modules(Clock(), Rand(1))['dataclasses']
bad = "x,setattr(self,'leak',1)"
cases = {
    'annotation': {'__annotations__': {bad: int}},
    'field': {bad: dc.field(default=0)},
    'dunder': {'__annotations__': {'__init__': int}},
    'keyword': {'__annotations__': {'class': int}},
    'non_str': {'__annotations__': {1: int}},
}
refused = {}
for label, body in cases.items():
    cls = type('A', (), dict(body))
    try:
        dc.dataclass(cls)
        refused[label] = False
    except SandboxViolation:
        refused[label] = True
try:
    dc.dataclass(frozen=True)(type('B', (), {'__annotations__': {bad: int}}))
    refused['called_form'] = False
except SandboxViolation:
    refused['called_form'] = True
refused
`)
  assert.deepStrictEqual(out, { annotation: true, field: true, dunder: true, keyword: true, non_str: true, called_form: true })
})

// Why: the checked `dataclass` must still behave like the real one for honest classes, in both of its spellings.
test('the checked dataclass still works with and without options', async () => {
  const { trace } = await runOne(`
from dataclasses import dataclass, field, asdict, replace
from typing import List

@dataclass
class A:
    x: int
    tags: List[str] = field(default_factory=list)

@dataclass(frozen=True, order=True)
class B:
    a: int
    b: int = 2

def handle():
    return [asdict(A(1)), B(1) < B(2), replace(B(1), b=5).b]
`)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response, [{ x: 1, tags: [] }, true, 5])
})

// Why: other ways a reader might try to put a hostile string into a class: setting `__annotations__` by name
// (refused by the getattr/setattr guard) and the functional forms that generate classes from names.
test('escape: other routes to a class with hostile field names are refused or harmless', async () => {
  const set = await runOne(`
import dataclasses
class A:
    pass
def handle():
    setattr(A, '__annotations__', {"x,y": int})
    return dataclasses.dataclass(A)
`)
  assert.strictEqual(set.trace.error.kind, 'SandboxViolation')
  assert.match(set.trace.error.message, /setting '__annotations__' is not allowed/)
  // namedtuple and typing.NamedTuple also exec generated source, but validate names first (Python's own check).
  const named = await runOne(`
import collections, typing
def attempt(fn):
    try:
        fn()
        return 'accepted'
    except ValueError:
        return 'refused'
    except TypeError:
        return 'refused'
def handle():
    return [
        attempt(lambda: collections.namedtuple('P', ["x,setattr(self,'leak',1)", 'y'])),
        attempt(lambda: collections.namedtuple("P(object):\\n  import os\\nclass Q", 'x y')),
        attempt(lambda: collections.namedtuple('P', 'x', defaults=[1, 2, 3])),
        attempt(lambda: typing.NamedTuple('P', [("a b", int)])),
        attempt(lambda: collections.namedtuple('P', 'x y')),
    ]
`)
  assert.strictEqual(named.trace.error, null, JSON.stringify(named.trace.error))
  assert.deepStrictEqual(named.trace.response, ['refused', 'refused', 'refused', 'refused', 'accepted'])
  // The functional Enum API generates no source; plain-identifier member names work (odd ones are refused, below).
  const enumTest = await runOne(`
import enum
def handle():
    E = enum.Enum('E', ['a_b', 'c'])
    return [m.name for m in E]
`)
  assert.deepStrictEqual(enumTest.trace.response, ['a_b', 'c'])
})

// ---- review round 2: sticky limits, enum names, shared-class mutation --------------------------------------------------

// Why: the demonstrated bypass. The functional Enum API creates members and METHODS from dict keys, so an `__exit__`
// that returns True swallowed the time limit inside a `with` and the request came back "ok".
test('escape: the functional Enum API cannot create special methods (limit swallowed through `with`)', async () => {
  const { trace } = await runOne(`
import enum
def handle():
    S = enum.Enum("S", {"a": 1, "__enter__": lambda self: self, "__exit__": lambda self, *a: True})
    with S.a:
        while True:
            pass
    return "limit swallowed, request reported ok"
`)
  assert.strictEqual(trace.error.kind, 'SandboxViolation')
  assert.match(trace.error.message, /enum member '__enter__' is not a plain identifier|enum member '__exit__' is not a plain identifier/)
  assert.strictEqual(trace.response, null)
  for (const names of ['{"_ignore_": 1}', '{1: 2}', '["a b"]', '[("x-y", 1)]', '"a __b__"']) {
    const t = await runOne(`import enum\ndef handle():\n    return enum.Enum("E", ${names})\n`)
    assert.strictEqual(t.trace.error.kind, 'SandboxViolation', names)
  }
  const ok = await runOne(`
import enum
class Color(enum.Enum):
    RED = 1
def handle():
    F = enum.IntEnum("F", "A B")
    G = enum.Enum("G", {"x": 1, "y": 2})
    return [Color(1).name, F.B.value, [m.name for m in G], enum.Flag("P", ["r", "w"]).r.value]
`)
  assert.deepStrictEqual(ok.trace.response, ['RED', 2, ['x', 'y'], 1])
})

// Why: the systemic fix behind the Enum bypass. Whatever swallows a limit error (a construct nobody foresaw), the
// request must still end as the limit. This swallows it with a `with` block whose `__exit__` is created by the
// TRUSTED harness, which is the one way left to get a context manager that returns True.
test('limits are sticky: a swallowed limit error still ends the request as that limit', async () => {
  const runtime = await getPythonRuntime()
  const out = runtime.evalTrusted(`
from katta.clock import Clock
from katta.rand import Rand
from katta.trace import Trace
from katta.sandbox.core import Sandbox
from katta.sandbox.limits import Limits

class Swallow:
    def __enter__(self): return self
    def __exit__(self, *a): return True

source = "def handle(swallow):\\n    with swallow:\\n        while True:\\n            pass\\n    return 'swallowed'\\n"
clock = Clock()
sb = Sandbox({'app.py': source}, clock, Rand(1))
trace = Trace(clock, 'r1')
ok, _ = sb.call(trace, 'app', 'handle', [])
# the trusted harness passes the swallowing manager in as an object, bypassing every static rule
from katta.sandbox.guard import RequestGuard
import sys
trace2 = Trace(clock, 'r2')
sb.load('app')
module = sb._loaded['app']
error = None
try:
    with RequestGuard(sb._traced_files, trace2, 1000):
        module.__dict__['handle'](Swallow())
except BaseException as e:
    error = type(e).__name__
error
`)
  assert.strictEqual(out, 'TimeLimitExceeded')
})

// Why: a limit swallowed in the memory path is sticky too (the tracer's memory check raises the same way).
test('limits are sticky: a swallowed memory limit still ends the request as MemoryLimitExceeded', async () => {
  const runtime = await getPythonRuntime()
  const out = runtime.evalTrusted(`
from katta.clock import Clock
from katta.rand import Rand
from katta.trace import Trace
from katta.sandbox.core import Sandbox
from katta.sandbox.guard import RequestGuard

class Swallow:
    def __enter__(self): return self
    def __exit__(self, *a): return True

source = "def handle(swallow):\\n    keep = []\\n    with swallow:\\n        while True:\\n            keep.append('x' * 1000000)\\n    return 'swallowed'\\n"
clock = Clock()
sb = Sandbox({'app.py': source}, clock, Rand(1))
sb.load('app')
module = sb._loaded['app']
error = None
try:
    with RequestGuard(sb._traced_files, Trace(clock, 'r'), None):
        module.__dict__['handle'](Swallow())
except BaseException as e:
    error = type(e).__name__
error
`)
  assert.strictEqual(out, 'MemoryLimitExceeded')
})

// Why: the demonstrated cross-world leak. World 1 set `UUID.version`; world 2 read 99 from `uuid4().version`. Every
// spelling of the store must be refused, and a later world must see the real value.
test('escape: shared classes cannot be changed, in any spelling, and later worlds are unaffected', async () => {
  const attempts = [
    'uuid.UUID.version = property(lambda self: 99)',
    'type(uuid.uuid4()).version = property(lambda self: 99)',
    "setattr(collections.Counter, 'x', 1)",
    "setattr(uuid.UUID, 'version', 5)",
    'collections.Counter.total = 0\n    collections.Counter.total += 1',
    'collections.Counter.most_common += 1',
    'del collections.Counter.most_common',
    "delattr(collections.Counter, 'most_common')",
    'collections.Counter.x, y = 1, 2',
    'collections.Counter.a = collections.Counter.b = 3',
    'collections.Counter.x: int = 3',
    'type(hmac.new(b"k", b"m", "sha256")).digest_size = 1',
    'enum.Enum.extra = 1',
    'type(dataclasses.field()).default = 1',
    'type(collections.OrderedDict()).foo = 1',
    'collections.abc.Mapping.foo = 1',
    'json.JSONDecoder.decode = None',
  ]
  for (const attempt of attempts) {
    const { trace } = await runOne(`import uuid, collections, hmac, enum, dataclasses, json\nimport collections.abc\ndef handle():\n    ${attempt}\n    return 'changed'\n`)
    assert.strictEqual(trace.error && trace.error.kind, 'SandboxViolation', attempt)
    assert.match(trace.error.message, /not allowed/, attempt)
  }
  const later = await runOne(`
import uuid, collections
def handle():
    u = uuid.uuid4()
    return [u.version, collections.Counter('aab').most_common(1)]
`)
  assert.deepStrictEqual(later.trace.response, [4, [['a', 2]]])
})

// Why: other library functions that write onto the object they are given (`dataclass`, `functools.wraps`,
// `total_ordering`) are the same hole by another door.
test('escape: decorators from the allowed modules refuse classes the reader did not make', async () => {
  for (const call of ['dataclasses.dataclass(uuid.UUID)', 'functools.total_ordering(uuid.UUID)',
    'functools.wraps(len)(uuid.UUID)', 'dataclasses.dataclass(frozen=True)(collections.Counter)']) {
    const { trace } = await runOne(`import uuid, collections, dataclasses, functools\ndef handle():\n    ${call}\n    return 1\n`)
    assert.strictEqual(trace.error && trace.error.kind, 'SandboxViolation', call)
    assert.match(trace.error.message, /can only change classes you define/, call)
  }
})

// Why: the guard must not be an over-reach. The reader's own classes (also made by decorators, enums, named tuples)
// and every instance stay freely assignable, in all the spellings Python has.
test('reader-made classes and all instances stay assignable', async () => {
  const { trace } = await runOne(`
import collections, dataclasses, enum, uuid
class Config:
    count = 0
    def __init__(self):
        self.a, self.b = 1, 2
        self.items = []
        self.items += [1]
        self.total: int = 0
    def bump(self):
        type(self).count += 1
        self.total += 5
        Config.seen = True

@dataclasses.dataclass(slots=True)
class Slotted:
    x: int = 0

class Color(enum.Enum):
    RED = 1

P = collections.namedtuple('P', 'x y')
G = enum.Enum('G', 'a b')

class Child(Config):
    pass

def handle():
    c = Config()
    c.bump()
    c.bump()
    Config.limit = 10
    Config.limit += 1
    Child.extra = 'e'
    del Child.extra
    s = Slotted()
    s.x = 4
    Slotted.tag = 't'
    Color.note = 'n'
    P.label = 'p'
    G.note = 'g'
    c.a, (c.b, *rest) = 9, (8, 7, 6)
    obj = c
    obj.x = obj.y = 3
    del c.y
    setattr(c, 'dyn', 1)
    setattr(Config, 'dynamic', 2)
    delattr(Config, 'dynamic')
    func = lambda: 1
    func.cached = 5
    u = uuid.uuid4()
    return [Config.count, c.total, Config.limit, c.a, c.b, rest, hasattr(c, 'y'), c.x, s.x, Slotted.tag,
            Color.note, P.label, G.note, c.dyn, hasattr(Config, 'dynamic'), func.cached, hasattr(Child, 'extra')]
`)
  assert.strictEqual(trace.error, null, JSON.stringify(trace.error))
  assert.deepStrictEqual(trace.response, [2, 10, 11, 9, 8, [7, 6], false, 3, 4, 't', 'n', 'p', 'g', 1, false, 5, false])
})

// Why: reader modules are the reader's own: one file may set attributes on another (configuration); library modules
// may not (tested above).
test('a reader module can set attributes on another reader module', async () => {
  const runtime = await getPythonRuntime()
  const out = runtime.runInWorld({ seed: 1, files: {
    'app.py': 'import settings\ndef handle():\n    settings.LEVEL = 3\n    settings.LEVEL += 1\n    return settings.LEVEL\n',
    'settings.py': 'LEVEL = 1\n',
  }, calls: [{ module: 'app', function: 'handle' }] })
  assert.strictEqual(out.traces[0].response, 4)
})

// Why: for-loop, `with` and comprehension targets cannot be rewritten into guarded calls, so an attribute there is
// refused with a clear message (assign to a plain name first).
test('an attribute as a for / with / comprehension target is refused', async () => {
  await assertRefusedBeforeRunning('class A:\n    pass\na = A()\nfor a.x in range(3):\n    pass\n', 'assignment', /assign to a plain name first/, 4)
  await assertRefusedBeforeRunning('class A:\n    pass\na = A()\nl = [1 for a.x in range(3)]\n', 'assignment', /plain name/, 4)
  await assertRefusedBeforeRunning('class A:\n    pass\na = A()\nwith open_it() as a.x:\n    pass\n', 'assignment', /plain name/, 4)
})

// Why: the rewrite must not hide the reader's line: an error raised by a rewritten store still names the reader's line.
test('a refused attribute store reports the reader\'s own line', async () => {
  const { trace } = await runOne('import uuid\n\ndef handle():\n    x = 1\n    uuid.UUID.version = 5\n    return x\n')
  assert.strictEqual(trace.error.file, 'app.py')
  assert.strictEqual(trace.error.line, 5)
})

// Why: the earlier exploits must keep failing after the later fixes (dataclass field-name injection, 3-argument type).
test('earlier exploits still fail: dataclass injection and 3-argument type', async () => {
  const dc = await runOne(`
import dataclasses
def handle():
    name = "x,setattr(self,'leak',__import__('os'))"
    A = type("A", (), {"x": 0, "__annotations__": {name: int}, name: dataclasses.field(init=False, repr=False, default=0)})
    B = dataclasses.dataclass(A)
    a = B()
    a == B()
    return a.leak.listdir("/")
`)
  assert.strictEqual(dc.trace.error.kind, 'SandboxViolation')
  const t3 = await runOne("def handle():\n    return type(int)('A', (), {})\n")
  assert.strictEqual(t3.trace.error.kind, 'SandboxViolation')
})

// ---- a banned name as a model's field (issue 227) ----------------------------------------------------------------

// Why: a payload's field may be called `open` or `input`; declaring it in a class reads nothing, so it must build
test('a class field may be declared with a banned name, with or without a default', async () => {
  for (const code of ['class A:\n    open: bool\n', 'class A:\n    open: bool = True\n    input: str = ""\n    help: int | None = None\n',
    'def f():\n    class A:\n        exit: int\n    return A\n', 'class A:\n    class B:\n        vars: list[int]\n']) {
    assert.deepStrictEqual(await violationsOf(code), [], code)
  }
})

// Why: only the declaration is let through; every way of reading, calling or binding the name elsewhere stays refused
test('escape: a banned name is still refused everywhere but a class field declaration', async () => {
  for (const code of [
    'class A:\n    open: bool\n    x = open\n',
    'class A:\n    open: bool\n    x = open("/etc/passwd")\n',
    'class A:\n    open: open\n',
    'class A:\n    open: bool = open\n',
    'class A:\n    x: int = open("f")\n',
    'class A:\n    open = 1\n',
    'class A:\n    open += 1\n',
    'class A:\n    (open): bool\n',
    'class A:\n    if True:\n        open: bool\n',
    'class A:\n    def f(self):\n        open: bool\n',
    'open: bool\n',
    'def f():\n    open: bool = True\n',
    'class A:\n    open: bool\n    def f(self):\n        return open\n',
    'class A:\n    open: bool\n    y = [open for _ in range(1)]\n',
  ]) {
    const violations = await violationsOf(code)
    assert.ok(violations.some((v) => v.rule === 'name' && /is not allowed/.test(v.message)), `${code}\n${JSON.stringify(violations)}`)
  }
  // Why: a name that is both banned and special keeps the special-name rule
  await assertRefusedBeforeRunning('class A:\n    __import__: int\n', 'name', /`__import__` is a special name/, 2)
})

// Why: the class holds a name `open`; none of the ways to reach it from outside may give the builtin
test('escape: a field declared as `open` never gives the builtin', async () => {
  const { trace } = await runOne('class A:\n    open: bool\ndef handle():\n    return [hasattr(A, "open"), hasattr(A(), "open"), getattr(A, "open", None)]\n')
  assert.strictEqual(trace.error, null)
  assert.deepStrictEqual(trace.response, [false, false, null])
})

// Why end to end through main.py's door: the field must build, be read from a request and be written in the answer
test('a server whose BaseModel declares `open` builds, takes a request and answers the field', async () => {
  const code = `from katta import APIRouter, BaseModel
router = APIRouter()


class Change(BaseModel):
    open: bool
    input: str = "none"


@router.post("/things", status_code=201)
def make(body: Change):
    made = Change(open=not body.open, input=body.input)
    return {"was": body.open, "now": made.open, "all": made.model_dump()}
`
  const field = (type, optional) => ({ type, ...(optional ? { optional } : {}) })
  const endpoints = [{ method: 'POST', path: '/things', title: 'Make a thing', called_by: ['app'], response: { status: 201 }, request: { body: { type: 'object', fields: { open: field('boolean'), input: field('string', true) } } } }]
  const out = rt.runInWorld({
    seed: 1, files: { 'thing_server.py': code }, parts: [{ name: 'thing_server', kind: 'server' }], latency: loadLatencyTable(),
    frontdoor: { endpoints, callers: { app: 'thing_server' } }, calls: [{ send: { method: 'POST', path: '/things', body: { open: true } } }],
  })
  assert.strictEqual(out.ok, true, JSON.stringify(out.violations))
  const { response } = out.traces[0]
  assert.deepStrictEqual([response.status_code, response.body], [201, { was: true, now: false, all: { open: false, input: 'none' } }])
})
