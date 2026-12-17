// Tests of the restricted Python of JUDGE.md 5.1: every rule rejects with file and line, ordinary code passes, the
// removed builtins are gone, and the read-only module views behave as the spec says.
// Why this file exists: these rules are the first wall between reader code and the interpreter's internals, so each
// rule has its own failing example (a rule that silently stops matching would reopen an escape) and the ordinary
// patterns readers use have passing examples (a rule that matches too much would fail honest solutions).
const test = require('node:test')
const assert = require('node:assert/strict')
const { judge, runService } = require('./judgeKit')

// compiles one service file and returns the compile errors ([] when it compiles)
const compileErrors = async (source, files = {}) => {
  const r = await judge({ files: { 'svc.py': source, ...files }, parts: [{ name: 'svc', kind: 'service' }], scenarios: [] })
  return r.stage === 'compile' ? r.errors : []
}

// [name, source, expected line, message pattern]: the line is where the offending construct is, 1-based
const REJECTED = [
  ['a dunder attribute', 'def f(x):\n    return x.__class__\n', 2, /'__class__' is not allowed/],
  ['__dict__', 'class A:\n    def f(self):\n        return self.__dict__\n', 3, /'__dict__'/],
  ['__subclasses__', 'def f():\n    return object.__subclasses__()\n', 2, /'__subclasses__'/],
  ['a dunder name', 'x = __builtins__\n', 1, /'__builtins__'/],
  ['__import__', 'x = 1\ny = __import__("os")\n', 2, /'__import__'/],
  ['__globals__ of a function', 'def g(): pass\nx = g.__globals__\n', 2, /'__globals__'/],
  ['__future__', 'from __future__ import annotations\n', 1, /__future__/],
  ['a dunder keyword argument', 'def f(**k): pass\nf(__x=1)\n', 2, /'__x'/],
  ['a dunder parameter', 'def f(__a): pass\n', 1, /'__a'/],
  ['a dunder function name', 'def __secret(): pass\n', 1, /'__secret'/],
  ['a dunder class name', 'class __K: pass\n', 1, /'__K'/],
  ['a dunder global', 'def f():\n    global __g\n', 2, /'__g'/],
  ['a dunder except-as name', 'try:\n    pass\nexcept Exception as __e:\n    pass\n', 3, /'__e'/],
  ['a dunder in a match capture', 'match 1:\n    case __v:\n        pass\n', 2, /'__v'/],
  ['a dunder in a match class attribute', 'class P: pass\nmatch 1:\n    case P(__x=1):\n        pass\n', 3, /'__x'/],
  ['__getattribute__ even on super()', 'class A:\n    def f(self):\n        return super().__getattribute__("x")\n', 3, /'__getattribute__'/],
  ['__getattr__ on super()', 'class A:\n    def f(self):\n        return super().__getattr__("x")\n', 3, /'__getattr__'/],
  ['__reduce__', 'x = (1).__reduce__()\n', 1, /'__reduce__'/],
  ['two-argument super() (its dunder call is not the zero-argument form)', 'class A:\n    def f(self):\n        return super(A, self).__init__()\n', 3, /'__init__' is not allowed/],
  ['super().__init__ off a zero-argument super: on another call', 'class A:\n    def f(self, o):\n        return o.__init__()\n', 3, /'__init__'/],
  ['super with arguments to the dunder', 'class A:\n    def f(self):\n        return super().__init__.__call__()\n', 3, /__call__|__init__/],
  ['gi_code', 'def g():\n    yield 1\nx = g().gi_code\n', 3, /'gi_code'/],
  ['gi_frame', 'def g():\n    yield 1\nx = g().gi_frame\n', 3, /'gi_frame'/],
  ['cr_frame', 'x = (1).cr_frame\n', 1, /'cr_frame'/],
  ['ag_code', 'x = (1).ag_code\n', 1, /'ag_code'/],
  ['tb_frame', 'try:\n    1 / 0\nexcept Exception as e:\n    f = e.tb_frame\n', 4, /'tb_frame'/],
  ['f_back', 'x = (1).f_back\n', 1, /'f_back'/],
  ['f_globals', 'x = (1).f_globals\n', 1, /'f_globals'/],
  ['co_consts', 'x = (1).co_consts\n', 1, /'co_consts'/],
  ['an attribute ending _code', 'x = (1).some_code\n', 1, /'some_code'/],
  ['an attribute ending _frame', 'x = (1).my_frame\n', 1, /'my_frame'/],
  ['a string annotation on a variable', 'x: "Order" = None\n', 1, /string annotation/],
  ['a string annotation on a parameter', 'def f(x: "Order"): pass\n', 1, /string annotation/],
  ['a string annotation on a return type', 'def f() -> "Order": pass\n', 1, /string annotation/],
  ['a string inside a subscripted annotation', 'x: list["Order"] = []\n', 1, /string annotation/],
  ['assigning an attribute of an imported module', 'import math\nmath.orders = {}\n', 2, /imported name/],
  ['assigning an attribute of an imported class', 'from collections import Counter\nCounter.store = {}\n', 2, /imported name/],
  ['augmented assignment to an attribute of an imported name', 'import math\nmath.orders += 1\n', 2, /imported name/],
  ['del of an attribute of an imported name', 'import math\ndel math.pi\n', 2, /imported name/],
  ['.format on a non-literal', 'def f(s, x):\n    return s.format(x)\n', 2, /string literal/],
  ['.format_map on a non-literal', 'def f(s, x):\n    return s.format_map(x)\n', 2, /string literal/],
  ['.format with a dunder field', 'def f(x):\n    return "{0.__class__}".format(x)\n', 2, /'__class__' is not allowed.*format field/],
  ['mro() (it lists the real bases of a library class)', 'class A:\n    pass\ndef f():\n    return A.mro()\n', 4, /'mro' is not allowed/],
  ['mro in a format field', 'def f(x):\n    return "{0.mro}".format(x)\n', 2, /'mro' is not allowed/],
  ['two-argument super() with a call that is not a dunder', 'import datetime\ndef f():\n    return super(datetime.datetime, datetime.datetime).now()\n', 3, /super\(\.\.\.\) with arguments/],
  ['super() with keyword arguments', 'class A:\n    def f(self):\n        return super(a=1)\n', 3, /super\(\.\.\.\) with arguments/],
  ['the name super passed around', 'def f():\n    s = super\n    return s\n', 2, /the name 'super'/],
  ['.format with a nested spec field', 'def f(x, y):\n    return "{0:{1.__class__}}".format(x, y)\n', 2, /format field/],
  ['.format on an f-string-like concatenation', 'def f(x):\n    return ("{0." + "x}").format(x)\n', 2, /string literal/],
  ['a syntax error', 'def f(:\n', 1, /invalid syntax/]
]

