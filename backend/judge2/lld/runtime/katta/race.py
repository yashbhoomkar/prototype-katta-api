"""Two reader requests "at the same time" in one process: the race runner behind L-G10 (plan phase L5, api #152).

The question: Pyodide has no threads, yet the race test (23-LLD-JUDGE-PLAN.md section 7.1, L-G10) must run two
requests at once, switching between them at every call to another part (21 section 13 row 18: each SQL statement is
atomic, so a statement is the unit of a switch), deterministically and the same in the browser and on the server
(row 15: one visible race in Run, all of them on Submit).

Decision: option C, deterministic replay (decided by Claude in L5; the plan's proposal was A).
  * How it works. A schedule says, for example, "run A until it has made 1 call to a part, then B to the end, then A
    to the end". A runs live; when it is about to make its 2nd call, the world's race hook raises RaceSwitch, a
    BaseException, so A stops there without making that call. B runs. A then runs again FROM THE START: its first call
    is answered from what was recorded the first time (same value, or the same exception raised again; the clock, the
    sub-millisecond carry and the random streams are set to what they were right after that call), and from its 2nd
    call on it is live again, on the world's real clock and streams. This works because reader code is deterministic
    given what its part calls return: the sandbox gives it no wall clock, no system entropy, no threads and a pinned
    string hash.
  * Why not A, resumable functions (an AST rewrite into generators, every part call a `yield`): the rewrite must reach
    every function that can transitively call a part, and it breaks wherever C code calls Python back (a `sorted(...,
    key=f)` or `map(f, ...)` whose `f` calls a part cannot yield through the C frame), `yield` is not allowed inside a
    comprehension, `__init__` and the other special methods, properties and lambdas cannot be generators, decorators
    and functions passed as values hide which calls need `yield from`, and the runtime's own clients would need the
    same rewrite; tracebacks would also show generator frames. C needs no rewrite at all, so line numbers, tracebacks
    and every Python construct behave exactly as in a plain run.
  * Why not B, threads with a seeded hand-over on the server only: Pyodide has no threads, so the browser could not run
    the one visible race that Run shows (row 15), and the server would run different code from the browser, which
    breaks "same seed, same trace" between them. C runs in both unchanged.
  * Not considered further: stack switching (greenlet, or JSPI in Pyodide); it needs a package the runtime does not
    ship (no installs) and JSPI is not in every browser.
  * Cost of C: a request is re-run from the start once per switch, so a schedule costs O(calls^2) reader statements
    per request; handlers make a handful of calls, and the schedule count is capped (below).

What the replay keeps exact, and how:
  * Traces: each attempt has its own Trace; a paused attempt's trace is thrown away, and the final attempt's trace
    holds every hop once (replayed hops are copies of the recorded ones, with the same times).
  * The meter: a replayed call never reaches the part, so part counters see each live call exactly once.
  * Errors: an exception raised by a recorded call is raised again as the same object (its attributes as they were
    when it was raised, a fresh traceback), so `except UniqueViolation` and its `sqlstate` behave identically.
  * Process memory: before each attempt the reader's memory is snapshotted (race_memory.py) and, if the attempt is
    paused, put back in place, so the replay does not apply its own changes twice. The consequence, by design: a
    request's changes to in-process memory happen only in its last attempt, i.e. after the requests that ran while it
    was paused. In the real system two racing requests run on different server copies (requests alternate between
    copies), so they share no memory; L6 binds each copy to its own modules.
  * Divergence: each replayed call is compared with its record (part, operation, arguments, clock). If the replay
    asks for something else, or finishes with recorded calls left over, the schedule is reported as diverged instead
    of producing a wrong answer. That happens only when a request's path depends on something the replay cannot
    reproduce: memory another racing request changed (impossible across real copies), or object identity (`id()`).

The pause cannot be swallowed: RaceSwitch is a BaseException; `except Exception` does not catch it, and the static check
refuses bare `except:`, the name `BaseException`, defining `__exit__`, and `return`/`break` in `finally`. A `finally`
or an `except` block that calls a part while the pause is unwinding gets RaceSwitch again at once (the pause is
sticky), and that call never reaches the part. If a pause were swallowed anyway, the runner still treats the attempt as
paused (it reads its own flag, not the outcome).

Which schedules (two requests): both one-at-a-time orders; every single switch ("A until its k-th call, B to the end, A
to the end", every k, both ways round); and double switches ("A until j, B until k, A to the end, B to the end"), all of
them when few, otherwise a seeded sample. Capped by MAX_SINGLE_SWITCHES and MAX_DOUBLE_SWITCHES. More than two
requests run only explicit schedules for now.

The full linearizability check (against the behaviour model, model.py) is L9's. `serial_match` here only compares a
schedule's outcome with the one-at-a-time orders (responses and final SQL rows), enough to show the alias race caught.
"""

