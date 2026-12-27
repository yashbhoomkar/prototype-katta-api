"""The functions the host (JavaScript) calls: JSON in, JSON out.

Why JSON strings across the boundary: Pyodide proxies need manual cleanup and differ between versions; a string
in and a string out cannot leak, and the same call works unchanged in the browser and in Node.
"""

import ast
import contextlib
import hashlib
import json

from .sandbox.astcheck import check_source
from .sandbox.imports import build_modules
from .sandbox.core import module_name_for
from .world import World
from .wiring import check_providers, check_wiring
from . import race as _race
from . import testrun as _testrun
from . import model_judge as _model_judge
from .clock import Clock
from .rand import Rand


def parse_files(request_json):
    """Parse many .py files in one call: syntax errors plus sandbox rule violations, per file.

    Input  {"files": {path: text}}
    Output {"files": {path: {"ok": bool, "syntax": null | {line, column, message}, "violations": [...]}}}
    Why one call for all files: crossing into Pyodide costs more than parsing a small file, and the batch lets
    one import-graph check see every module name.
    """
    files = json.loads(request_json)["files"]
    local = {module_name_for(p) for p in files}
    # Why a throw-away world's module table: the allow list is defined by what can actually be imported.
    allowed = frozenset(build_modules(Clock(), Rand(0), lambda ms: None))
    result = {}
    for path, text in files.items():
        found = check_source(text, path, allowed, local)
        syntax = next((v for v in found if v["rule"] == "syntax"), None)
        result[path] = {
            "ok": not found,
            "syntax": None if syntax is None else {"line": syntax["line"], "column": syntax["column"],
                                                  "message": syntax["message"]},
            "violations": [v for v in found if v["rule"] != "syntax"],
        }
    return json.dumps({"files": result})


def run_world(request_json):
    """Build a World and run a list of calls through it.

    Input  {"seed": int|str, "files": {path: text},
            "parts": [{"name", "kind", ...the part's file: "statements" for SQL, "config" for a cache}],
            "latency": {kind: {numbers in ms}},
            optional "frontdoor": {"endpoints": problem.yaml's endpoints, "callers": {caller id: {"enter": part}},
                                   "caller_names": {caller id: name}} (L6: main.py is built from it),
            "calls": [{"module", "function", "args": [], "kwargs": {}, "advance_ms": 0, "request_id": opt,
                       "actions": [{"part", "action", "args": {}}]}
                      or {"send": {"method", "path", "query", "headers", "body" | "raw", "caller", "client_ip"}, ...}]}
    Output {"ok", "violations": [...], "clock_ms", "traces": [...], "action_results": [...], "part_stats": {...},
            "deliveries": [...], "timeline": {...}}; with violations nothing runs.
    Why `actions` on a call: a test steps the world (advance the clock, kill a part, flush, read a snapshot) between
    requests; a call without "module" only does those steps.
    Why `advance_ms` runs the timeline and `deliver: true` runs one step (L6 part 2, timeline.py): workers, schedules
    and pushes work while time passes; what they did comes back as `deliveries` (one trace each, ids d1, d2, ...).
    """
    req = json.loads(request_json)
    with contextlib.closing(_world(req)) as world:  # Why closing: see World.close
        return _run_in(world, req)


def _run_in(world, req):
    """run_world's answer from a built world. Why apart: the world is closed on every way out."""
    # Why part errors count as violations: a broken schema or cache file is the reader's, reported with its file and line.
    violations = world.part_errors + world.sandbox.check_all()
    if violations:
        return json.dumps({"ok": False, "violations": violations, "clock_ms": 0, "traces": [],
                           "action_results": [], "part_stats": {}, "deliveries": [], "timeline": {}})
    traces, action_results = world.run_calls(req.get("calls", []))
    return json.dumps({"ok": True, "violations": [], "clock_ms": world.clock.now_ms, "traces": traces,
                       "action_results": action_results, "part_stats": world.part_stats(),
                       "deliveries": world.timeline.take_traces(), "timeline": world.timeline.stats()})