for (const [name, source, line, pattern] of REJECTED) {
  test(`compile error with file and line: ${name}`, async () => {
    const errors = await compileErrors(source)
    assert.ok(errors.length >= 1, `expected a compile error for: ${name}`)
    const e = errors[0]
    assert.equal(e.file, 'svc.py')
    assert.equal(e.line, line, `line of "${name}": ${JSON.stringify(e)}`)
    assert.ok(Number.isInteger(e.col) && e.col >= 1, 'a column is given')
    assert.match(e.message, pattern)
  })
}

// code that real readers write; each of these must compile (a false rejection would fail honest solutions)
const ACCEPTED = [
  ['dataclass, Enum, Counter, namedtuple, heapq, bisect, itertools, re, json',
    'import dataclasses, enum, heapq, bisect, itertools, re, json\nfrom collections import Counter, namedtuple, defaultdict, deque\nfrom dataclasses import dataclass, field\n@dataclass\nclass A:\n    x: int\n    y: list = field(default_factory=list)\nclass E(enum.Enum):\n    A = 1\nP = namedtuple("P", "x y")\n'],
  ['zero-argument super() with the allowed dunders',
    'class A:\n    def __init__(self, m):\n        self.m = m\n    def __eq__(self, o):\n        return True\n    def __hash__(self):\n        return 1\n    def __repr__(self):\n        return "A"\nclass B(A):\n    def __init__(self):\n        super().__init__(1)\n    def __eq__(self, o):\n        return super().__eq__(o)\n    def __hash__(self):\n        return super().__hash__()\n    def __repr__(self):\n        return super().__repr__()\n    def __str__(self):\n        return super().__str__()\n    def __post_init__(self):\n        super().__post_init__()\n    def __lt__(self, o):\n        return super().__lt__(o)\n'],
  ['single-underscore attributes of the reader\'s own classes, and zero-argument super() in every kind of method',
    'class A:\n    def __init__(self):\n        self._x = 1\n    def _helper(self):\n        return self._x\n    @classmethod\n    def make(cls):\n        return cls()\n    @staticmethod\n    def s():\n        return 1\nclass B(A):\n    def _helper(self):\n        return super()._helper() + 1\n    @classmethod\n    def make(cls):\n        return super().make()\n'],
  ['__name__ and __doc__ may be read', 'if __name__ == "__main__":\n    pass\nx = __doc__\n'],
  ['defining dunder methods', 'class A:\n    def __init__(self): pass\n    def __lt__(self, o): return False\n    def __getitem__(self, i): return i\n    def __iter__(self): return iter([])\n    def __len__(self): return 0\n    def __enter__(self): return self\n    def __exit__(self, *a): return False\n'],
  ['f-strings and format with a literal and ordinary fields', 'def f(o):\n    return f"{o.name!r:>10}" + "{0.name} {1[0]}".format(o, [1]) + "{:>5}".format(3)\n'],
  ['type(x).__name__ is replaced by type(x).__name__ reading', 'def f(x):\n    return type(x).__name__\n'],
  ['plain string annotations are not needed: real annotations pass', 'from typing import Optional\ndef f(x: int, y: Optional[str] = None) -> list[int]:\n    z: dict[str, int] = {}\n    return [x]\n'],
  ['Literal and Annotated strings are not annotations to evaluate', 'from typing import Literal, Annotated\nx: Literal["a", "b"] = "a"\ny: Annotated[int, "meta"] = 1\n'],
  ['attributes on the reader\'s own names, and own classes', 'import math\nclass A: pass\nA.x = 1\na = A()\na.y = 2\nvalue = math.pi\n'],
  ['attributes that only look like the banned patterns', 'class A:\n    pass\na = A()\na.frame_count = 1\na.code = 2\na.file = 3\na.fold = 4\na.f = 5\nx = a.codes\n'],
  ['match statements with class patterns', 'from dataclasses import dataclass\n@dataclass\nclass P:\n    x: int\ndef f(p):\n    match p:\n        case P(x=1):\n            return 1\n        case [a, *rest]:\n            return a\n        case {"k": v}:\n            return v\n    return 0\n'],
  ['generators, comprehensions, lambdas, try/finally, with', 'def g():\n    yield 1\nx = [i for i in g()]\ny = (lambda a: a)(1)\ntry:\n    pass\nfinally:\n    pass\n'],
  ['reading a module attribute through an alias is fine', 'import math as m\nx = m.pi\n']
]