import copy

from .race_memory import MemorySnapshot
from .rand import Rand
from .sandbox.errors import RaceSignal
from .trace import Hop
from .world import World

# Why 32 single switches: two handlers of 16 part calls each are already far past any honest URL-shortener or
# rider-assignment handler (2 to 6 calls), and each schedule is a fresh world plus re-runs; 32 keeps a race test near a
# second in Pyodide. Above the cap a seeded sample is taken, so the same seed still gives the same schedules.
MAX_SINGLE_SWITCHES = 32
# Why 16 double switches: a second switch matters for three-step patterns (read, check, write), but their number grows
# with the product of the two call counts; 16 sampled ones catch the common shapes without the product blowing up.
MAX_DOUBLE_SWITCHES = 16

# Why letters: schedule labels read like the plan's prose ("A until 1, then B, then A").
_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"


class RaceSwitch(RaceSignal):
    """Raised at a racing request's call to a part when the schedule says "switch to the other request here"."""


class RaceDiverged(RaceSignal):
    """Raised when a replayed request asks for a different call than it made the first time (see the module text)."""


class _Record:
    """One live call a racing request made: what it asked, when, and what came back."""

    __slots__ = ("key", "before", "after_time", "after_rand", "value", "error", "error_state", "hops")

    def __init__(self, key, before):
        self.key = key
        self.before = before
        self.after_time = None
        self.after_rand = None
        self.value = None
        self.error = None
        self.error_state = None
        self.hops = ()


class _RequestRun:
    """One racing request across its attempts: its spec, the calls recorded so far, and where it started."""

    def __init__(self, index, spec):
        self.index = index
        self.spec = spec
        self.request_id = spec.get("request_id") or _LETTERS[index % 26]
        self.records = []
        self.started = False
        self.start_time = None
        self.start_rand = None
        self.done = False
        self.trace = None
        self.diverged = None
        self.attempts = 0


def _frozen(value):
    """A private copy of a recorded value. Why: the reader may change what a call returned (append to its rows), and
    the replay must hand back what the part returned, not what the first attempt made of it."""
    try:
        return copy.deepcopy(value)
    except Exception:  # noqa: BLE001 - an object that cannot be copied is handed back as it is
        return value


def _hop_copy(hop):
    """A new Hop with the same fields. Why a copy: the recorded hop belongs to a trace that is thrown away."""
    out = Hop(hop.part, hop.copy, hop.operation, hop.start_ms)
    out.outcome = hop.outcome
    out.end_ms = hop.end_ms
    out.detail = _frozen(hop.detail)
    return out


def _exception_state(err):
    """The exception's attributes when it was raised. Why: the reader may set attributes on a caught error."""
    try:
        return dict(object.__getattribute__(err, "__dict__"))
    except AttributeError:
        return None