# Why these rules are stage 2 (L7): a target the canvas does not connect (NotWiredError), a name another part's file
# gives (a dead-letter queue, a schedule's target, a subscription) and where a caller enters (main.py) are wiring;
# every other part error is a file that does not build.
WIRING_RULES = frozenset({"wiring", "frontdoor"})


def check_design(request_json):
    """Stages 1 and 2 for one design (L7): build the world once and sort what it found.

    Input  run_world's setup ("seed", "files", "parts" with each part's "arrows", "latency", optional "frontdoor")
           plus "arrows": the canvas's [{from, to}].
    Output {"build": [violations], "wiring": [violations]}; "wiring" is empty whenever "build" is not, because the
           first failing stage is the verdict and a design that does not build cannot be traced (21 section 7.1).
    Why one world for both: building it imports the reader's code, the one costly step, and every part check runs
    while it is built; the wiring scan then reads the parts it built.
    """
    req = json.loads(request_json)
    with contextlib.closing(_world(req)) as world:  # Why closing: see World.close
        return _check(world, req)


def _check(world, req):
    """check_design's answer from a built world. Why apart: the world is closed on every way out."""
    found = world.part_errors + world.sandbox.check_all()
    sources = {p: t for p, t in req.get("files", {}).items() if p.endswith(".py")}
    build = [v for v in found if v.get("rule") not in WIRING_RULES] + check_providers(world, sources)
    if build:
        return json.dumps({"build": build, "wiring": []})
    wiring = [v for v in found if v.get("rule") in WIRING_RULES]
    wiring += check_wiring(world, req.get("parts", ()), sources, req.get("arrows") or ())
    return json.dumps({"build": [], "wiring": wiring})


def _world(req):
    """A World from run_world's input. Why one helper: run_world and send_request build their worlds the same way."""
    return World(req["seed"], req.get("files", {}), parts=req.get("parts", ()), latency=req.get("latency"),
                 frontdoor=req.get("frontdoor"))


# Why worlds kept between calls (L6, D8): "Send a request" keeps the data between sends until the reader presses
# "Reset data" (23 section 5), and a world is far cheaper to keep than to rebuild and replay every earlier send.
_SESSIONS = {}
# Why a cap: a browser tab opens one panel; a few sessions cover a reload or a second panel without letting a page
# that invents session ids keep every world alive. The least recently used goes first.
MAX_SESSIONS = 4
# Why these keys: a change to any of them is a different system, so the kept world no longer stands for it.
_SETUP_KEYS = ("seed", "files", "parts", "latency", "frontdoor")