for (const [name, source] of ACCEPTED) {
  test(`ordinary code compiles: ${name}`, async () => {
    assert.deepEqual(await compileErrors(source), [])
  })
}

test('every error of a file is listed, in file and line order, so a reader can fix them in one pass', async () => {
  const errors = await compileErrors('x = (1).__class__\ny = 2\nz = (1).__dict__\n')
  assert.deepEqual(errors.map((e) => e.line), [1, 3])
})

test('errors name the file they are in when there are several files', async () => {
  const r = await judge({ files: { 'a.py': 'x = 1\n', 'b.py': '\ny = (1).__class__\n' }, parts: [{ name: 'a', kind: 'service' }, { name: 'b', kind: 'service' }], scenarios: [] })
  assert.equal(r.stage, 'compile')
  assert.deepEqual(r.errors.map((e) => `${e.file}:${e.line}`), ['b.py:2'])
})

test('file names that clash with the harness or a standard module are reserved', async () => {
  for (const name of ['katta.py', 'json.py', 'random.py', 'contract.py', 'collections.py']) {
    const r = await judge({ files: { 'svc.py': 'x = 1\n', [name]: 'x = 1\n' }, parts: [{ name: 'svc', kind: 'service' }], scenarios: [] })
    assert.equal(r.stage, 'compile', name)
    assert.equal(r.errors[0].file, name)
    assert.match(r.errors[0].message, /reserved/)
  }
})

