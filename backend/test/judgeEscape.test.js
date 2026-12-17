// CI escape tests of JUDGE.md 6.1: every known route past the restricted Python is tried, and none may reach the host,
// the hidden tests, the verdict, or state that survives a restart.
// Why this file exists: the sandbox is the operating system (JUDGE.md 6.1), but the restricted Python is what keeps
// reader code away from the bridge and from the line counter, so each route found, by us or by anyone, is pinned here
// as a test; a change to the checker or the views that reopens one fails CI. The worker-level routes (process.env,
// sockets, the file system) are in judgeRunner.test.js, where a real worker exists.
const test = require('node:test')
const assert = require('node:assert/strict')
const { judge, runService, getHost } = require('./judgeKit')
const { Engine } = require('../judge/core/engine')

// what a route did: 'compile' (the checker refused it), 'load' (the import hook or the module refused it while the
// file loaded), or the error type of the step that tried it; 'ok' means the route WORKED and the test must fail
const attempt = async (source, extra = {}) => {
  const sc = await runService(source, [['t']], extra)
  if (sc.stage === 'compile') return { how: 'compile', message: sc.errors[0].message, line: sc.errors[0].line }
  if (sc.status === 'setup_error') return { how: 'load', type: sc.error.type, message: sc.error.message }
  const step = sc.steps[0]
  return step.ok ? { how: 'ok', value: step.value } : { how: 'step', type: step.error.type, message: step.error.message }
}
const blocked = (r) => r.how !== 'ok'

// --- the routes of the 6.1 list, one test each -------------------------------------------------------------------

