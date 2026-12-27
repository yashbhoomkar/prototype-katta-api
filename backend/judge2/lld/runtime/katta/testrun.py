"""Running one test's steps in one fresh, seeded World (plan phase L8, 23-LLD-JUDGE-PLAN.md section 9, "A test run").

The host (judge2/lld/tests/) turns a test row into plain steps and judges what comes back; this module only RUNS them:
  * {"send": {method, path, body?, query?, caller?}, "captures": [{"name", "path": [keys]}]}: a request through main.py;
    a path segment or a body value that is exactly "$name" is replaced by the value captured earlier ("$$x" is "$x"),
    and each capture then takes the value at `path` in the response body.
  * {"advance_ms": n}: the clock moves, the timeline runs (World.advance).
  * {"actions": [{part, action, args}]}: faults applied to parts (World.perform), made by judge2/lld/faults/.
  A send with "skip_unbound" that names a value never captured is passed over instead of ending the test (L-G11).
  * {"at_once": [sends]}: the sends run at the same time under every schedule of race.py (L5, deterministic replay);
    the steps before it are each schedule's setup and the steps after it run in each schedule's world.

Why the split (host judges, Python runs): captures must be substituted between steps, so the steps run where the world
lives, in one call per test (crossing into Pyodide per step would cost more than the step); every expectation, check
and verdict stays in JavaScript, which is the judge's own code and is shared with the browser unchanged.
Why a fresh World per call: 21 section 7.2 step 1, each test starts with empty stores, the clock at zero, fixed seeds.
"""

import contextlib
import copy
import re

from . import race as _race
from .sandbox.limits import limits_from
from .world import World
from urllib.parse import quote   # Why: captured path values are encoded as in shapes.js

# Why the tests' own name rule: a capture is exactly "$name" with this name (tests.schema.json, checks/values.js); any
# other text that starts with "$" ("$5 off") is a plain value, so host and executor agree on what is a capture.
_VAR = re.compile(r"\$([a-z_][a-z0-9_]*)")


class _Unbound(Exception):
    """A step names a capture no earlier step could take (its response lacked the field). Why an exception: the step
    cannot be sent with a made-up value, so the test stops there and the host reports the earlier, failed step."""

    # Why the name is kept: the stop message names the capture the test needed, "$code was never captured"
    def __init__(self, name):
        super().__init__(name)
        self.name = name


def _substitute(value, bindings):
    """`value` with every "$name" string replaced from `bindings`; "$$..." is the escape for a literal "$..."."""
    if isinstance(value, str):
        if value.startswith("$$"):
            return value[1:]
        m = _VAR.fullmatch(value)
        if m is None:
            return value
        if m.group(1) not in bindings:
            raise _Unbound(m.group(1))
        return copy.deepcopy(bindings[m.group(1)])
    if isinstance(value, list):
        return [_substitute(v, bindings) for v in value]
    if isinstance(value, dict):
        return {k: _substitute(v, bindings) for k, v in value.items()}
    return value


def _concrete(send, bindings):
    """One send with its captures filled in. Why path segments one by one: a capture fills a whole segment
    ("/links/$code"), never part of one, as the tests' grammar says (tests.schema.json)."""
    out = {k: v for k, v in send.items() if k not in ("path", "body", "query")}
    # Why str() and quote(): a captured id may be a number, and a captured text may hold "/" or "?"; a path segment
    # must stay one segment, encoded as contract/shapes.js literal() encodes path values (review of PR #171).
    out["path"] = "/".join(quote(str(_substitute(seg, bindings)), safe="") if seg.startswith("$") else seg
                           for seg in str(send.get("path", "/")).split("/"))
    for key in ("body", "query"):
        if key in send:
            out[key] = _substitute(send[key], bindings)
    return out


def _take(body, path):
    """(True, the value at `path` in a response body), or (False, None) when it is not there.

    Why a flag and not None for "missing": a captured value may itself be null, and a null is still captured."""
    node = body
    for key in path:
        if isinstance(node, dict) and key in node:
            node = node[key]
        elif isinstance(node, list) and isinstance(key, int) and 0 <= key < len(node):
            node = node[key]
        else:
            return False, None
    return True, node


def _bind(step, trace, bindings):
    """Take the step's captures from its response. Why first capture wins: a name is captured once and later steps
    compare against it (the host computed which occurrence captures)."""
    body = (trace.get("response") or {}).get("body")
    for cap in step.get("captures", ()):
        found, value = _take(body, cap["path"])
        # Why `unless`: the token of a last page ("end") names no page, so a request for that page is left out
        if found and cap["name"] not in bindings and ("unless" not in cap or value != cap["unless"]):
            bindings[cap["name"]] = copy.deepcopy(value)


# Why 3: a sample request stopped by a limit has already failed the measurement (meter.js sampleFailure), and a few
# more show its queries; sending the other hundred, each running to the limit, took most of judging such a design.
_GIVE_UP_AFTER = 3
_LIMIT_KINDS = frozenset({"TimeLimitExceeded", "MemoryLimitExceeded"})


