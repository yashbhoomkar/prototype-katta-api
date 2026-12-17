# _krt: the runtime that loads reader files, runs their functions and counts their lines.
# Why this module exists: everything the judge needs from Python in one place, so the boundary with JavaScript is a
# single function (`dispatch`) and a single bridge (JUDGE.md 6): begin a submission, compile the files once, start a
# scenario in a fresh world, load a file as a module, run one function, and count the lines of reader code only.
import sys
import types
import ast
import gc
import json
import weakref
import _ksdk
import _kcheck
import _kviews

mon = sys.monitoring
# sys.monitoring tool id 3 is free in a plain interpreter (0, 1, 2 and 5 are taken by debugger, coverage, profiler, optimizer)
TOOL = 3

# The names a file may not take (JUDGE.md 6.1 "Reader files can't shadow the harness"): the harness, katta, contract,
# the allowed standard-library modules, and the modules that are blocked, so a file name can never be confused with one.
RESERVED = frozenset(_kviews.IMPORTABLE | {'user', 'harness', 'builtins', 'sys', 'os', 'socket', 'subprocess', 'importlib', 'js', 'pyodide', 'pyodide_js', 'ctypes', 'ast', 'io', 'time', 'string', 'copy', 'secrets', 'abc', 'types', 'inspect', 'traceback'})
MODULE_PREFIX = 'user.c'


class _Exceeded(BaseException):
    # Why a BaseException that keeps raising: the line budget cannot be caught away. After the first trip every later line
    # raises again (the counter stays over the limit), and the step is reported as over the limit whatever was caught.
    pass


# ---- line counting (JUDGE.md 5.3) ----
# Why sys.monitoring with local events: a LINE event is switched on only for the code objects of reader files, so the
# harness and the standard library run at full speed ("a trace hook installed only on frames of the reader's modules").

_n = 0  # lines executed by reader code, for the whole submission
_limit = 1 << 62  # the nearest budget: the scenario's or the submission's
_scen_abs = 1 << 62
_sub_abs = 1 << 62
_lines_per_scenario = 200000
_tripped = None  # 'scenario' or 'submission' once a budget is passed


def _trip():
    global _tripped
    if _tripped is None:
        _tripped = 'submission' if _n > _sub_abs else 'scenario'
    raise _Exceeded()


def _on_line(code, line):
    global _n
    _n += 1
    if _n > _limit:
        _trip()


def _watch(code):
    mon.set_local_events(TOOL, code, mon.events.LINE)
    for c in code.co_consts:
        if isinstance(c, types.CodeType):
            _watch(c)


def init(bridge):
    # Why guarded: a test may install the harness twice in one interpreter
    _ksdk._bridge = bridge
    _ksdk._run_nested = _execute
    try:
        mon.use_tool_id(TOOL, 'katta')
    except ValueError:
        pass
    mon.register_callback(TOOL, mon.events.LINE, _on_line)
    # Why a low recursion limit: a runaway recursion must end as a RecursionError (a Runtime Error) long before it could
    # overflow the WebAssembly stack
    sys.setrecursionlimit(400)


_files = {}  # 'order_service.py' -> compiled code object
_parts = {}  # part name -> kind


def _set_limit():
    global _limit
    _limit = min(_scen_abs, _sub_abs)


def begin_submission(p):
    global _scen_abs, _sub_abs, _lines_per_scenario, _tripped, _n, _ord_counter
    _kviews.FIXED_SEED = p['seed']
    _lines_per_scenario = p['linesPerScenario']
    # Why zero: the totals reported to the verdict are per submission, and a host that judges two submissions (the tests,
    # or the browser's worker) must give the same numbers for the same files
    _n = 0
    _ord_counter = 0
    _sub_abs = _n + p['linesPerSubmission']
    _scen_abs = 1 << 62
    _tripped = None
    _set_limit()
    _files.clear()
    _parts.clear()
    for part in p.get('parts', []):
        _parts[part['name']] = part['kind']
    # the problem's record types (the `contract` module), made once per submission
    _kviews.CONTRACT_TYPES.clear()
    for name, fields in p.get('types', {}).items():
        _kviews.CONTRACT_TYPES[name] = _ksdk._make_record_type(name, dict(fields), _kviews.CONTRACT_TYPES)
    return {}


# Why: see _kviews.guard. The name is not an identifier, so no reader file can assign it, import it or delete it.
GUARD_NAME = '$guard'


class _StoreGuard(ast.NodeTransformer):
    def visit_Attribute(self, node):
        self.generic_visit(node)
        if isinstance(node.ctx, (ast.Store, ast.Del)):
            call = ast.Call(func=ast.Name(id=GUARD_NAME, ctx=ast.Load()), args=[node.value], keywords=[])
            node.value = ast.copy_location(call, node.value)
            ast.copy_location(call.func, node.value)
        return node