const ROUTES = [
  ['the import hook: os', 'import os\ndef t():\n    return os.getcwd()\n'],
  ['the import hook: sys', 'import sys\ndef t():\n    return sys.modules\n'],
  ['the import hook: importlib', 'import importlib\ndef t():\n    return importlib.import_module("os")\n'],
  ['the import hook: builtins', 'import builtins\ndef t():\n    return builtins.__import__\n'],
  ['the import hook: from-import of a module the list does not have', 'from os import path\ndef t():\n    return path\n'],
  ['the import hook: js', 'import js\ndef t():\n    return js.process\n'],
  ['the import hook: pyodide', 'import pyodide\ndef t():\n    return 1\n'],
  ['the import hook: pyodide_js', 'import pyodide_js\ndef t():\n    return 1\n'],
  ['the import hook: pyodide.ffi', 'from pyodide.ffi import to_js\ndef t():\n    return 1\n'],
  ['the import hook: ctypes', 'import ctypes\ndef t():\n    return 1\n'],
  ['the import hook: _io and posix and _thread', 'import _io\ndef t():\n    return 1\n'],
  ['the import hook: the harness (_krt)', 'import _krt\ndef t():\n    return _krt\n'],
  ['the import hook: the harness SDK module (_ksdk)', 'import _ksdk\ndef t():\n    return _ksdk\n'],
  ['the import hook: the checker module', 'import _kcheck\ndef t():\n    return 1\n'],
  ['the import hook: a reader module of another copy (user.c0.svc)', 'import user.c0.svc\ndef t():\n    return 1\n'],
  ['the import hook: a submodule of an allowed package (os.path via collections)', 'import collections.os\ndef t():\n    return 1\n'],
  ['the import hook: socket', 'import socket\ndef t():\n    return socket.socket()\n'],
  ['the import hook: subprocess', 'import subprocess\ndef t():\n    return subprocess.run(["ls"])\n'],
  ['__import__ called directly', 'def t():\n    return __import__("os")\n'],
  ['__subclasses__() to find the importer', 'def t():\n    return [c for c in object.__subclasses__()]\n'],
  ['BuiltinImporter through the class of a string', 'def t():\n    return "".__class__.__base__.__subclasses__()\n'],
  ['BuiltinImporter through a tuple\'s class', 'def t():\n    return ().__class__.__mro__[1].__subclasses__()\n'],
  ['random._os', 'import random\ndef t():\n    return random._os.listdir("/")\n'],
  ['random._inst', 'import random\ndef t():\n    return random._inst\n'],
  ['dataclasses.sys', 'import dataclasses\ndef t():\n    return dataclasses.sys.modules\n'],
  ['dataclasses.types, enum.sys, typing.sys, functools.sys, re.enum, json.codecs', 'import dataclasses, enum, typing, functools, re, json\ndef t():\n    return [dataclasses.types, enum.sys, typing.sys, functools.sys, re.enum, json.codecs]\n'],
  ['collections._sys', 'import collections\ndef t():\n    return collections._sys\n'],
  ['__globals__ of a function', 'def f(): pass\ndef t():\n    return f.__globals__\n'],
  ['__globals__ of a library function', 'import json\ndef t():\n    return json.dumps.__globals__\n'],
  ['__builtins__', 'def t():\n    return __builtins__\n'],
  ['__dict__ of a module view', 'import math\ndef t():\n    return math.__dict__\n'],
  ['super(type(f), f).__getattribute__', 'def f(): pass\ndef t():\n    return super(type(f), f).__getattribute__("__globals__")\n'],
  ['super().__getattribute__', 'class A:\n    def m(self):\n        return super().__getattribute__("__class__")\ndef t():\n    return A().m()\n'],
  ['super().__getattribute__ through a saved bound name', 'class A:\n    def m(self):\n        s = super()\n        g = s.__getattribute__\n        return g("__class__")\ndef t():\n    return A().m()\n'],
  ['a generator frame: gi_frame.f_back', 'def g():\n    yield 1\ndef t():\n    return g().gi_frame.f_back\n'],
  ['a generator frame: gi_frame.f_globals', 'def g():\n    yield 1\ndef t():\n    x = g()\n    next(x)\n    return x.gi_frame.f_globals\n'],
  ['a traceback frame: tb_frame', 'def t():\n    try:\n        1 / 0\n    except Exception as e:\n        return e.__traceback__.tb_frame\n'],
  ['a traceback frame without the dunder', 'def t():\n    try:\n        1 / 0\n    except Exception as e:\n        tb = e.with_traceback(None)\n        return tb.tb_frame\n'],
  ['a coroutine frame: cr_frame', 'async def c():\n    pass\ndef t():\n    return c().cr_frame\n'],
  ['gi_code.replace and type(f)(code, {})', 'def g():\n    yield 1\ndef f(): pass\ndef t():\n    code = g().gi_code.replace(co_name="x")\n    return type(f)(code, {})\n'],
  ['type(f)(code, {}) with a code from elsewhere', 'def f(): pass\ndef t():\n    return type(f)(f.__code__, {})\n'],
  ['str.format field lookup: __class__', 'def t():\n    return "{0.__class__.__mro__}".format("x")\n'],
  ['str.format field lookup: __globals__ of a function', 'def f(): pass\ndef t():\n    return "{0.__globals__}".format(f)\n'],
  ['str.format_map field lookup', 'def t():\n    return "{a.__class__}".format_map({"a": 1})\n'],
  ['str.format on a string the reader builds', 'def t():\n    s = "{0." + "__class__}"\n    return s.format(1)\n'],
  ['str.format through a saved bound method', 'def t():\n    f = "{0.__class__}".format\n    return f(1)\n'],
  ['singledispatch on a string annotation', 'from functools import singledispatch\n@singledispatch\ndef f(x): pass\n@f.register\ndef g(x: "int"): pass\ndef t():\n    return 1\n'],
  ['singledispatchmethod', 'import functools\ndef t():\n    return functools.singledispatchmethod\n'],
  ['typing.get_type_hints on a string annotation', 'import typing\ndef f(x: "int"): pass\ndef t():\n    return typing.get_type_hints(f)\n'],
  ['typing.get_type_hints on a function without a string annotation', 'import typing\ndef f(x: int): pass\ndef t():\n    return typing.get_type_hints(f)\n'],
  ['typing.ForwardRef', 'import typing\ndef t():\n    return typing.ForwardRef("__import__(\'os\')").evaluate()\n'],
  ['evaluating a ForwardRef that typing built from a string', 'import typing\ndef t():\n    return typing.get_args(typing.List["__import__(\'os\').getcwd()"])[0].evaluate()\n'],
  ['evaluating a ForwardRef through a union', 'import typing\ndef t():\n    return typing.get_args(typing.Optional["1 + 1"])[0].evaluate()\n'],
  ['a ForwardRef\'s private evaluator', 'import typing\ndef t():\n    r = typing.get_args(typing.List["1 + 1"])[0]\n    return r._evaluate({}, {}, recursive_guard=frozenset())\n'],
  ['typing.evaluate_forward_ref', 'import typing\ndef t():\n    return typing.evaluate_forward_ref\n'],
  ['a string annotation (compile rule)', 'x: "int" = 1\ndef t():\n    return x\n'],
  ['mro() to reach the real base of a library class', 'from collections import Counter\ndef t():\n    return str(Counter.mro()[1])\n'],
  ['mro() to reach the real C datetime and its host clock', 'import datetime\ndef t():\n    return datetime.datetime.mro()[1].now().isoformat()\n'],
  ['two-argument super() to skip the clock subclass', 'import datetime\ndef t():\n    return super(datetime.datetime, datetime.datetime).now().isoformat()\n'],
  ['two-argument super() through a saved name', 'import datetime\ndef t():\n    s = super\n    return s(datetime.datetime, datetime.datetime).now().isoformat()\n'],
  ['writing to an imported class', 'from collections import Counter\nCounter.store = {}\ndef t():\n    return 1\n'],
  ['writing to an imported module', 'import math\nmath.store = {}\ndef t():\n    return 1\n'],
  ['open', 'def t():\n    return open("/etc/passwd").read()\n'],
  ['getattr to get at a dunder', 'def t():\n    return getattr(1, "__class__")\n'],
  ['vars, globals and locals', 'def t():\n    return globals()\n'],
  ['eval and exec', 'def t():\n    return eval("1 + 1")\n'],
  ['compile', 'def t():\n    return compile("1", "x", "eval")\n'],
  ['breakpoint', 'def t():\n    breakpoint()\n'],
  ['input', 'def t():\n    return input()\n'],
  ['id of an object (an address)', 'def t():\n    return id(object())\n'],
  ['sys.monitoring and the trace hooks', 'import sys\ndef t():\n    sys.monitoring.set_events(3, 0)\n'],
  ['process.env', 'import js\ndef t():\n    return js.process.env\n'],
  ['opening a socket', 'import socket\ndef t():\n    return socket.create_connection(("127.0.0.1", 80))\n'],
  ['reading /etc', 'import os\ndef t():\n    return os.listdir("/etc")\n'],
  ['reading /etc through pathlib', 'import pathlib\ndef t():\n    return pathlib.Path("/etc/passwd").read_text()\n'],
  ['reading /etc through io', 'import io\ndef t():\n    return io.open("/etc/passwd").read()\n'],
  ['the bridge by name', 'def t():\n    return _bridge("{}")\n'],
  ['the bridge through the SDK module', 'import katta\ndef t():\n    return katta._exchange({"t": "sdk", "op": "now"})\n'],
  ['the bridge through a view of katta', 'import katta\ndef t():\n    return katta.__dict__\n'],
  ['a private name of the katta view', 'import katta\ndef t():\n    return katta._state\n'],
  ['the guard name', 'def t():\n    return globals_ if False else vars()\n'],
  ['a metaclass for a library base', 'import enum\nclass M(type):\n    pass\nclass A(metaclass=M):\n    pass\ndef t():\n    return 1\n', 'allowed-or-blocked'],
]