def _run_steps(world, steps, bindings, first_index):
    """Run plain steps (send, advance) in `world`; returns (results, stopped). Why `first_index`: a stop names the
    step's index in the whole test, also for the steps after a race."""
    results = []
    stopped_at_limit = {}
    over = False  # a request of this test passed a limit, so the test has already failed
    for offset, step in enumerate(steps):
        if "advance_ms" in step:
            world.advance(step["advance_ms"])
            results.append({"advance_ms": step["advance_ms"]})
            if world.meter:
                # Why after each advance: the meter gives the work done after an answer to the request before it
                results[-1]["deliveries"] = world.timeline.take_traces()
            continue
        if "drain_ms" in step:
            # Why shaped like an advance: the meter reads the deliveries made in it the same way
            results.append({"advance_ms": world.timeline.drain(step["drain_ms"]),
                            "deliveries": world.timeline.take_traces()})
            continue
        if "actions" in step:
            # Why ticked first: health checks due before a fault must see the target as it was
            world.tick_parts()
            done = [world.perform(act["part"], act["action"], act.get("args")) for act in step["actions"]]
            # Why the answers only for the meter: it reads table sizes; a test's faults answer nothing it needs
            results.append({"actions": step["actions"], **({"results": done} if world.meter or step.get("keep") else {})})
            continue
        try:
            send = _concrete(step["send"], bindings)
        except _Unbound as err:
            if step.get("skip_unbound"):
                results.append({"skipped": True})
                continue
            return results, {"step": first_index + offset, "message": f"${err.name} was never captured"}
        # Why only marked sends: a mark says the send is one of the meter's samples of that endpoint
        endpoint = (step.get("mark") or {}).get("endpoint")
        # Why the rest of a test's requests are not sent: each may run to the limit again, and a test with two hundred
        # of them would judge for minutes to reach the same verdict. The meter's samples go by _GIVE_UP_AFTER instead.
        if stopped_at_limit.get(endpoint, 0) >= _GIVE_UP_AFTER or (over and not endpoint):
            results.append({"skipped": True})
            continue
        trace = world.send(send).to_dict()
        if endpoint and (trace.get("error") or {}).get("kind") in _LIMIT_KINDS:
            stopped_at_limit[endpoint] = stopped_at_limit.get(endpoint, 0) + 1
        over = over or (trace.get("error") or {}).get("kind") in _LIMIT_KINDS
        _bind(step, trace, bindings)
        results.append({"request": send, "trace": trace})
    return results, None


def _setup_calls(results):
    """The concrete run_world calls of steps already run. Why concrete: a race replays its setup in a fresh world per
    schedule, and the same seed gives the same generated values there, so the substituted sends are the same ones."""
    calls = []
    for r in results:
        if "actions" in r:
            calls.append({"actions": r["actions"]})
        elif r.get("skipped"):
            continue
        elif "advance_ms" in r:
            calls.append({"advance_ms": r["advance_ms"]})
        else:
            calls.append({"send": r["request"]})
    return calls


def run_test(req):
    """Run one test's steps; the JSON shape of entry.run_test.

    Input  run_world's setup ("seed", "files", "parts", "latency", "frontdoor") plus "steps" (see the module text);
           optional "max_single" / "max_double" for the race caps.
    Output {"ok", "violations", "error", "steps": [{"request", "trace"} | {"advance_ms"} | {"at_once": race result}],
            "bindings", "stopped": null | {"step", "message"}}. A race result is race.run_race's answer, each schedule
            with "requests" (the concrete sends), "after" (the later steps' results in that schedule's world),
            "after_bindings" and "after_stopped".
    Why at most one at_once: race.py replays one group of racing requests per schedule; a second group would need
    schedules of schedules, which no test uses (the host refuses it when the problem loads).
    """
    world = World(req["seed"], req.get("files", {}), limits=limits_from(req.get("limits")), parts=req.get("parts", ()),
                  latency=req.get("latency"), frontdoor=req.get("frontdoor"), meter=bool(req.get("meter")))
    with contextlib.closing(world):  # Why closing: see World.close
        return _run_in(world, req)


def _run_in(world, req):
    """run_test's answer from its built world. Why apart: the world is closed on every way out."""
    violations = world.part_errors + world.sandbox.check_all()
    out = {"ok": False, "violations": violations, "error": None, "steps": [], "bindings": {}, "stopped": None}
    if violations:
        return out
    steps = req.get("steps", [])
    race_at = next((i for i, s in enumerate(steps) if "at_once" in s), None)
    bindings = {}
    before = steps if race_at is None else steps[:race_at]
    results, stopped = _run_steps(world, before, bindings, 0)
    out.update(ok=True, steps=results, bindings=bindings, stopped=stopped, crash=world.first_error)
    # Why only when true: the answer of every other test stays as it was
    if world.old_read:
        out["old_read"] = True
    if race_at is None or stopped is not None:
        return out
    try:
        requests = [{"send": _concrete(s["send"], bindings), "request_id": f"at_once_{n + 1}"}
                    for n, s in enumerate(steps[race_at]["at_once"])]
    except _Unbound as err:
        out["stopped"] = {"step": race_at, "message": f"${err.name} was never captured"}
        return out
    after_steps = steps[race_at + 1:]

    # Why a fresh copy of the bindings per schedule: a step after the race may capture what that schedule's winner made
    def after(schedule_world):
        own = dict(bindings)
        done, halt = _run_steps(schedule_world, after_steps, own, race_at + 1)
        return {"after": done, "after_bindings": own, "after_stopped": halt,
                **({"old_read": True} if schedule_world.old_read else {})}

    race_req = {k: req[k] for k in ("seed", "files", "parts", "latency", "frontdoor", "max_single", "max_double", "limits")
                if k in req}
    race_req.update(setup=_setup_calls(results), requests=requests)
    world.close()  # Why already here: the schedules replay the setup in worlds of their own
    race = _race.run_race(race_req, after=after)
    for schedule in race.get("schedules", []):
        schedule["requests"] = [r["send"] for r in requests]
    out["steps"].append({"at_once": race})
    return out