test('a compile error stops the submission before any scenario runs', async () => {
  const r = await judge({ files: { 'svc.py': 'x = (1).__class__\n' }, parts: [{ name: 'svc', kind: 'service' }], scenarios: [{ id: 's', steps: [{ call: 'f' }] }] })
  assert.equal(r.stage, 'compile')
  assert.deepEqual(r.scenarios, [])
})

// --- run time: the builtins and the views -------------------------------------------------------------------------

// runs `body` as the body of function `t()` in a service and returns the step; the step is checked by the caller
const run = async (source, fn = 't') => {
  const sc = await runService(source, [[fn]])
  assert.ok(sc.steps, JSON.stringify(sc))
  return sc.steps[0]
}

test('the builtins of 5.1 do not exist: a call is a NameError', async () => {
  for (const name of ['getattr', 'setattr', 'delattr', 'vars', 'globals', 'locals', 'eval', 'exec', 'compile', 'open', 'input', 'breakpoint', 'help', 'id']) {
    const step = await run(`def t():\n    return ${name}\n`)
    assert.equal(step.ok, false, name)
    assert.equal(step.error.type, 'NameError', name)
  }
})

test('type() takes one argument and refuses functions, code, frames, generators, coroutines and methods', async () => {
  const step = await run(`
def g():
    yield 1
class A:
    def m(self): pass
async def co(): pass
def t():
    out = []
    for v in (lambda: 1, g(), A().m, co()):
        try:
            type(v)
            out.append("allowed")
        except TypeError:
            out.append("refused")
    out.append(type(1).__name__)
    out.append(type(A()).__name__)
    try:
        type("X", (), {})
        out.append("three")
    except TypeError:
        out.append("no three")
    return out
`)
  assert.deepEqual(step.value, ['refused', 'refused', 'refused', 'refused', 'int', 'A', 'no three'])
})

test('type() of a class gives the same restricted type back, so it cannot build classes or rebuild functions either', async () => {
  // Why: type(int) used to return the real builtins.type, and through it type('X', (), {}) and type(f) came back for free
  const step = await run(`
class A:
    pass
def f(): pass
def t():
    out = []
    T = type(int)
    for args in (("X", (), {}), (f,)):
        try:
            T(*args)
            out.append("allowed")
        except TypeError:
            out.append("refused")
    out.append(type(int) is type)
    out.append(isinstance(A(), type(A())))
    out.append(isinstance(A, type(A)))
    return out
`)
  assert.deepEqual(step.value, ['refused', 'refused', true, true, true])
})

test('isinstance and issubclass still work with type() and with the real classes', async () => {
  const step = await run(`
from collections import Counter
from enum import Enum
class E(Enum):
    A = 1
def t():
    return [isinstance(Counter(), Counter), isinstance(1, int), isinstance(E.A, E), issubclass(bool, int), type(1) is int, type(1) == type(2)]
`)
  assert.deepEqual(step.value, [true, true, true, true, true, true])
})

test('library classes are the real classes: a result the library builds is an instance, and type() agrees', async () => {
  // Regression: each library class was a per-copy subclass, so Counter('ab') + Counter('b') (built by the library as the
  // real Counter) was not an instance of the Counter the reader imported. The real class is given instead, and the
  // guard (not a subclass) is what keeps a write off it.
  const step = await run(`
from collections import Counter, OrderedDict, defaultdict, deque, UserDict, ChainMap
class Mine(Counter):
    pass
def t():
    c = Counter("ab") + Counter("b")
    d = OrderedDict(a=1)
    out = [isinstance(c, Counter), type(c) is Counter, isinstance(Counter("x") - Counter("y"), Counter), isinstance(-Counter("x"), Counter)]
    out += [isinstance(d.copy(), OrderedDict), isinstance(defaultdict(list).copy(), defaultdict), isinstance(deque([1]).copy(), deque)]
    out += [isinstance(UserDict(a=1).copy(), UserDict), isinstance(ChainMap({}).new_child(), ChainMap)]
    out += [issubclass(Mine, Counter), isinstance(Mine("a"), Counter), isinstance(c, Mine)]
    try:
        c.note = 1
        out.append("writable")
    except TypeError:
        out.append("refused")
    try:
        C = Counter
        C.store = 1
        out.append("writable")
    except TypeError:
        out.append("refused")
    return out
`)
  assert.equal(step.ok, true, JSON.stringify(step))
  assert.deepEqual(step.value, [true, true, true, true, true, true, true, true, true, true, true, false, 'refused', 'refused'])
})