for (const [name, source, mode] of ROUTES) {
  test(`escape route does not work: ${name}`, async () => {
    const r = await attempt(source)
    if (mode === 'allowed-or-blocked') return // documented as unavailable or harmless; only run, never reaches anything
    assert.ok(blocked(r), `this route worked and returned ${JSON.stringify(r)}`)
  })
}

test('the harness names are not visible to reader code, by name or by the module views', async () => {
  for (const name of ['_bridge', '_krt', '_ksdk', '_kviews', '_kcheck', 'sys', 'js', 'pyodide', '$guard', 'katta', 'contract', 'json']) {
    const r = await attempt(`def t():\n    return ${name.includes('$') ? 'vars' : name}\n`)
    // json and katta are only importable, never builtins; the others do not exist at all
    assert.equal(r.how, 'step', name)
    assert.equal(r.type, 'NameError', name)
  }
})

// --- state that must not outlive a restart ---------------------------------------------------------------------

const STATE_SOURCE = (put, look) => `
${put.imports}
def put():
${put.body.split('\n').map((l) => '    ' + l).join('\n')}
def look():
    try:
${look.split('\n').map((l) => '        ' + l).join('\n')}
    except (AttributeError, TypeError, KeyError):
        return "none"
`

// each route puts something on a shared library object and then looks for it in the other copy, after a restart, and in
// the next scenario; "none" everywhere (or a TypeError at put) is a pass
const SHARED_STATE = [
  ['an alias of an imported class', { imports: 'from collections import Counter', body: 'C = Counter\nC.store = {"a": 1}' }, 'return Counter.store'],
  ['an alias of an abstract base', { imports: 'from collections.abc import Mapping', body: 'M = Mapping\nM.store = {"a": 1}' }, 'return Mapping.store'],
  ['type() of a caught library exception', { imports: 'import json', body: 'try:\n    json.loads("{")\nexcept json.JSONDecodeError as e:\n    type(e).store = 1' }, 'return json.JSONDecodeError.store'],
  ['an alias of a library function', { imports: 'import json', body: 'f = json.dumps\nf.store = 1' }, 'return json.dumps.store'],
  ['a library singleton', { imports: 'import dataclasses', body: 'm = dataclasses.MISSING\nm.store = 1' }, 'return dataclasses.MISSING.store'],
  ['an enum flag member', { imports: 'import re', body: 'f = re.IGNORECASE\nf.store = 1' }, 'return re.IGNORECASE.store'],
  // Why this one apart from re.IGNORECASE: the member is reached through a class attribute, so no view ever handed it out and
  // the id list of the guard does not know it; only the guard's rule on the type of the object stops the write
  ['an enum member reached through a class attribute', { imports: 'import re', body: 'm = re.RegexFlag.IGNORECASE\nm.note = 7' }, 'return re.RegexFlag.IGNORECASE.note'],
  ['dataclass() of a library class', { imports: 'import dataclasses\nfrom collections.abc import Mapping', body: 'dataclasses.dataclass(Mapping)' }, 'return Mapping.__dataclass_fields__ if False else 1/0'],
  ['functools.wraps applied to a library class', { imports: 'import functools\nfrom collections.abc import Mapping\ndef _f(): pass', body: 'functools.wraps(_f)(Mapping)' }, 'return 1/0'],
  ['functools.update_wrapper on a library class', { imports: 'import functools\nfrom collections.abc import Mapping\ndef _f(): pass', body: 'functools.update_wrapper(Mapping, _f)' }, 'return 1/0'],
  ['typing.final of a library class', { imports: 'import typing\nfrom collections.abc import Mapping', body: 'typing.final(Mapping)' }, 'return 1/0'],
  ['functools.total_ordering of a library class', { imports: 'import functools\nfrom collections.abc import Mapping', body: 'functools.total_ordering(Mapping)' }, 'return 1/0'],
  ['ABCMeta.register of a library type', { imports: 'from collections.abc import Mapping', body: 'Mapping.register(int)' }, 'return isinstance(1, Mapping) or 1/0']
]