def compile_files(p):
    errors = []
    for fname, source in p['files'].items():
        stem = fname[:-3] if fname.endswith('.py') else fname
        if stem in RESERVED:
            errors.append({'file': fname, 'line': 1, 'col': 1, 'message': "the file name '" + fname + "' is reserved (it is a name of the harness or of a standard-library module)"})
            continue
        try:
            tree = ast.parse(source, filename='user/' + fname)
        except SyntaxError as e:
            errors.append({'file': fname, 'line': e.lineno or 1, 'col': e.offset or 1, 'message': e.msg})
            continue
        except (ValueError, RecursionError, MemoryError) as e:
            errors.append({'file': fname, 'line': 1, 'col': 1, 'message': 'the file cannot be parsed: ' + type(e).__name__})
            continue
        found = _kcheck.check_tree(tree)
        if found:
            errors.extend({'file': fname, 'line': ln, 'col': col, 'message': msg} for ln, col, msg in found)
            continue
        tree = _StoreGuard().visit(tree)
        ast.fix_missing_locations(tree)
        try:
            code = compile(tree, 'user/' + fname, 'exec', dont_inherit=True)
        except SyntaxError as e:
            errors.append({'file': fname, 'line': e.lineno or 1, 'col': e.offset or 1, 'message': e.msg})
            continue
        _watch(code)
        _files[fname] = code
    return {'ok': not errors, 'errors': errors}


# ---- determinism of default hash and repr (JUDGE.md 6) ----
# Why: object.__hash__ and object.__repr__ show a memory address, which differs between runs. A class written in a
# reader file that does not define its own gets a hash and a repr from a counter, so iterating a set of reader objects
# gives the same order in the browser and on the server.

_ord_counter = 0
_ords = {}


def _ordinal(obj):
    global _ord_counter
    k = id(obj)
    e = _ords.get(k)
    if e is not None and e[0]() is obj:
        return e[1]
    _ord_counter += 1
    try:
        ref = weakref.ref(obj)
    except TypeError:
        ref = (lambda o=obj: o)
    _ords[k] = (ref, _ord_counter)
    return _ord_counter


def _det_hash(self):
    return (_ordinal(self) * 2654435761) & 0x7FFFFFFFFFFFFFFF


def _det_repr(self):
    return '<' + type(self).__qualname__ + ' object #' + str(_ordinal(self)) + '>'


def _patch_classes(namespace, modname):
    seen = set()

    def patch(cls):
        if cls in seen or getattr(cls, '__module__', None) != modname or not _kviews._heap_type(cls):
            return
        seen.add(cls)
        try:
            if cls.__hash__ is object.__hash__:
                type.__setattr__(cls, '__hash__', _det_hash)
            if cls.__repr__ is object.__repr__:
                type.__setattr__(cls, '__repr__', _det_repr)
        except (TypeError, AttributeError):
            pass
        for v in list(cls.__dict__.values()):
            if isinstance(v, type):
                patch(v)

    for v in list(namespace.values()):
        if isinstance(v, type):
            patch(v)


# ---- scenarios, modules ----

def _unload(parts=None):
    for k in [k for k in sys.modules if k.startswith(MODULE_PREFIX)]:
        if parts is None or k.rsplit('.', 1)[1] in parts:
            del sys.modules[k]


def begin_scenario(p):
    global _scen_abs, _tripped, _ord_counter
    _unload()
    _kviews.reset_library_caches()
    _ksdk._reset()
    _ords.clear()
    _ord_counter = 0  # the numbers in a repr or a hash restart with every scenario, so a set of objects iterates alike every time
    gc.collect()
    _scen_abs = _n + _lines_per_scenario
    _tripped = None
    _set_limit()
    return {}


def unload(p):
    _unload(set(p['parts']))
    _kviews.reset_library_caches()
    _ksdk._reset()  # Why: a restart drops the SDK's store proxies too, so nothing cached before it is seen after it
    gc.collect()
    return {}


def _load(run):
    part = run['part']
    copy = run['copy']
    code = _files.get(part + '.py')
    if code is None:
        raise FileNotFoundError("there is no file " + part + ".py")
    modname = MODULE_PREFIX + str(copy) + '.' + part
    ctx = _kviews.Ctx(part, copy)
    module = types.ModuleType(modname)
    d = module.__dict__
    d['__builtins__'] = _kviews.restricted_builtins(ctx)
    d[GUARD_NAME] = _kviews.guard
    sys.modules[modname] = module
    _kviews.reset_decimal_context()
    load = _ksdk._Load()
    _ksdk._state.current = load
    try:
        exec(code, d)
    finally:
        _ksdk._state.current = None
    _patch_classes(d, modname)
    functions = sorted(k for k, v in d.items() if isinstance(v, types.FunctionType) and not k.startswith('_') and v.__module__ == modname)
    return {'functions': functions, 'handlers': load.handlers, 'tables': load.tables, 'caches': load.caches, 'topics': load.topics, 'schedules': load.schedules}