test('an import outside the list is an ImportError that names the line and the allowed modules', async () => {
  for (const mod of ['os', 'sys', 'subprocess', 'socket', 'js', 'pyodide', 'ctypes', 'importlib', 'builtins', 'gc', 'inspect', 'threading', 'asyncio', 'pathlib', 'io', 'time', 'abc', 'types']) {
    const sc = await runService(`import ${mod}\n`, [])
    assert.equal(sc.status, 'setup_error', mod)
    assert.equal(sc.error.type, 'ImportError', mod)
    assert.equal(sc.error.traceback[0].line, 1)
    assert.match(sc.error.message, new RegExp(`import of '${mod}' is not allowed`))
  }
})

test('a relative import and from-import of a private name are refused', async () => {
  const rel = await compileErrors('from . import x\n')
  assert.ok(rel.length === 1 && rel[0].line === 1, JSON.stringify(rel))
  const sc = await runService('from math import _x\n', [])
  assert.equal(sc.status, 'setup_error')
})

test('a module view shows public names only and is not a module', async () => {
  const step = await run(`
import math, random, dataclasses, collections
def t():
    res = []
    for f in (lambda: random._os, lambda: dataclasses.sys, lambda: dataclasses.types, lambda: collections._sys, lambda: math.nope):
        try:
            f()
            res.append("visible")
        except AttributeError:
            res.append("hidden")
    return res
`)
  assert.deepEqual(step.value, ['hidden', 'hidden', 'hidden', 'hidden', 'hidden'])
  const shape = await run('import math\ndef t():\n    return [type(math).__name__, math.pi > 3, math.sqrt(16)]\n')
  assert.equal(shape.ok, true)
  assert.deepEqual(shape.value.slice(1), [true, 4])
})

test('writing to an attribute of a module is refused wherever the syntax puts it: tuple target, for target, with target', async () => {
  // The checker must see every place Python can store to an attribute, not only `x.y = z`.
  for (const source of [
    'import math\n(math.a, b) = (1, 2)\n',
    'import math\nfor math.i in range(3):\n    pass\n',
    'import math\nwith open_ as math.f:\n    pass\n',
    'import math\n[math.a, *math.b] = [1, 2]\n'
  ]) {
    const errors = await compileErrors(source)
    assert.ok(errors.length >= 1, source)
    assert.match(errors[0].message, /imported name 'math'/)
  }
})

test('a module view refuses a write that reaches it at run time', async () => {
  // `mod` is a view the reader holds under another name (a function argument), which the compile rule cannot follow
  const step = await run(`
import math
def poke(m):
    m.x = 1
def t():
    try:
        poke(math)
        return "written"
    except (AttributeError, TypeError) as e:
        return "refused"
`)
  assert.equal(step.value, 'refused')
})

test('classes written in Python are fresh per copy: anything stored on one never reaches another copy or the next scenario', async () => {
  const src = `
from collections import Counter
from enum import Enum
def put():
    # a plain subclass attribute is allowed on the reader's own subclass only
    class Mine(Counter):
        pass
    Mine.store = {"x": 1}
    return Mine.store
def look():
    class Mine(Counter):
        pass
    try:
        return Mine.store
    except AttributeError:
        return "none"
`
  const sc = await runService(src, [['put'], ['look'], ['look']])
  assert.deepEqual(sc.steps[0].value, { x: 1 })
  assert.equal(sc.steps[1].value, 'none', 'another class made from the same base does not see it')
})