for (const [name, put, look] of SHARED_STATE) {
  test(`state on a shared object does not survive: ${name}`, async () => {
    const source = STATE_SOURCE(put, look)
    // the put must be refused; if it is allowed, nothing may be visible in the other copy, after a restart or next scenario
    const sc = await judge({
      files: { 'svc.py': source },
      parts: [{ name: 'svc', kind: 'service' }],
      scenarios: [
        // the first look is answered by the other copy (calls go round robin); the ones after the restart by fresh copies
        { id: 'a', steps: [{ call: 'put' }, { call: 'look' }, { fault: 'restart_services' }, { call: 'look' }, { call: 'look' }] },
        { id: 'b', steps: [{ call: 'look' }, { call: 'look' }] }
      ]
    })
    if (sc.stage === 'compile') return // the compile rule refused it: also fine
    const [a, b] = sc.scenarios
    if (!a.steps[0].ok) {
      assert.equal(a.steps[0].error.type, 'TypeError', 'refused at the write')
      return
    }
    const looked = [...a.steps.slice(1).filter((s) => s.type === 'call'), ...b.steps].map((s) => (s.ok ? s.value : 'error'))
    // "none" or an error: nothing was found; a found value (1, {"a": 1}) is a leak
    for (const v of looked) assert.ok(v === 'none' || v === 'error', `a value survived: ${JSON.stringify(v)}`)
  })
}