class _Attempt:
    """The world's race hook while one attempt of one request runs: replays recorded calls, then runs live ones."""

    def __init__(self, world, run, allowance, live_time, live_rand, order, first):
        self._world = world
        self._run = run
        # Why an allowance: how many NEW live calls this attempt may make before it pauses (None: no limit).
        self._allowance = allowance
        self._live_time = live_time
        self._live_rand = live_rand
        self._order = order
        self._next = 0
        self._live = 0
        # Why `went_live` starts true for a first attempt: it began on the world's real time and streams already.
        self.went_live = first
        self.stopped = None
        self.message = None

    # Why: after the attempt, the runner checks that the replay used up every recorded call (else it diverged).
    @property
    def replayed(self):
        return min(self._next, len(self._run.records))

    def _stop(self, signal, message=None):
        # Why sticky: once stopped, every later call (from a `finally`, say) raises the same signal again.
        self.stopped = signal
        self.message = message
        raise signal(message or signal.__name__)

    # Why one entry point: World.call_part hands every depth-0 call of the racing request here, so replay, pause and
    # live calls are decided in one place, in call order.
    def call(self, name, op, args, kwargs):
        if self.stopped is not None:
            raise self.stopped(self.message or self.stopped.__name__)
        index = self._next
        self._next += 1
        records = self._run.records
        if index < len(records):
            return self._replay(index, records[index], (name, op, args, kwargs))
        if self._allowance is not None and self._live >= self._allowance:
            self._stop(RaceSwitch)
        # Why the time is read before the switch to real time: a later replay compares against the clock the reader's
        # code saw here, which is the replayed one.
        seen = self._world.time_state()
        if not self.went_live:
            # Why here: the replay is over, so the request goes on in the world's real time and random streams.
            self._world.restore_time(self._live_time)
            self._world.rand.restore(self._live_rand)
            self.went_live = True
        return self._live_call(name, op, args, kwargs, seen)

    # Why the comparison before answering: a recorded answer is only right for the very call that got it.
    def _replay(self, index, record, key):
        world = self._world
        try:
            same = record.key == key and record.before == world.time_state()
        except Exception:  # noqa: BLE001 - arguments that cannot be compared count as different
            same = False
        if not same:
            self._stop(RaceDiverged, f"request {self._run.request_id} made a different call #{index + 1} when run "
                                     f"again ({key[0]}.{key[1]}); its code depends on something outside its part calls")
        trace = world.current_trace
        if trace is not None:
            trace.hops.extend(_hop_copy(h) for h in record.hops)
        world.restore_time(record.after_time)
        world.rand.restore(record.after_rand)
        if record.error is not None:
            err = record.error
            if record.error_state is not None:
                state = object.__getattribute__(err, "__dict__")
                dict.clear(state)
                dict.update(state, record.error_state)
            raise err.with_traceback(None)
        return _frozen(record.value)

    # Why record errors as well as values: a later replay must fail at this call exactly as the part made it fail.
    def _live_call(self, name, op, args, kwargs, seen):
        world = self._world
        trace = world.current_trace
        first_hop = len(trace.hops) if trace is not None else 0
        record = _Record(_frozen((name, op, args, kwargs)), seen)
        try:
            value = world.live_call(name, op, args, kwargs)
        except Exception as err:
            record.error = err
            record.error_state = _exception_state(err)
            self._keep(record, trace, first_hop)
            raise
        # Why a BaseException (a limit) is not recorded: it ends the request, which then never runs again.
        record.value = _frozen(value)
        self._keep(record, trace, first_hop)
        return value

    # Why the state after the call: the replay sets the clock and the streams to it, so the code after the call sees
    # what it saw the first time.
    def _keep(self, record, trace, first_hop):
        world = self._world
        record.hops = tuple(_hop_copy(h) for h in trace.hops[first_hop:]) if trace is not None else ()
        record.after_time = world.time_state()
        record.after_rand = world.rand.state()
        self._run.records.append(record)
        self._live += 1
        self._order.append(self._run.index)


