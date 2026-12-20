# _krt: the runtime that loads reader files, runs their functions and counts their lines of reader code only.
# Everything the judge needs from Python sits behind one function (`dispatch`) and one bridge (JUDGE.md 6): begin a submission, compile the files once,
# start a scenario in a fresh world, load a file as a module, run one function. Called by judge/core/pyinit.js through the Python host.
import sys
import types
import ast
import gc
import json
import _ksdk
import _kcheck
import _kinfo
import _kviews

mon = sys.monitoring
# sys.monitoring tool id 3 is free in a plain interpreter (0, 1, 2 and 5 are taken by debugger, coverage, profiler, optimizer)
TOOL = 3

# The names a file may not take (JUDGE.md 6.1 "Reader files can't shadow the harness"): the harness, katta, contract,
# the allowed standard-library modules, and the modules that are blocked, so a file name can never be confused with one.
RESERVED = frozenset(_kviews.IMPORTABLE | {'user', 'harness', 'builtins', 'sys', 'os', 'socket', 'subprocess', 'importlib', 'js', 'pyodide', 'pyodide_js', 'ctypes', 'ast', 'io', 'time', 'string', 'copy', 'secrets', 'abc', 'types', 'inspect', 'traceback'})
# every reader module is user.c<copy>.<part>, so one prefix finds and unloads all of a copy's modules
MODULE_PREFIX = 'user.c'


class _Exceeded(BaseException):
    # Why a BaseException that keeps raising: the line budget cannot be caught away. After the first trip every later line
    # raises again (the counter stays over the limit), and the step is reported as over the limit whatever was caught.
    pass


# ---- line counting (JUDGE.md 5.3) ----
# Why sys.monitoring with local events: a LINE event is switched on only for the code objects of reader files, so the
# harness and the standard library run at full speed ("a trace hook installed only on frames of the reader's modules").

# the line counters: _n counts the whole submission, _limit is the nearest budget (the scenario's or the submission's), _tripped says which one was passed
_n = 0  # lines executed by reader code, for the whole submission
_limit = 1 << 62  # the nearest budget: the scenario's or the submission's
_scen_abs = 1 << 62
_sub_abs = 1 << 62
_lines_per_scenario = 200000
_tripped = None  # 'scenario' or 'submission' once a budget is passed


# records which budget was passed the first time only, so a later trip cannot change which limit is reported
def _trip():
    global _tripped
    if _tripped is None:
        _tripped = 'submission' if _n > _sub_abs else 'scenario'
    raise _Exceeded()


# called by sys.monitoring for each line of reader code only; kept minimal because it runs for every line
def _on_line(code, line):
    global _n
    _n += 1
    if _n > _limit:
        _trip()


# switches the line event on for a code object and every function nested in it, so no reader line escapes the count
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


# state of one submission, reset by begin_submission
_files = {}  # 'order_service.py' or 'link_server/routes.py' -> compiled code object
_parts = {}  # part name -> kind
_entries = {}  # part name -> the path of its entry file (a part that did not say has '<name>.py')


# the nearest budget wins, so the scenario's limit and the submission's are one comparison per line
def _set_limit():
    global _limit
    _limit = min(_scen_abs, _sub_abs)


# starts a submission: resets the counters and the state shared with the engine, and builds the problem's record types once
def begin_submission(p):
    global _scen_abs, _sub_abs, _lines_per_scenario, _tripped, _n
    _kviews.FIXED_SEED = p['seed']
    _lines_per_scenario = p['linesPerScenario']
    # Why zero: the totals reported to the verdict are per submission, and a host that judges two submissions (the tests,
    # or the browser's worker) must give the same numbers for the same files
    _n = 0
    _kviews.reset_ordinals()
    _sub_abs = _n + p['linesPerSubmission']
    _scen_abs = 1 << 62
    _tripped = None
    _set_limit()
    _files.clear()
    _parts.clear()
    _entries.clear()
    for part in p.get('parts', []):
        _parts[part['name']] = part['kind']
        _entries[part['name']] = part.get('file') or part['name'] + '.py'
    # the problem's record types (the `contract` module), made once per submission
    _kviews.CONTRACT_TYPES.clear()
    for name, fields in p.get('types', {}).items():
        _kviews.CONTRACT_TYPES[name] = _ksdk._make_record_type(name, dict(fields), _kviews.CONTRACT_TYPES)
    return {}


# Why: see _kviews.guard. The name is not an identifier, so no reader file can assign it, import it or delete it.
GUARD_NAME = '$guard'


# rewrites every attribute write or delete `a.b = x` into one on `$guard(a)`, so the runtime guard (see _kviews.guard) sees what is written to
class _StoreGuard(ast.NodeTransformer):
    def visit_Attribute(self, node):
        self.generic_visit(node)
        if isinstance(node.ctx, (ast.Store, ast.Del)):
            call = ast.Call(func=ast.Name(id=GUARD_NAME, ctx=ast.Load()), args=[node.value], keywords=[])
            node.value = ast.copy_location(call, node.value)
            ast.copy_location(call.func, node.value)
        return node