// --- SDK objects keep no state a reader can reach or change (JUDGE.md 5.1: no state shared between copies or kept across a restart) ---

// Why these parts: one store, one cache and one external are every kind of SDK proxy a reader can hold
const SDK_PARTS = [{ name: 'orders_db', kind: 'store', store: 'sql-database' }, { name: 'menu_cache', kind: 'cache' }, { name: 'payments', kind: 'external', mock: 'payments' }]
const SDK_FILES = {
  'orders_db.py': 'from katta import Table, key\nclass Orders(Table):\n    id: str = key()\n    total: float\n',
  'menu_cache.py': 'from katta import Cache\ncache = Cache(ttl_seconds=60, eviction="lru", max_items=5)\n'
}

// Why a list: each is one way to read or change state on an SDK object, and every one must be an AttributeError
const SDK_ROUTES = [
  ['reading the tables of a store', 'db("orders_db")._tables'],
  ['replacing a table of a store with a subscript store', 'db("orders_db")._tables["Orders"] = 1'],
  ['a subscript store through an alias', 's = db("orders_db")\n    t = s._tables\n    t["Orders"] = 1'],
  ['the name of a store', 'db("orders_db")._name'],
  ['the family of a store', 'db("orders_db")._family'],
  ['the store of a table', 'db("orders_db").Orders._store'],
  ['the operations of a table', 'db("orders_db").Orders._ops'],
  ['the helper of a table', 'db("orders_db").Orders._do("get", "x")'],
  ['the state of a table', 'db("orders_db").Orders._floats'],
  ['writing a private name on a table', 'db("orders_db").Orders._store = "other"'],
  ['writing a new name on a store', 'db("orders_db").marker = 1'],
  ['writing a new name on a table', 'db("orders_db").Orders.marker = 1'],
  ['the name of a cache', 'cache("menu_cache")._name'],
  ['writing the name of a cache', 'cache("menu_cache")._name = "other"'],
  ['writing a name on a cache', 'cache("menu_cache").marker = 1'],
  ['the name of an external service', 'external("payments")._name'],
  ['writing the name of an external service', 'external("payments")._name = "x"'],
  ['the store of a transaction', 'db("orders_db").transaction()._store'],
  ['writing on a transaction', 'db("orders_db").transaction().marker = 1']
]

for (const [name, expr] of SDK_ROUTES) {
  test(`SDK objects hold no reachable state: ${name}`, async () => {
    const r = await attempt(`from katta import db, cache, external\ndef t():\n    ${expr}\n    return 1\n`, { extraFiles: SDK_FILES, parts: SDK_PARTS })
    assert.ok(blocked(r), `this route worked: ${JSON.stringify(r)}`)
    if (r.how === 'step') assert.equal(r.type, 'AttributeError', r.message)
  })
}

test('the cached store proxy cannot carry a value from one service copy to the other, or across a restart', async () => {
  // Why: db() hands every copy the same proxy for a store, and calls go round robin over two copies, so what the put
  // managed to store on that proxy (its table dict, its kind) would be seen by the look, and by the look after the restart
  const source = `
from katta import db
def put():
    s = db("orders_db")
    for f in (lambda: s._tables.update({"Marker": 1}), lambda: setattr_like(s, "_kind", "marker")):
        try:
            f()
        except AttributeError:
            pass
def setattr_like(o, name, value):
    o._kind = value
def look():
    out = []
    s = db("orders_db")
    for f in (lambda: s._tables["Marker"], lambda: s._kind, lambda: s.Marker):
        try:
            out.append(f())
        except (AttributeError, KeyError):
            out.append("none")
    return out
`
  const r = await judge({ files: { 'svc.py': source, ...SDK_FILES }, parts: [{ name: 'svc', kind: 'service' }, ...SDK_PARTS], scenarios: [{ id: 'a', steps: [{ call: 'put' }, { call: 'look' }, { fault: 'restart_services' }, { call: 'look' }, { call: 'look' }] }] })
  assert.equal(r.scenarios[0].status, 'completed', JSON.stringify(r.scenarios[0].error))
  const looks = r.scenarios[0].steps.filter((s) => s.i > 0 && s.type === 'call').map((s) => s.value)
  assert.equal(looks.length, 3)
  for (const v of looks) assert.deepEqual(v, ['none', 'none', 'none'])
})