def _advance(world, run, target, order):
    """Run `run` until it has made `target` live calls in all (None: to its end); one attempt at most.

    Why one attempt per step: a schedule step is "let this request go on until its next switch point", and every
    attempt but the last one is undone (memory) or thrown away (its trace).
    """
    if run.done:
        return
    allowance = None if target is None else target - len(run.records)
    if allowance is not None and allowance <= 0 and run.started:
        return  # Why: it already made that many calls; another attempt would change nothing
    live_time, live_rand = world.time_state(), world.rand.state()
    memory = MemorySnapshot(world.sandbox, exclude=world.rand.stream_objects())
    first = not run.started
    if first:
        run.started = True
        run.start_time, run.start_rand = live_time, live_rand
    else:
        # Why the start state: the replay must see the clock and the draws it saw when it first started.
        world.restore_time(run.start_time)
        world.rand.restore(run.start_rand)
    attempt = _Attempt(world, run, allowance, live_time, live_rand, order, first)
    world.race_hook = attempt
    trace = None
    try:
        spec = run.spec
        trace = world.request(spec["module"], spec["function"], spec.get("args", []), spec.get("kwargs", {}),
                              run.request_id)
    except RaceSignal:
        pass  # the attempt's own flag says which signal it was; see below
    finally:
        world.race_hook = None
        if not attempt.went_live:
            world.restore_time(live_time)
            world.rand.restore(live_rand)
    run.attempts += 1
    if attempt.stopped is RaceSwitch:
        memory.restore()
        return
    if attempt.stopped is None and attempt.replayed < len(run.records):
        attempt.stopped, attempt.message = RaceDiverged, (
            f"request {run.request_id} finished after {attempt.replayed} calls when run again, but had made "
            f"{len(run.records)}; its code depends on something outside its part calls")
    run.done = True
    run.trace = trace
    if attempt.stopped is RaceDiverged:
        run.diverged = attempt.message


def _summary(trace):
    """What a request answered, for comparisons: the response, or the error's kind (a 500 once L6 maps it)."""
    if trace is None:
        return {"response": None, "error": "Diverged"}
    error = trace.error
    return {"response": trace.response, "error": None if error is None else error.get("kind")}


def _sql_tables(world, snapshots):
    """Each SQL database's rows per table, sorted. Why sorted: two orders may insert the same rows in another order,
    and the comparison is about which rows exist, not their storage order."""
    out = {}
    for name, _part in world.parts_of_kind("sql-database"):
        tables = snapshots.get(name, {}).get("tables", {})
        out[name] = {t: sorted(tables[t]["rows"], key=repr) for t in sorted(tables)}
    return out


def label(steps, count):
    """`[(0, 1), (1, None)]` for two requests -> "A1 B A". Why: a schedule's name in results and test messages."""
    words = [f"{_LETTERS[i]}{'' if t is None else t}" for i, t in steps]
    done = {i for i, t in steps if t is None}
    words += [_LETTERS[i] for i in range(count) if i not in done]
    return " ".join(words)


class RaceSpec:
    """One race: the world's files and parts, the setup steps, and the requests that run at once."""

    def __init__(self, req):
        self.seed = req["seed"]
        self.files = req.get("files", {})
        self.parts = req.get("parts", ())
        self.latency = req.get("latency")
        self.setup = req.get("setup", [])
        self.requests = req["requests"]

    # Why a fresh world per schedule: schedules must not see each other's data; the seed makes each start identical.
    def fresh_world(self):
        return World(self.seed, self.files, parts=self.parts, latency=self.latency)

    def run_schedule(self, steps, world=None):
        """Run one schedule: `steps` ([request index, live calls or None]), then every request to its end in order.

        Why `world` may be given: run_race builds one world to check the files and reuses it for the first schedule.
        """
        world = world or self.fresh_world()
        world.run_calls(self.setup)
        runs = [_RequestRun(i, spec) for i, spec in enumerate(self.requests)]
        order = []
        for index, target in steps:
            _advance(world, runs[index], target, order)
        for run in runs:
            _advance(world, run, None, order)
        snapshots = world.snapshots()
        diverged = next(({"request": r.index, "message": r.diverged} for r in runs if r.diverged), None)
        return {
            "label": label(steps, len(runs)),
            "steps": [[i, t] for i, t in steps],
            "order": "".join(_LETTERS[i] for i in order),
            "calls": [len(r.records) for r in runs],
            "attempts": [r.attempts for r in runs],
            "responses": [_summary(r.trace) for r in runs],
            "traces": [None if r.trace is None else r.trace.to_dict() for r in runs],
            "tables": _sql_tables(world, snapshots),
            "snapshots": snapshots,
            "part_stats": world.part_stats(),
            "diverged": diverged,
        }