def _invoke(run):
    modname = MODULE_PREFIX + str(run['copy']) + '.' + run['part']
    module = sys.modules.get(modname)
    if module is None:
        raise _ksdk.KattaError("the service " + run['part'] + " is not loaded")
    name = run['fn']
    fn = module.__dict__.get(name)
    if name.startswith('_') or not isinstance(fn, types.FunctionType) or fn.__module__ != modname:
        raise AttributeError("service '" + run['part'] + "' has no function '" + name + "'")
    args = list(run.get('args', []))
    sig = run.get('sig')
    if sig:
        # Why the rest is passed on as it came: zip() stops at the shorter list, so an argument beyond the contract's
        # signature was silently dropped and the function ran with fewer arguments than the test sent. Passing it on
        # lets the function itself accept it or raise the TypeError its own signature gives.
        n = len(sig)
        args = [_ksdk._convert(a, t, _kviews.CONTRACT_TYPES) for a, t in zip(args[:n], sig)] + args[n:]
    return fn(*args)


def _frames(tb):
    # Why only reader frames: the Python traceback shown to a reader names their files and lines, never the harness's
    out = []
    while tb is not None:
        f = tb.tb_frame.f_code.co_filename
        if f.startswith('user/'):
            out.append({'file': f[5:], 'line': tb.tb_lineno, 'name': tb.tb_frame.f_code.co_name})
        tb = tb.tb_next
    return out


def _safe_str(x):
    # Why every str() of a reader object is guarded: a reader exception (or message object) may define a __str__ that
    # raises or loops forever. Unguarded, that escaped _execute and the whole submission failed with judge_failed instead
    # of giving a verdict. A line-budget trip inside it is swallowed here on purpose: _tripped is already set, so
    # _execute still reports the line limit verdict (JUDGE.md 5.3).
    try:
        return str(x)[:1000]
    except BaseException:  # noqa: B902 (a reader's __str__ can end any way, none may escape the harness)
        return '<exception str() failed>'


def _describe(e):
    if isinstance(e, _ksdk.UserError):
        # Why BaseException: e.code can be a reader object whose repr/json conversion misbehaves, same risk as _safe_str
        try:
            code = json.loads(_ksdk._dumps(e.code))
        except BaseException:  # noqa: B902
            code = _safe_str(e.code)
        return {'kind': 'user', 'code': code, 'message': _safe_str(e.message)}
    own = _frames(e.__traceback__)
    if isinstance(e, _ksdk.RemoteError):
        return {'kind': 'exception', 'type': e.type_name, 'message': _safe_str(e), 'traceback': list(e.remote_traceback) + own}
    return {'kind': 'exception', 'type': type(e).__name__, 'message': _safe_str(e), 'traceback': own}


def _execute(run):
    # Runs the function the engine asked for and returns the "returned" message as JSON text. The result carries what
    # stopped it, if anything: a passed line budget outranks everything else (JUDGE.md 5.3).
    err = None
    text = None
    try:
        value = _load(run) if run['kind'] == 'load' else _invoke(run)
        text = _ksdk._dumps(value)
    except _Exceeded:
        pass
    except _ksdk._Abort:
        err = {'kind': 'abort'}
    except BaseException as e:  # noqa: B902 (every way a reader function can end is a result, none may escape the harness)
        err = _describe(e)
    if _tripped is not None:
        return '{"t":"returned","ok":false,"limit":"' + _tripped + '","lines":' + str(_n) + '}'
    if err is not None:
        return _ksdk._dumps({'t': 'returned', 'ok': False, 'error': err, 'lines': _n})
    return '{"t":"returned","ok":true,"lines":' + str(_n) + ',"value":' + text + '}'


_METHODS = {
    'begin_submission': begin_submission,
    'compile': compile_files,
    'begin_scenario': begin_scenario,
    'unload': unload,
    'lines': lambda p: {'lines': _n},
}


def dispatch(method, payload):
    # The one door from JavaScript. `run` answers with the "returned" JSON; every other method answers with its result as JSON.
    p = _ksdk._loads(payload) if payload else {}
    if method == 'run':
        return _execute(p['run'])
    return _ksdk._dumps(_METHODS[method](p))