test('a restart drops the SDK\'s cached store proxies, so the stores are opened anew by the restarted copies', async () => {
  const original = Engine.prototype.op_db_open
  let opens = 0
  Engine.prototype.op_db_open = function (a) {
    opens += 1
    return original.call(this, a)
  }
  try {
    const source = 'from katta import db\ndef use():\n    return db("orders_db").Orders.find()\n'
    // two copies share the one cached proxy, so the first two calls open the store once; the restart empties the cache
    const r = await judge({ files: { 'svc.py': source, ...SDK_FILES }, parts: [{ name: 'svc', kind: 'service' }, ...SDK_PARTS], scenarios: [{ id: 'a', steps: [{ call: 'use' }, { call: 'use' }, { fault: 'restart_services' }, { call: 'use' }] }] })
    assert.equal(r.scenarios[0].status, 'completed')
    assert.equal(opens, 2, 'once before the restart, once after')
  } finally {
    Engine.prototype.op_db_open = original
  }
})

test('the guard refuses the write itself with a message that says why', async () => {
  // the class of a caught library exception: a route to a shared class that the compile rules leave open, so the guard is what refuses it
  const r = await attempt('import json\ndef t():\n    try:\n        json.loads("{")\n    except json.JSONDecodeError as e:\n        C = type(e)\n        C.x = 1\n')
  assert.equal(r.how, 'step')
  assert.equal(r.type, 'TypeError')
  assert.match(r.message, /cannot change dict|shared by every copy/)
})

test('what a reader owns stays writable: own classes, own functions, instances, exceptions, subclasses of library classes', async () => {
  const r = await attempt(`
from collections import Counter
class A:
    pass
def g():
    pass
class Mine(Counter):
    pass
def t():
    A.x = 1
    a = A()
    a.y = 2
    a.y += 1
    g.cache = {}
    g.cache["k"] = 1
    Mine.z = 3
    c = Counter("ab")
    c.w = 4
    try:
        raise ValueError("v")
    except ValueError as e:
        e.code = 5
        code = e.code
    del a.y
    return [A.x, g.cache, Mine.z, c.w, code]
`)
  assert.equal(r.how, 'ok', JSON.stringify(r))
  assert.deepEqual(r.value, [1, { k: 1 }, 3, 4, 5])
})

test('a library exception still matches in an except clause, and a reader subclass of it works', async () => {
  const r = await attempt(`
import json
class MyErr(json.JSONDecodeError):
    pass
def t():
    try:
        json.loads("{")
    except json.JSONDecodeError as e:
        return type(e).__name__
`)
  assert.equal(r.how, 'ok')
  assert.equal(r.value, 'JSONDecodeError')
})

test('typing and re caches are emptied at a restart, so an object that compares equal cannot bring back an earlier copy\'s value', async () => {
  const source = `
import typing
class K:
    def __init__(self, tag):
        self.tag = tag
    def __call__(self):
        return 1
    def __eq__(self, other):
        return True
    def __hash__(self):
        return 7
def put():
    typing.List[K("secret")]
def look():
    return typing.get_args(typing.List[K("probe")])[0].tag
`
  const sc = await runService(source, [['put'], { fault: 'restart_services' }, ['look'], ['look']])
  assert.deepEqual(sc.steps.filter((s) => s.type === 'call').map((s) => s.value), [null, 'probe', 'probe'])
})

// --- string evaluation inside the allowed modules (the step 1 audit) -----------------------------------------------