def _sample(items, cap, rng):
    """`items` when within `cap`, else `cap` of them chosen by the seeded `rng`, in their original order."""
    if len(items) <= cap:
        return items, False
    picked = sorted(rng.sample(range(len(items)), cap))
    return [items[i] for i in picked], True


def two_request_schedules(calls_a, calls_b, seed, max_single=MAX_SINGLE_SWITCHES, max_double=MAX_DOUBLE_SWITCHES):
    """(singles, doubles, capped) for requests A (index 0) and B (index 1).

    `calls_a` is how many part calls A made when it ran first, `calls_b` the same for B. A switch after the last call
    (or before the first) is a one-at-a-time order, so switch points run from 1 to calls - 1.
    """
    rng = Rand(seed).stream("race-schedules")
    singles = [[(0, j), (1, None)] for j in range(1, calls_a)] + [[(1, j), (0, None)] for j in range(1, calls_b)]
    doubles = ([[(0, j), (1, k), (0, None)] for j in range(1, calls_a) for k in range(1, calls_b)]
               + [[(1, j), (0, k), (1, None)] for j in range(1, calls_b) for k in range(1, calls_a)])
    singles, capped_s = _sample(singles, max(0, min(max_single, MAX_SINGLE_SWITCHES)), rng)
    doubles, capped_d = _sample(doubles, max(0, min(max_double, MAX_DOUBLE_SWITCHES)), rng)
    return singles, doubles, capped_s or capped_d


def serial_match(outcome, serials):
    """The label of the one-at-a-time order whose responses and SQL rows equal `outcome`'s, or None.

    Why only this much: the spike must show the alias race is caught; the full check, with the behaviour model and
    values the reader generates, is L9's (`model.py`).
    """
    for serial in serials:
        if serial["responses"] == outcome["responses"] and serial["tables"] == outcome["tables"]:
            return serial["label"]
    return None


def run_race(req):
    """Every schedule of one race (see the module text); the JSON shape of entry.run_race."""
    spec = RaceSpec(req)
    world = spec.fresh_world()
    violations = world.part_errors + world.sandbox.check_all()
    if violations:
        return {"ok": False, "violations": violations, "error": None, "schedules": []}
    count = len(spec.requests)
    explicit = req.get("schedules")
    if explicit is None and count != 2:
        return {"ok": False, "violations": [], "schedules": [],
                "error": "schedules are enumerated for two requests; pass explicit `schedules` for more"}
    # Why the one-at-a-time orders first: every interleaving is judged against them (for more than two requests the
    # caller lists the orders it wants among its schedules).
    serial_steps = {1: [[]], 2: [[], [(1, None)]]}.get(count, [])
    serials = [spec.run_schedule(steps, world if i == 0 else None) for i, steps in enumerate(serial_steps)]
    counts = {"serial": len(serials), "single": 0, "double": 0, "capped": False}
    if explicit is not None:
        others = [[(i, t) for i, t in steps] for steps in explicit]
    else:
        calls_a, calls_b = serials[0]["calls"][0], serials[1]["calls"][1]
        singles, doubles, capped = two_request_schedules(
            calls_a, calls_b, spec.seed, req.get("max_single", MAX_SINGLE_SWITCHES),
            req.get("max_double", MAX_DOUBLE_SWITCHES))
        counts.update(single=len(singles), double=len(doubles), capped=capped)
        others = singles + doubles
    unused = world if not serials else None
    schedules = serials + [spec.run_schedule(steps, unused if i == 0 else None) for i, steps in enumerate(others)]
    for schedule in schedules:
        schedule["matches_serial"] = serial_match(schedule, serials) if serials else None
    return {"ok": True, "violations": [], "error": None, "counts": counts, "schedules": schedules}