# Why a digest: the files can be 200 KB; the kept key stays small and comparing it is cheap.
def _setup_key(req):
    text = json.dumps({k: req.get(k) for k in _SETUP_KEYS}, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _drop_session(sid):
    """Forget a kept world. Why closed here: only now is nobody going to send to it again (World.close)."""
    world = _SESSIONS.pop(sid)[1]
    world.kept = False
    world.close()


def send_request(request_json):
    """"Send a request" (D8): one request through main.py into a world that keeps its data between sends.

    Input  run_world's setup ("seed", "files", "parts", "latency", "frontdoor") plus "session" (any text),
           optional "reset": true (drop the kept data first), optional "send" (the request, as a run_world call's
           "send"), optional "advance_ms", "deliver" and "actions" (applied before the request, as in run_world).
    Output {"ok", "violations", "rebuilt", "main_py", "clock_ms", "trace" (or null), "action_results", "part_stats",
            "deliveries" (what the timeline ran during this call)}.
    Why the setup is sent every time: the host holds no Python object; a changed file or canvas is noticed here and
    builds a fresh world ("rebuilt": true), so a stale world can never answer for a new design.
    """
    req = json.loads(request_json)
    sid = str(req.get("session", "default"))
    key = _setup_key(req)
    held = _SESSIONS.get(sid)
    rebuilt = req.get("reset") or held is None or held[0] != key
    if rebuilt:
        if held is not None:
            _drop_session(sid)
        held = (key, _world(req))
        held[1].kept = True
        _SESSIONS[sid] = held
        while len(_SESSIONS) > MAX_SESSIONS:
            _drop_session(next(iter(_SESSIONS)))
    else:
        # Why moved to the end on a hit (code review of PR 167): the dict's order is then least recently used first,
        # so the cap drops a session nobody is sending to, not the panel in use that happened to open first.
        _SESSIONS[sid] = _SESSIONS.pop(sid)
    world = held[1]
    violations = world.part_errors + world.sandbox.check_all()
    main_py = world.frontdoor.spec.text if world.frontdoor is not None else None
    if violations:
        return json.dumps({"ok": False, "violations": violations, "rebuilt": bool(rebuilt), "main_py": main_py,
                           "clock_ms": 0, "trace": None, "action_results": [], "part_stats": {}, "deliveries": []})
    call = {k: req[k] for k in ("advance_ms", "deliver", "actions", "send", "request_id") if k in req}
    traces, action_results = world.run_calls([call])
    return json.dumps({"ok": True, "violations": [], "rebuilt": bool(rebuilt), "main_py": main_py,
                       "clock_ms": world.clock.now_ms, "trace": traces[0] if traces else None,
                       "action_results": action_results, "part_stats": world.part_stats(),
                       "deliveries": world.timeline.take_traces()})


def main_py(request_json):
    """The text of main.py for {"endpoints", "callers", "caller_names"} (the editor shows it read-only, D7).

    Output {"ok", "text", "error"}. Why apart from send_request: the editor shows main.py before any request is sent
    and needs no world for it.
    """
    from .frontdoor.mainpy import FrontDoorError, build_frontdoor
    req = json.loads(request_json)
    try:
        spec = build_frontdoor(req.get("endpoints"), req.get("callers") or {}, req.get("caller_names") or {})
    except FrontDoorError as err:
        return json.dumps({"ok": False, "text": None, "error": {"line": err.line, "message": err.message}})
    return json.dumps({"ok": True, "text": spec.text, "error": None})


def run_race(request_json):
    """Run requests "at the same time" under every schedule of the race test (L-G10; race.py says how).

    Input  {"seed", "files", "parts", "latency" (as run_world), "setup": [run_world calls, run first in each schedule],
            "requests": [{"module", "function", "args", "kwargs", "request_id"} or {"send": {...}, "request_id"}],
            optional "frontdoor" (as run_world; needed for sends, each racing send runs on its own server copy),
            optional "schedules": [[[request index, live calls or null], ...], ...] instead of the enumerated ones,
            optional "max_single" / "max_double" (lower caps only)}
    Output {"ok", "violations", "error", "counts": {"serial", "single", "double", "capped"},
            "schedules": [{"label", "steps", "order", "calls", "attempts", "responses", "traces", "tables",
                           "snapshots", "part_stats", "diverged", "matches_serial"}]}
    Why beside run_world: the same JSON in and out, so the browser (one visible race, Run) and the server (all races,
    Submit) call it the same way.
    """
    return json.dumps(_race.run_race(json.loads(request_json)))


def run_test(request_json):
    """Run one test's steps in a fresh World (L8; testrun.py says how): sends with captures, clock moves, one at_once.

    Input  run_world's setup plus "steps"; Output testrun.run_test's answer. Why one call per test: the captures of a
    step feed the next one, so the steps run where the world is, and one crossing per test is the cheap way.
    """
    return json.dumps(_testrun.run_test(json.loads(request_json)))


def judge_model(request_json):
    """The behaviour model over recorded requests (L9, model_judge.py): which answers it allows.

    Why its own entry: the judging of responses is the host's, and only this part of it is written in Python.
    """
    return json.dumps(_model_judge.judge(json.loads(request_json)))


def eval_trusted(code):
    """Run TRUSTED test or harness code and return its last expression as JSON. Never called with reader code.

    Why it exists: the unit tests of the clock, the random streams and the trace need to call the runtime's own
    classes directly, which reader code can never do.
    """
    tree = ast.parse(code)
    namespace = {}
    last = None
    if tree.body and isinstance(tree.body[-1], ast.Expr):
        last = ast.Expression(tree.body.pop().value)
    exec(compile(tree, "<trusted>", "exec"), namespace)
    value = eval(compile(last, "<trusted>", "eval"), namespace) if last is not None else None
    return json.dumps(value)