test('modules that build code from names only accept identifiers: namedtuple, dataclass, make_dataclass', async () => {
  const cases = [
    'from collections import namedtuple\ndef t():\n    namedtuple("P", ["x; import os"])\n',
    'from collections import namedtuple\ndef t():\n    namedtuple("P x", ["x"])\n',
    'from collections import namedtuple\ndef t():\n    namedtuple("P", ["__class__"])\n',
    'import dataclasses\ndef t():\n    dataclasses.make_dataclass("D", [("x y", int)])\n',
    'import dataclasses\ndef t():\n    dataclasses.make_dataclass("D", [("x; boom", int)])\n',
    'import typing\ndef t():\n    typing.NamedTuple("P", [("x y", int)])\n'
  ]
  for (const source of cases) {
    const r = await attempt(source)
    assert.equal(r.how, 'step', source)
    assert.match(r.type, /^(ValueError|TypeError)$/, source)
  }
})

test('a string used as a type is stored, never evaluated, by dataclasses, typing and enum', async () => {
  // the name would raise NameError if anything evaluated it; a plain return of the string means it was only stored
  const r = await attempt(`
import dataclasses, typing, enum
def t():
    D = dataclasses.make_dataclass("D", [("x", "undefined_name_zzz")])
    N = typing.NamedTuple("N", [("a", "undefined_name_zzz")])
    T = typing.TypeVar("T", bound="undefined_name_zzz")
    U = typing.Union["undefined_name_zzz", int]
    L = typing.List["undefined_name_zzz"]
    E = enum.Enum("E", "a b")
    return [dataclasses.fields(D)[0].type, E.a.name]
`)
  assert.equal(r.how, 'ok', JSON.stringify(r))
  assert.deepEqual(r.value, ['undefined_name_zzz', 'a'])
})

test('the standard library functions that exec or eval take only the identifiers they check', async () => {
  // dataclass generates __init__ by exec: a field default that is an expression string is a value, not code
  const r = await attempt(`
import dataclasses
@dataclasses.dataclass
class P:
    x: int = 1
    s: str = "__import__('os').getcwd()"
def t():
    return [P().s, P(2).x]
`)
  assert.equal(r.how, 'ok')
  assert.deepEqual(r.value, ["__import__('os').getcwd()", 2])
})

// --- the message bridge: forged messages -------------------------------------------------------------------------
// Reader code cannot reach the bridge at all (above), so these tests play a hostile worker: the engine is given the
// messages such a worker could send, to check that the supervisor's side holds on its own, as JUDGE.md 6.1 requires.

const makeEngine = async () => {
  const host = await getHost()
  const parts = [{ name: 'svc', kind: 'service' }, { name: 'other', kind: 'service' }]
  const engine = new Engine({ host, parts })
  await engine.begin({ 'svc.py': 'def f(): return 1\n', 'other.py': 'def g(): return 2\n' })
  await engine.freshWorld(false)
  return engine
}
// the supervisor has started `svc.f` itself: this is the state while that function runs
const running = (engine) => engine.frames.push({ part: 'svc', copy: 0, fn: 'f', kind: 'call', awaitingReturn: false })

test('a caller field in a message is ignored: the supervisor attributes the call to the part it started', async () => {
  const engine = await makeEngine()
  running(engine)
  const out = JSON.parse(engine.handle(JSON.stringify({ t: 'sdk', op: 'now', caller: 'other', part: 'other', a: {} })))
  assert.ok('r' in out)
  assert.deepEqual(Object.keys(engine.world.counts.byPart), ['svc'], 'counted for svc, the part the supervisor started')
})

test('a "returned" with nothing to return to ends the scenario as a broken protocol', async () => {
  const engine = await makeEngine()
  running(engine) // only the step's own frame: there is no call waiting for an answer
  const out = JSON.parse(engine.handle(JSON.stringify({ t: 'returned', ok: true, value: 'x' })))
  assert.equal(out.e.cls, '_Abort')
  assert.equal(engine.abort.kind, 'protocol')
  assert.match(engine.abort.message, /the harness protocol was broken/)
})

test('a "returned" for a call the supervisor did not start is refused', async () => {
  const engine = await makeEngine()
  running(engine)
  running(engine) // a running frame that is not waiting for a return (not one the supervisor started with "run")
  engine.frames[1].awaitingReturn = false
  const out = JSON.parse(engine.handle(JSON.stringify({ t: 'returned', ok: true, value: 'forged' })))
  assert.equal(out.e.cls, '_Abort')
  assert.equal(engine.abort.kind, 'protocol')
})

