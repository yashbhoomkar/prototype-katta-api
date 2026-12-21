"""The functions the host (JavaScript) calls: JSON in, JSON out.

Why JSON strings across the boundary: Pyodide proxies need manual cleanup and differ between versions; a string
in and a string out cannot leak, and the same call works unchanged in the browser and in Node.
"""

import ast
import json

from .sandbox.astcheck import check_source
from .sandbox.imports import build_modules
from .sandbox.core import module_name_for
from .world import World
from . import race as _race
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
    allowed = frozenset(build_modules(Clock(), Rand(0)))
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
            "calls": [{"module", "function", "args": [], "kwargs": {}, "advance_ms": 0, "request_id": opt,
                       "actions": [{"part", "action", "args": {}}]}]}
    Output {"ok", "violations": [...], "clock_ms", "traces": [...], "action_results": [...], "part_stats": {...}};
    with violations nothing runs.
    Why `actions` on a call: a test steps the world (advance the clock, kill a part, flush, read a snapshot) between
    requests; a call without "module" only does those steps.
    """
    req = json.loads(request_json)
    world = World(req["seed"], req.get("files", {}), parts=req.get("parts", ()), latency=req.get("latency"))
    # Why part errors count as violations: a broken schema or cache file is the reader's, reported with its file and line.
    violations = world.part_errors + world.sandbox.check_all()
    if violations:
        return json.dumps({"ok": False, "violations": violations, "clock_ms": 0, "traces": [],
                           "action_results": [], "part_stats": {}})
    traces, action_results = world.run_calls(req.get("calls", []))
    return json.dumps({"ok": True, "violations": [], "clock_ms": world.clock.now_ms, "traces": traces,
                       "action_results": action_results, "part_stats": world.part_stats()})


def run_race(request_json):
    """Run requests "at the same time" under every schedule of the race test (L-G10; race.py says how).

    Input  {"seed", "files", "parts", "latency" (as run_world), "setup": [run_world calls, run first in each schedule],
            "requests": [{"module", "function", "args", "kwargs", "request_id"}],
            optional "schedules": [[[request index, live calls or null], ...], ...] instead of the enumerated ones,
            optional "max_single" / "max_double" (lower caps only)}
    Output {"ok", "violations", "error", "counts": {"serial", "single", "double", "capped"},
            "schedules": [{"label", "steps", "order", "calls", "attempts", "responses", "traces", "tables",
                           "snapshots", "part_stats", "diverged", "matches_serial"}]}
    Why beside run_world: the same JSON in and out, so the browser (one visible race, Run) and the server (all races,
    Submit) call it the same way.
    """
    return json.dumps(_race.run_race(json.loads(request_json)))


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