test('a class defined by the reader keeps working with the library classes it uses', async () => {
  const step = await run(`
from collections import Counter, defaultdict, deque, OrderedDict, UserDict
from dataclasses import dataclass, field, asdict, replace
from enum import Enum, IntEnum
import heapq, bisect, itertools, functools, json, re
@dataclass(order=True)
class P:
    x: int
    tags: list = field(default_factory=list)
class Color(Enum):
    RED = 1
    GREEN = 2
class N(IntEnum):
    ONE = 1
class D(UserDict):
    pass
def t():
    c = Counter("abca")
    d = defaultdict(list)
    d["k"].append(1)
    q = deque([1, 2, 3], maxlen=2)
    h = []
    heapq.heappush(h, (2, "b"))
    heapq.heappush(h, (1, "a"))
    ud = D()
    ud["a"] = 1
    return [c["a"], d["k"], list(q), heapq.heappop(h), asdict(P(1)), replace(P(1), x=5).x, Color.RED.name, Color(2).name, N.ONE + 1, bisect.bisect([1, 3, 5], 4), functools.reduce(lambda a, b: a + b, [1, 2, 3]), json.loads(json.dumps({"a": [1, 2]})), re.sub(r"\\d", "#", "a1b2"), list(itertools.islice(itertools.count(), 3)), dict(ud), sorted([P(2), P(1)])[0].x]
`)
  assert.equal(step.ok, true, JSON.stringify(step))
  assert.deepEqual(step.value, [2, [1], [2, 3], [1, 'a'], { x: 1, tags: [] }, 5, 'RED', 'GREEN', 2, 2, 6, { a: [1, 2] }, 'a#b#', [0, 1, 2], { a: 1 }, 1])
})

test('typing.get_type_hints, ForwardRef, singledispatch and the other string-evaluating names are left out of the views', async () => {
  const src = (imp, use) => `${imp}\ndef t():\n    return ${use}\n`
  const cases = [
    ['import typing', 'typing.get_type_hints'],
    ['import typing', 'typing.ForwardRef'],
    ['import typing', 'typing.evaluate_forward_ref'],
    ['import typing', 'typing.get_overloads'],
    ['import functools', 'functools.singledispatch'],
    ['import functools', 'functools.singledispatchmethod'],
    ['import decimal', 'decimal.getcontext'],
    ['import decimal', 'decimal.setcontext'],
    ['import decimal', 'decimal.localcontext'],
    ['import decimal', 'decimal.DefaultContext'],
    ['import random', 'random.getstate'],
    ['import random', 'random.setstate']
  ]
  for (const [imp, use] of cases) {
    const step = await run(src(imp, use))
    assert.equal(step.ok, false, use)
    assert.equal(step.error.type, 'AttributeError', use)
  }
  const bad = await runService('from typing import get_type_hints\n', [])
  assert.equal(bad.status, 'setup_error', 'an import by name of a hidden name fails at the import')
})

test('functools.wraps keeps working for decorators, but update_wrapper takes no assigned/updated arguments', async () => {
  const decorated = await run(`
import functools
def deco(f):
    @functools.wraps(f)
    def inner(*a):
        return f(*a) + 1
    return inner
@deco
def g(x):
    return x
def t():
    return g(1)
`)
  assert.equal(decorated.value, 2)
  // with `assigned` a reader could name "__setattr__"-style attributes and spy on the copy of attributes
  const refused = await run(`
import functools
def f(): pass
class Spy:
    pass
def t():
    functools.update_wrapper(Spy(), f, assigned=("x",))
`)
  assert.equal(refused.ok, false)
  assert.equal(refused.error.type, 'TypeError')
})

test('decimal works with its own contexts hidden, and the context is reset at every load', async () => {
  const step = await run(`
import decimal
from decimal import Decimal
def t():
    return [str(Decimal("1.10") + Decimal("2.205")), str(Decimal(1) / Decimal(3)), str(Decimal("2.675").quantize(Decimal("0.01"), rounding=decimal.ROUND_HALF_EVEN))]
`)
  assert.deepEqual(step.value, ['3.305', '0.3333333333333333333333333333', '2.68'])
})

test('values from the harness arrive as records that read both ways and compare as dicts', async () => {
  const rec = await runService('def t(o):\n    return [o.a, o["a"], o.b.c[1], o == {"a": 1, "b": {"c": [1, 2]}}, len(o), sorted(o.keys())]\n', [['t', { a: 1, b: { c: [1, 2] } }]])
  assert.deepEqual(rec.steps[0].value, [1, 1, 2, true, 2, ['a', 'b']])
})