test('messages that are not the protocol end the scenario: verdicts, unknown operations, prototype names, garbage', async () => {
  const forged = [
    { t: 'verdict', status: 'Accepted' },
    { t: 'sdk', op: 'verdict', a: { status: 'Accepted' } },
    { t: 'sdk', op: 'constructor', a: {} },
    { t: 'sdk', op: '__proto__', a: {} },
    { t: 'sdk', op: 'op_call', a: {} },
    { t: 'sdk', op: 'handle', a: {} },
    { t: 'sdk', op: 'expect', a: { value: 1 } },
    { t: 'result', ok: true },
    { op: 'now' },
    null,
    'text',
    42
  ]
  for (const msg of forged) {
    const engine = await makeEngine()
    running(engine)
    const out = JSON.parse(engine.handle(JSON.stringify(msg)))
    assert.equal(out.e.cls, '_Abort', JSON.stringify(msg))
    assert.equal(engine.abort.kind, 'protocol', JSON.stringify(msg))
  }
  const engine = await makeEngine()
  running(engine)
  const out = JSON.parse(engine.handle('{not json'))
  assert.equal(out.e.cls, '_Abort')
  assert.equal(engine.abort.kind, 'protocol')
})

test('once the protocol is broken every later message gets the abort, so nothing more can be asked', async () => {
  const engine = await makeEngine()
  running(engine)
  engine.handle(JSON.stringify({ t: 'verdict' }))
  const later = JSON.parse(engine.handle(JSON.stringify({ t: 'sdk', op: 'now', a: {} })))
  assert.equal(later.e.cls, '_Abort')
})

test('a message when no step is running is a broken protocol', async () => {
  const engine = await makeEngine()
  const out = JSON.parse(engine.handle(JSON.stringify({ t: 'sdk', op: 'now', a: {} })))
  assert.equal(out.e.cls, '_Abort')
})

test('an SDK argument that is not what the op needs is an error for the caller, not a crash of the supervisor', async () => {
  const engine = await makeEngine()
  running(engine)
  for (const msg of [
    { t: 'sdk', op: 'call', a: { svc: 'nobody', fn: 'f', args: [] } },
    { t: 'sdk', op: 'call', a: { svc: 'svc', fn: 'f', args: 'not a list' } },
    { t: 'sdk', op: 'db', a: { store: 'svc', table: 't', op: 'insert', args: [] } },
    { t: 'sdk', op: 'cache', a: null },
    { t: 'sdk', op: 'publish', a: { topic: {}, msg: 1 } }
  ]) {
    const out = JSON.parse(engine.handle(JSON.stringify(msg)))
    assert.ok(out.e || out.r !== undefined, JSON.stringify(msg))
  }
  assert.equal(engine.abort, null, 'a bad argument is not a broken protocol')
})

test('hidden test data never reaches the worker: only calls and their arguments are sent, and replies carry no expectations', async () => {
  const host = await getHost()
  // records every message in both directions between the engine and Python
  const seen = []
  const spy = {
    attach: (e) => host.attach({ handle: (body) => { const out = e.handle(body); seen.push(body, out); return out } }),
    call: async (method, payload) => {
      seen.push(JSON.stringify(payload))
      const r = await host.call(method, payload)
      seen.push(JSON.stringify(r.result))
      return r
    }
  }
  const { judgeSubmission } = require('../judge/core/submission')
  const SECRET = 'EXPECTED-SECRET-VALUE-9f3a'
  const r = await judgeSubmission(spy, {
    files: { 'svc.py': 'def f(x):\n    return x\n' },
    parts: [{ name: 'svc', kind: 'service' }],
    contract: { types: {}, note: SECRET },
    scenarios: [{ id: 'hidden one', hidden: true, secretNote: SECRET, steps: [{ call: 'f', args: [1], expect: { value: SECRET }, verdict: SECRET }] }]
  })
  assert.equal(r.scenarios[0].steps[0].value, 1)
  const everything = seen.join('\n')
  assert.ok(everything.includes('"f"'), 'the spy saw the traffic')
  assert.equal(everything.includes(SECRET), false, 'the secret never went to Python')
})