def compile_files(p):
    # returns { ok, errors, info }: info is the static facts of every file that passed the checks (see _kinfo), read from the
    # tree the checker already walked, so each file is parsed once and the compile and wiring stages (JUDGE.md 5.1, 5.2) share it
    errors = []
    info = {}
    files = p['files']
    # Why these sets: a file in a folder (JUDGE.md 3.4) may import the other files of its folder, and nothing of another part; the checker is told which names are which
    folders = {}
    for fname in files:
        if '/' in fname:
            folders.setdefault(fname.split('/')[0], set()).add(fname.split('/')[1][:-3])
    others = frozenset((set(_parts) | {f.split('/')[0] if '/' in f else f[:-3] for f in files}) - RESERVED)
    _kviews.PART_NAMES = others
    _kcheck.PART_KINDS = dict(_parts)
    for fname, source in files.items():
        folder = fname.split('/')[0] if '/' in fname else None
        # Why every name in the path: a folder called json would be as confusing as a file called json
        stem = fname[:-3] if fname.endswith('.py') else fname
        if any(seg in RESERVED for seg in stem.split('/')):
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
        try:
            found = _kcheck.check_tree(tree, folder, frozenset(folders.get(folder, ())), others - {folder}) if folder else _kcheck.check_tree(tree)
            facts = None if found else _kinfo.analyse(tree)
        except RecursionError:
            # Why caught: the walks are recursive and the recursion limit is low (see init), so a file nested far deeper
            # than real code is a Compile Error of its own, never a judge failure
            errors.append({'file': fname, 'line': 1, 'col': 1, 'message': 'the file is nested too deeply to check'})
            continue
        if found:
            errors.extend({'file': fname, 'line': ln, 'col': col, 'message': msg} for ln, col, msg in found)
            continue
        info[fname] = facts
        tree = _StoreGuard().visit(tree)
        ast.fix_missing_locations(tree)
        try:
            code = compile(tree, 'user/' + fname, 'exec', dont_inherit=True)
        except SyntaxError as e:
            errors.append({'file': fname, 'line': e.lineno or 1, 'col': e.offset or 1, 'message': e.msg})
            continue
        _watch(code)
        _files[fname] = code
    return {'ok': not errors, 'errors': errors, 'info': info}


# ---- scenarios, modules ----

def _unload(parts=None):
    # Why the part name is the third piece: a module is user.c<copy>.<part>, and a helper of a folder is user.c<copy>.<part>.<helper>, which goes with its part
    for k in [k for k in sys.modules if k.startswith(MODULE_PREFIX)]:
        if parts is None or k.split('.')[2] in parts:
            del sys.modules[k]


# a scenario starts from nothing the last one left: modules, library caches, SDK state and counters are all reset
def begin_scenario(p):
    global _scen_abs, _tripped
    _unload()
    _kviews.reset_library_caches()
    _ksdk._reset()
    _kviews.reset_ordinals()  # the numbers in a repr or a hash restart with every scenario, so a set of objects iterates alike every time
    gc.collect()
    _scen_abs = _n + _lines_per_scenario
    _tripped = None
    _set_limit()
    return {}


# a restart: drops the modules of the restarted parts and whatever the SDK and the libraries cached, so nothing survives it (JUDGE.md 5.3)
def unload(p):
    _unload(set(p['parts']))
    _kviews.reset_library_caches()
    _ksdk._reset()  # Why: a restart drops the SDK's store proxies too, so nothing cached before it is seen after it
    gc.collect()
    return {}


class _NoDeclarations:
    # Why: a helper may not declare tables, handlers or Cache, Topic and Every lines (JUDGE.md 3.4); the compile stage refuses them, and this refuses any that got
    # past it (a name hidden behind an alias), at the moment the helper loads, naming the entry file
    def __init__(self, entry):
        object.__setattr__(self, '_entry', entry)

    def __getattr__(self, name):
        raise _ksdk.KattaError("tables, handlers and Cache, Topic and Every lines can only be written in the entry file " + object.__getattribute__(self, '_entry'))


def _load_helper(ctx, name):
    # Loads one helper file of the part's folder for one copy (JUDGE.md 3.4) and returns its view. Why a module of its own for each copy: its names are the copy's own,
    # so two copies never share a helper's state, and unloading the part drops the helper with it.
    view = ctx.helpers.get(name)
    if view is not None:
        return view
    path = ctx.part + '/' + name + '.py'
    if path == ctx.entry:
        raise ImportError("circular import: " + path + " is the entry file of its folder, so no file of the folder can import it")
    if path in ctx.loading:
        raise ImportError("circular import: " + ' imports '.join(ctx.loading + [path]))
    code = _files.get(path)
    if code is None:
        raise ImportError("there is no file " + path + " (the import ." + name + " looks for it)")
    modname = MODULE_PREFIX + str(ctx.copy) + '.' + ctx.part + '.' + name
    module = types.ModuleType(modname)
    d = module.__dict__
    # the same restricted builtins and guard as the entry file, and the same ctx: its views, its random generator, its part and copy
    d['__builtins__'] = _kviews.restricted_builtins(ctx)
    d[GUARD_NAME] = _kviews.guard
    sys.modules[modname] = module
    saved = _ksdk._state.current
    _ksdk._state.current = _NoDeclarations(ctx.entry)
    ctx.loading.append(path)
    try:
        exec(code, d)
    except BaseException:  # noqa: B902 (a helper that did not load is not kept, whatever stopped it)
        sys.modules.pop(modname, None)
        raise
    finally:
        ctx.loading.pop()
        _ksdk._state.current = saved
    return _kviews.helper_view(ctx, name, module)


_kviews.HELPER_LOADER = _load_helper


# imports a part's entry file as a module of one copy and reports what it defines and declares
def _load(run):
    part = run['part']
    copy = run['copy']
    entry = _entries.get(part, part + '.py')
    code = _files.get(entry)
    if code is None:
        raise FileNotFoundError("there is no file " + entry)
    modname = MODULE_PREFIX + str(copy) + '.' + part
    siblings = frozenset(f.split('/')[1][:-3] for f in _files if f.startswith(part + '/')) if '/' in entry else frozenset()
    ctx = _kviews.Ctx(part, copy, entry, siblings)
    # a copy that is loaded again starts clean: no helper of an earlier load of the same copy stays behind
    for k in [k for k in sys.modules if k.startswith(modname + '.')]:
        del sys.modules[k]
    module = types.ModuleType(modname)
    d = module.__dict__
    d['__builtins__'] = _kviews.restricted_builtins(ctx)
    d[GUARD_NAME] = _kviews.guard
    sys.modules[modname] = module
    _kviews.reset_decimal_context()
    load = _ksdk._Load()
    _ksdk._state.current = load
    ctx.loading.append(entry)
    try:
        exec(code, d)
    finally:
        ctx.loading.pop()
        _ksdk._state.current = None
    functions = sorted(k for k, v in d.items() if isinstance(v, types.FunctionType) and not k.startswith('_') and v.__module__ == modname)
    return {'functions': functions, 'handlers': load.handlers, 'tables': load.tables, 'caches': load.caches, 'topics': load.topics, 'schedules': load.schedules}


# calls one function of a loaded part with the arguments of the step, converted to the contract's types
def _invoke(run):
    modname = MODULE_PREFIX + str(run['copy']) + '.' + run['part']
    module = sys.modules.get(modname)
    if module is None:
        raise _ksdk.KattaError("the service " + run['part'] + " is not loaded")
    name = run['fn']
    names = run.get('names')
    fn = module.__dict__.get(name)
    # Why a routed function may start with an underscore: it is called by the name its route gave it, and the compile stage already chose it
    if (name.startswith('_') and names is None) or not isinstance(fn, types.FunctionType) or fn.__module__ != modname:
        raise AttributeError("service '" + run['part'] + "' has no function '" + name + "'")
    args = list(run.get('args', []))
    sig = run.get('sig')
    if sig:
        # Why the rest is passed on as it came: zip() stops at the shorter list, so an argument beyond the contract's
        # signature would be silently dropped and the function would run with fewer arguments than the test sent. Passing it on
        # lets the function itself accept it or raise the TypeError its own signature gives.
        n = len(sig)
        args = [_ksdk._convert(a, t, _kviews.CONTRACT_TYPES) for a, t in zip(args[:n], sig)] + args[n:]
    # Why by name for a function served under a route: its parameters may come in any order (JUDGE.md 5.1), so each argument
    # goes to the parameter the problem gave that name; one argument too many still goes on by position and fails as a TypeError
    if names is not None and len(args) <= len(names):
        return fn(**dict(zip(names, args)))
    return fn(*args)


# traceback frames of reader files only, as data for the verdict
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
    # raises or loops forever. Without the guard that would escape _execute and fail the whole submission with judge_failed
    # instead of giving a verdict. A line-budget trip inside it is swallowed here on purpose: _tripped is already set, so
    # _execute still reports the line limit verdict (JUDGE.md 5.3).
    try:
        return str(x)[:1000]
    except BaseException:  # noqa: B902 (a reader's __str__ can end any way, none may escape the harness)
        return '<exception str() failed>'


# turns an exception of the reader's code into the data the verdict shows: a UserError by its code, anything else by type, message and own frames
def _describe(e):
    if isinstance(e, _ksdk.UserError):
        # Why BaseException: e.code can be a reader object whose repr/json conversion misbehaves, same risk as _safe_str
        try:
            code = json.loads(_ksdk._dumps(e.code))
        except BaseException:  # noqa: B902
            code = _safe_str(e.code)
        out = {'kind': 'user', 'code': code, 'message': _safe_str(e.message)}
        # Why getattr and the type check: the reader can assign to or delete e.status_code before raising, and only a whole number is a status
        status = getattr(e, 'status_code', None) if isinstance(e, _ksdk.HTTPException) else None
        if type(status) is int:
            out['status'] = status
        return out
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


# the methods JavaScript may call; anything else is a KeyError, so the bridge cannot reach a private function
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
