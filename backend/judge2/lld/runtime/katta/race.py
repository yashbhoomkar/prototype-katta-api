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
  * Import-time calls: a part call made while a reader module is being imported is set-up, not the request's; the
    world sends it straight to the part (no record, no switch point) and the memory snapshot keeps the module
    imported, so it runs once in every schedule (code review of PR 155).
  * Process memory: before each attempt the reader's memory is snapshotted (race_memory.py) and, if the attempt is
    paused, put back in place, so the replay does not apply its own changes twice. The consequence, by design: a
    request's changes to in-process memory happen only in its last attempt, i.e. after the requests that ran while it
    was paused. In the real system two racing requests run on different server copies (requests alternate between
    copies), so they share no memory; L6 binds each copy to its own modules.
  * Requests through main.py (L6 part 2): a racing request may be a main.py send ({"send": {method, path, body}})
    instead of a module function. Request i is pinned to server copy i+1 (World.copy_pin), in every attempt, so two
    racing sends run on different copies as at work, and a replay meets the same copy's memory. The switch points are
    the calls of the reader's handler (the outermost reader code, World._reader_depth); main.py and the front parts it
    passes run again on each attempt (their counters count each attempt; their answers are the same, because the
    clock and streams are replayed). Every copy's module table is in the memory snapshot.
  * Divergence: each replayed call is compared with its record (part, operation, arguments, clock), through a key
    of plain values built once per call (_KeyBuilder; no reader method runs). If the replay asks for something else,
    finishes with recorded calls left over, or uses every record and returns without reaching the call it was paused
    at, the schedule is reported as diverged instead of producing a wrong answer. That happens only when a request's path depends on something the replay cannot
    reproduce: memory another racing request changed (impossible across real copies), or object identity (`id()`).

The pause cannot be swallowed: RaceSwitch is a BaseException; `except Exception` does not catch it, and the static check
refuses bare `except:`, the name `BaseException`, defining `__exit__`, and `return`/`break` in `finally`. A `finally`
or an `except` block that calls a part while the pause is unwinding gets RaceSwitch again at once (the pause is
sticky), and that call never reaches the part. If a pause were swallowed anyway, the runner still treats the attempt as
paused (it reads its own flag, not the outcome).

SQL transactions (L17, 23 section 14.2). The databases keep sessions apart for the racing requests (parts/sql_race.py),
and a replayed call never reaches them, so a paused request's transaction stays as it was.
  * Waiting: a statement that meets another's row lock raises RaceWait out of its live call, which is not recorded. The
    runner lets the holder go on, one call at a time, until the lock is free, then runs the waiter again up to that call.
    A wait is part of the outcome, never a failure of the schedule.
  * "Both read, then both write": a step [request, calls, "read"] runs the request to its next call and lets the database
    keep what that statement would read, without running it; it runs later, against those rows. Enumerated for the
    writes that read rows by SELECT.

Which schedules (two requests): both one-at-a-time orders; every single switch ("A until its k-th call, B to the end, A
to the end", every k, both ways round); and double switches ("A until j, B until k, A to the end, B to the end"), all of
them when few, otherwise a seeded sample; and the "both read" ones above. Capped by MAX_SINGLE_SWITCHES and
MAX_DOUBLE_SWITCHES (also the cap of the "both read" ones). More than two
requests run only explicit schedules for now.

The full linearizability check (against the behaviour model, model.py) is L9's. `serial_match` here only compares a
schedule's outcome with the one-at-a-time orders (responses and final SQL rows), enough to show the alias race caught.
"""

import contextlib
import copy
import types

from .parts.sql_race import RaceWait
from .race_memory import MemorySnapshot, RaceMemoryError, instance_dict, slot_descriptors
from .rand import Rand
from .sandbox import owned
from .sandbox.errors import RaceSignal
from .sandbox.limits import limits_from
from .trace import Hop
from .world import World

# Why 32 single switches: two handlers of 16 part calls each are already far past any honest URL-shortener or
# rider-assignment handler (2 to 6 calls), and each schedule is a fresh world plus re-runs; 32 keeps a race test near a
# second in Pyodide. Above the cap a seeded sample is taken, so the same seed still gives the same schedules.
MAX_SINGLE_SWITCHES = 32
# Why 16 double switches: a second switch matters for three-step patterns (read, check, write), but their number grows
# with the product of the two call counts; 16 sampled ones catch the common shapes without the product blowing up.
MAX_DOUBLE_SWITCHES = 16

# Why letters: schedule labels read like the plan's prose ("A until 1, then B, then A"); one letter per request, so a
# race takes at most 26 requests (run_race refuses more) and a request's default id is its label letter.
_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
# Why: the counts every answer carries, also an early refusal (code review of PR 155), so callers never test for it.
_ZERO_COUNTS = {"serial": 0, "single": 0, "double": 0, "capped": False}

# Why these as plain values in a call key: their equality is C code and means "same value" (floats and complex go by
# repr, so NaN equals NaN and 0.0 differs from -0.0, as they would in a statement's text).
_KEY_SCALARS = frozenset({int, str, bytes, bool, type(None)})
_KEY_REPR = frozenset({float, complex})
# Why a budget of nodes and of depth: a key is built on every part call; an argument that holds the world (a client
# passed as a SQL parameter) or nests very deep is described as "opaque" instead of being walked.
_KEY_MAX_NODES = 10_000
_KEY_MAX_DEPTH = 64
# Why identity for these: two different functions or classes are different arguments even with equal contents.
_KEY_IDENTITY = (types.FunctionType, types.BuiltinFunctionType, types.MethodType, types.ModuleType, type)


class RaceSwitch(RaceSignal):
    """Raised at a racing request's call to a part when the schedule says "switch to the other request here"."""


class RaceDiverged(RaceSignal):
    """Raised when a replayed request asks for a different call than it made the first time (see the module text)."""


class _Opaque:
    """Stands in a call key for a value the key cannot describe. Why equal to nothing but itself: a replay builds a new
    one, so the call counts as different and the schedule is reported as diverged rather than guessed."""

    __slots__ = ()


class _KeyBuilder:
    """Builds one call's comparison key: plain tuples of plain values, never the reader's objects.

    Why (code review of PR 155): the replay compared the raw arguments with `==`, and an HttpRequest (no `__eq__`)
    equals only itself, so every switched schedule of a race with an http call was reported as diverged. A reader
    object's `__eq__` would also have run. The key describes each value by its type and contents, read through the
    built-in types' own functions and the instance's real `__dict__` and slots (race_memory), so no reader method
    runs and two calls are equal exactly when they asked the same thing.
    """

    def __init__(self):
        self._nodes = 0
        self._active = set()

    def key(self, value, depth=0):
        self._nodes += 1
        if self._nodes > _KEY_MAX_NODES or depth > _KEY_MAX_DEPTH:
            raise _TooBig
        kind = type(value)
        if kind in _KEY_SCALARS:
            return (kind.__name__, value)
        if kind in _KEY_REPR:
            return (kind.__name__, kind.__repr__(value))
        if id(value) in self._active:
            return ("cycle",)  # Why: a value that holds itself; the same shape on a replay gives the same key
        self._active.add(id(value))
        try:
            return self._compound(value, kind, depth + 1)
        finally:
            self._active.discard(id(value))

    def _compound(self, value, kind, depth):
        name = f"{kind.__module__}.{kind.__qualname__}"
        reader = any(owned.is_reader_class(k) for k in kind.__mro__)
        if issubclass(kind, dict):
            shape = ("dict", tuple((self.key(k, depth), self.key(v, depth)) for k, v in dict.items(value)))
        elif issubclass(kind, (list, tuple)):
            items = list.__iter__(value) if issubclass(kind, list) else tuple.__iter__(value)
            shape = ("seq", tuple(self.key(x, depth) for x in items))
        elif issubclass(kind, (set, frozenset)):
            # Why sorted by repr: a set's iteration order depends on its history, not on what it holds.
            items = set.__iter__(value) if issubclass(kind, set) else frozenset.__iter__(value)
            shape = ("set", tuple(sorted((self.key(x, depth) for x in items), key=repr)))
        elif issubclass(kind, (bytearray, str, int, float, bytes, complex)):
            # Why the base type's own repr: a reader subclass of str or int would otherwise be read through its
            # own (overridable) methods.
            base = next(b for b in (bytearray, str, int, float, bytes, complex) if issubclass(kind, b))
            shape = ("value", base.__repr__(value))
        elif issubclass(kind, _KEY_IDENTITY):
            return (name, "same", value)
        elif not reader and kind.__eq__ is not object.__eq__ and instance_dict(value) is None \
                and not slot_descriptors(kind):
            # Why the value itself: a runtime or library value type with its own equality and no Python state to
            # read (a datetime, a Decimal); its `__eq__` is not the reader's.
            return (name, "value", value)
        else:
            shape = ("object",)
        # Why the attributes too (instances of the reader's classes, HttpRequest, a KV condition): they are what the
        # object says; the dict and the slots are read without the class's own methods.
        attrs = instance_dict(value)
        state = self.key(attrs, depth) if attrs is not None else None
        slots = []
        for descriptor in slot_descriptors(kind):
            try:
                slots.append(self.key(descriptor.__get__(value, kind), depth))
            except AttributeError:
                slots.append(("unset",))
        return (name, shape, state, tuple(slots))


class _TooBig(Exception):
    """Raised inside a key build that went past its budget. Why: the whole key becomes opaque, not a partial one."""


def _call_key(name, op, args, kwargs):
    """The comparison key of one part call (see _KeyBuilder); built once per call, recorded with it."""
    try:
        builder = _KeyBuilder()
        return (name, op, builder.key(args), builder.key(kwargs))
    except (_TooBig, RecursionError, TypeError, ValueError, AttributeError):
        return (name, op, _Opaque())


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
        self.request_id = spec.get("request_id") or _LETTERS[index]
        self.records = []
        # Why (code review of PR 155): the key and clock of the call the last attempt was paused at. The next attempt
        # must reach that very call once the records are used up; returning before it means its path changed.
        self.paused_at = None
        self.started = False
        self.start_time = None
        self.start_rand = None
        self.done = False
        self.trace = None
        self.diverged = None
        self.attempts = 0
        self.reads = []  # which of the recorded calls were writes that read by SELECT (for "both read" schedules)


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

    def __init__(self, world, run, allowance, live_time, live_rand, order, first, race, read):
        self._race = race
        # Why: at the end of the allowance, have the database read for the next call before pausing (see module text)
        self._read = read
        self.waiter = None  # the session that met a lock, when the attempt stopped to wait
        self._world = world
        self._run = run
        # Why an allowance: how many NEW live calls this attempt may make before it pauses (None: no limit).
        self._allowance = allowance
        self._live_time = live_time
        self._live_rand = live_rand
        self._order = order
        self._next = 0
        self._live = 0
        # Why: whether this attempt got to the call the previous one was paused at (see _RequestRun.paused_at).
        self.reached_pause = run.paused_at is None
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
        # Why built once here: the same key serves the replay's comparison, the pause point and the new record.
        key = _call_key(name, op, args, kwargs)
        if index < len(records):
            return self._replay(index, records[index], key)
        # Why the time is read before the switch to real time: a later replay compares against the clock the reader's
        # code saw here, which is the replayed one.
        seen = self._world.time_state()
        if not self.reached_pause:
            self.reached_pause = True
            try:
                same = self._run.paused_at == (key, seen)
            except Exception:  # noqa: BLE001 - keys hold plain values; a library value that cannot compare differs
                same = False
            if not same:
                self._stop(RaceDiverged, f"request {self._run.request_id} made a different call #{index + 1} when run "
                                         f"again ({name}.{op}) than the one it was paused at; its code depends on "
                                         "something outside its part calls")
        if self._allowance is not None and self._live >= self._allowance:
            self._run.paused_at = (key, seen)
            if self._read:
                self._world.take_read(name, op, args)
            self._stop(RaceSwitch)
        self._run.paused_at = None
        if not self.went_live:
            # Why here: the replay is over, so the request goes on in the world's real time and random streams.
            self._world.restore_time(self._live_time)
            self._world.rand.restore(self._live_rand)
            self.went_live = True
        return self._live_call(name, op, args, kwargs, key, seen)

    # Why the comparison before answering: a recorded answer is only right for the very call that got it.
    def _replay(self, index, record, key):
        world = self._world
        try:
            same = record.key == key and record.before == world.time_state()
        except Exception:  # noqa: BLE001 - keys hold plain values; a library value that cannot compare differs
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

    def after_import(self):
        """A reader module finished importing during this attempt (its import-time part calls went to the parts).

        Why (code review of PR 155): the module stays imported, so a replay never runs the import again, yet the
        import moved the clock (and maybe the random streams). The replay must still see the time and draws it saw
        after the import, so they are folded into the state the replay sets before that point: the request's start
        state when no call was recorded yet, else the state after the last recorded call. (Reader code between that
        call and the import that reads the clock sees the later time on a replay; if that changes a part call, the
        schedule is reported as diverged, never guessed.)
        """
        if not self.went_live:
            return  # Why: a replayed stretch cannot import anew; the attempt that first ran it already did
        world, run = self._world, self._run
        if run.records:
            run.records[-1].after_time, run.records[-1].after_rand = world.time_state(), world.rand.state()
        else:
            run.start_time, run.start_rand = world.time_state(), world.rand.state()

    # Why record errors as well as values: a later replay must fail at this call exactly as the part made it fail.
    def _live_call(self, name, op, args, kwargs, key, seen):
        world = self._world
        trace = world.current_trace
        first_hop = len(trace.hops) if trace is not None else 0
        record = _Record(key, seen)
        race = self._race
        race.pausable, race.saw_read = world.session_key, False
        try:
            value = world.live_call(name, op, args, kwargs)
        except RaceWait:
            # Why not recorded: the call did not happen; the next attempt must reach this very one again
            self.stopped, self.waiter = RaceWait, race.pausable
            self._run.paused_at = (key, seen)
            raise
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
        if self._race.saw_read:
            self._run.reads.append(len(self._run.records))
        record.hops = tuple(_hop_copy(h) for h in trace.hops[first_hop:]) if trace is not None else ()
        record.after_time = world.time_state()
        record.after_rand = world.rand.state()
        self._run.records.append(record)
        self._live += 1
        self._order.append(self._run.index)


class _NoPartCalls:
    """The race hook while the reader's memory is saved or put back. Why: a reader `__hash__` or `__eq__` that runs
    there (race_memory's guard) belongs to no request, so a part call from it must not reach the part; the RaceSignal
    cannot be caught by `except Exception` and ends the guarded step, which becomes a RaceMemoryError."""

    def call(self, name, op, args, kwargs):
        raise RaceSignal(f"a part call ({name}.{op}) while the race runner was saving or restoring memory")


_NO_PART_CALLS = _NoPartCalls()


def _memory_step(world, fn):
    """Run one save or restore of the reader's memory with part calls refused (see _NoPartCalls)."""
    world.race_hook = _NO_PART_CALLS
    try:
        return fn()
    finally:
        world.race_hook = None


def _advance(world, race, runs, index, target, order, read=False):
    """Run request `index` until it has made `target` live calls in all (None: to its end). When it must wait for
    another request's lock, that one runs on first, then this one is tried again."""
    run = runs[index]
    while (waiter := _attempt(world, race, run, target, order, read)) is not None:
        while (holder := race.blocker(waiter)) is not None:
            other = next(r for r in runs if r.request_id == holder[0])
            # Why once each: the message says who waited for whom, not how many times it was tried
            if (index, other.index) not in race.waited:
                race.waited.append((index, other.index))
            # Why one call at a time: the waiter goes on as soon as the lock is free
            _advance(world, race, runs, other.index, len(other.records) + 1, order)


def _attempt(world, race, run, target, order, read):
    """One attempt of one schedule step; the session that must wait, or None when the step is done.

    Why one attempt per step: a schedule step is "let this request go on until its next switch point", and every
    attempt but the last one is undone (memory) or thrown away (its trace).
    """
    if run.done:
        return
    allowance = None if target is None else target - len(run.records)
    if allowance is not None and allowance <= 0 and run.started and not (read and allowance == 0):
        return  # Why: it already made that many calls; another attempt would change nothing
    live_time, live_rand = world.time_state(), world.rand.state()
    sandbox = world.sandbox
    memory = _memory_step(world, lambda: MemorySnapshot(sandbox, exclude=world.rand.stream_objects(),
                                                         guard=sandbox.run_guarded))
    first = not run.started
    if first:
        run.started = True
        run.start_time, run.start_rand = live_time, live_rand
    else:
        # Why the start state: the replay must see the clock and the draws it saw when it first started.
        world.restore_time(run.start_time)
        world.rand.restore(run.start_rand)
    attempt = _Attempt(world, run, allowance, live_time, live_rand, order, first, race, read)
    world.race_hook = attempt
    # Why: a module the attempt imports is saved as it is right after the import and stays imported (add_loaded),
    # and the time the import took is kept for the replay (after_import).
    def loaded():
        memory.add_loaded()
        attempt.after_import()
    sandbox.on_loaded = loaded

    # Why saved as each copy is entered and not all at the start: a request runs on one copy or two, and walking all 64
    # before every attempt took most of a race test. The hook is put back because the save refuses part calls meanwhile.
    def entering(table):
        hook = world.race_hook
        try:
            _memory_step(world, lambda: memory.add_table(table.values()))
        finally:
            world.race_hook = hook
    world.on_table = entering
    trace = None
    try:
        spec = run.spec
        if "send" in spec:
            # Why the pin: see the module text (each racing send on its own server copy, in every attempt)
            world.copy_pin = run.index
            trace = world.send(spec["send"], run.request_id)
        else:
            trace = world.request(spec["module"], spec["function"], spec.get("args", []), spec.get("kwargs", {}),
                                  run.request_id)
    except RaceSignal:
        pass  # the attempt's own flag says which signal it was; see below
    finally:
        world.race_hook = None
        world.on_table = None
        world.copy_pin = None
        sandbox.on_loaded = None
        if not attempt.went_live:
            world.restore_time(live_time)
            world.rand.restore(live_rand)
    run.attempts += 1
    if memory.failed is not None:
        raise memory.failed
    if attempt.stopped is RaceSwitch or attempt.stopped is RaceWait:
        _memory_step(world, memory.restore)
        return attempt.waiter
    if attempt.stopped is None and attempt.replayed < len(run.records):
        attempt.stopped, attempt.message = RaceDiverged, (
            f"request {run.request_id} finished after {attempt.replayed} calls when run again, but had made "
            f"{len(run.records)}; its code depends on something outside its part calls")
    elif attempt.stopped is None and not attempt.reached_pause:
        # Why (code review of PR 155): every record was used, yet the request returned before the call it was
        # paused at (an in-memory check another request changed, say); its answer would be a made-up one.
        attempt.stopped, attempt.message = RaceDiverged, (
            f"request {run.request_id} finished after {attempt.replayed} calls when run again, without reaching call "
            f"#{len(run.records) + 1} it had been paused at; its code depends on something outside its part calls")
    run.done = True
    run.trace = trace
    if attempt.stopped is RaceDiverged:
        run.diverged = attempt.message
        # Why: a diverged replay is never resumed, so what it left open would block the schedule's later requests
        world.end_request(run.request_id)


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
    # Why the "r": a step that ends by reading for its next write
    words = [f"{_LETTERS[i]}{'' if t is None else t}{'r' if read else ''}" for i, t, *read in steps]
    done = {i for i, t, *_ in steps if t is None}
    words += [_LETTERS[i] for i in range(count) if i not in done]
    return " ".join(words)


_NTH = ("first", "second", "third")


def _who(index):
    """Why words and not the label's letter: the reader never chose a name for a request."""
    return f"the {_NTH[index]} request" if index < len(_NTH) else f"request {index + 1}"


def told(steps, count, waits):
    """A schedule in plain words, for a failed test's message. Why beside `label`: "A1r B A" means nothing to a reader,
    who must learn what ran between their statements, and whether one worked from old rows or had to wait."""
    said, paused, done = [], set(), set()
    for index, target, *read in steps:
        if target is None:
            said.append(f"{_who(index)} " + ("then finished" if index in paused else "ran from start to end"))
            done.add(index)
        elif read:
            said.append(f"{_who(index)} read what its next write depends on and paused before writing")
            paused.add(index)
        else:
            said.append(f"{_who(index)} paused after {target} call{'' if target == 1 else 's'} to other parts")
            paused.add(index)
    for index in range(count):
        if index not in done:
            said.append(f"{_who(index)} " + ("then finished" if index in paused else "ran from start to end"))
    text = "; ".join(said)
    if any(read for _, _, *read in steps):
        text += "; a write that had already read did not see the rows changed after its read"
    for waiter, holder in waits:
        text += f"; {_who(waiter)} had to wait for a row that {_who(holder)} had locked"
    return text


class RaceSpec:
    """One race: the world's files and parts, the setup steps, and the requests that run at once."""

    def __init__(self, req):
        self.seed = req["seed"]
        self.files = req.get("files", {})
        self.parts = req.get("parts", ())
        self.latency = req.get("latency")
        self.setup = req.get("setup", [])
        self.requests = req["requests"]
        self.frontdoor = req.get("frontdoor")
        # Why: a problem's own limits (L-G13) hold in a race as in any test
        self.limits = limits_from(req.get("limits"))
        # Why (L8): a test may send more requests after the race (testrun.py, "the alias works whichever create won");
        # they run in each schedule's world once the racing requests finished, and their results join the schedule.
        self.after = None

    # Why a fresh world per schedule: schedules must not see each other's data; the seed makes each start identical.
    # Why the front door (L6 part 2): racing sends enter through main.py, built from the same description.
    def fresh_world(self):
        return World(self.seed, self.files, limits=self.limits, parts=self.parts, latency=self.latency,
                     frontdoor=self.frontdoor)

    def run_schedule(self, steps, world=None):
        """Run one schedule: `steps` ([request index, live calls or None], plus "read" for a read-first step), then
        every request to its end in order.

        Why `world` may be given: run_race builds one world to check the files and reuses it for the first schedule.
        """
        # Why closing: see World.close; only the plain rows, traces and counts below outlive a schedule
        with contextlib.closing(world or self.fresh_world()) as world:
            return self._run_in(world, steps)

    def _run_in(self, world, steps):
        """run_schedule in its world. Why apart: the world is closed on every way out."""
        world.run_calls(self.setup)
        runs = [_RequestRun(i, spec) for i, spec in enumerate(self.requests)]
        order = []
        race = world.begin_race()
        for index, target, *read in steps:
            _advance(world, race, runs, index, target, order, bool(read))
        for run in runs:
            _advance(world, race, runs, run.index, None, order)
        world.end_race()
        snapshots = world.snapshots()
        diverged = next(({"request": r.index, "message": r.diverged} for r in runs if r.diverged), None)
        # Why after the snapshot: `tables` and `serial_match` describe what the race itself left behind
        after = self.after(world) if self.after is not None else {}
        return {**after,
            "label": label(steps, len(runs)),
            "told": told(steps, len(runs), race.waited),
            "steps": [list(step) for step in steps],
            "order": "".join(_LETTERS[i] for i in order),
            "calls": [len(r.records) for r in runs],
            "reads": [r.reads for r in runs],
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


def read_first_schedules(reads_a, reads_b):
    """"Both read, then both write" for two requests, both ways round. `reads_a`: which of A's calls are writes that
    read by SELECT. Why also the other's whole run between one's read and write: only so does the one that read
    earlier write last."""
    out = []
    for i, mine, j, theirs in ((0, reads_a, 1, reads_b), (1, reads_b, 0, reads_a)):
        for k in mine:
            out.append([(i, k, "read"), (j, None), (i, None)])
            out += [[(i, k, "read"), (j, m, "read"), (i, None), (j, None)] for m in theirs]
    return out


def serial_match(outcome, serials):
    """The label of the one-at-a-time order whose responses and SQL rows equal `outcome`'s, or None.

    Why only this much: the spike must show the alias race is caught; the full check, with the behaviour model and
    values the reader generates, is L9's (`model.py`).
    """
    for serial in serials:
        if serial["responses"] == outcome["responses"] and serial["tables"] == outcome["tables"]:
            return serial["label"]
    return None


def _refused(error, violations=()):
    """An answer that ran no schedule. Why one builder: every early return has the same keys, `counts` included."""
    return {"ok": False, "violations": list(violations), "error": error, "counts": dict(_ZERO_COUNTS), "schedules": []}


def _is_count(value):
    """A whole number of calls or switches, 0 or more. Why not bool: `True` is an int to Python, not to the caller."""
    return type(value) is int and value >= 0


def _input_error(req):
    """What is wrong with the race's input, or None. Why up front (code review of PR 155): a bad index or cap used
    to fail deep inside a schedule (an IndexError out of run_race) or silently mean something else (None as a cap)."""
    requests = req.get("requests")
    if not isinstance(requests, list) or not requests:
        return "`requests` must be a non-empty list"
    if len(requests) > len(_LETTERS):
        return f"a race takes at most {len(_LETTERS)} requests (one label letter each); got {len(requests)}"
    for n, r in enumerate(requests):
        # Why checked up front (L6 part 2): a request is a module function or a main.py send, never neither
        if not isinstance(r, dict) or not (isinstance(r.get("send"), dict) or "module" in r):
            return f"request {n} must be {{module, function, ...}} or {{send: {{method, path, ...}}}}"
        if "send" in r and req.get("frontdoor") is None:
            return f"request {n} is a main.py send: give the race a `frontdoor` (endpoints and callers)"
    for name in ("max_single", "max_double"):
        if name in req and not _is_count(req[name]):
            return f"`{name}` must be a whole number, 0 or more; got {req[name]!r}"
    explicit = req.get("schedules")
    if explicit is None:
        return None
    if not isinstance(explicit, list):
        return "`schedules` must be a list of schedules"
    for n, steps in enumerate(explicit):
        if not isinstance(steps, list):
            return f"schedule {n} must be a list of [request index, live calls or null] steps"
        for step in steps:
            if not (isinstance(step, (list, tuple)) and (len(step) == 2 or (
                    len(step) == 3 and step[2] == "read" and step[1] is not None))):
                return f"schedule {n}: each step is [request index, live calls or null]; got {step!r}"
            index, target = step[0], step[1]
            if type(index) is not int or not 0 <= index < len(requests):
                return f"schedule {n}: request index {index!r} is out of range (0 to {len(requests) - 1})"
            if target is not None and not _is_count(target):
                return f"schedule {n}: live calls must be a whole number, 0 or more, or null; got {target!r}"
    return None


def run_race(req, after=None):
    """Every schedule of one race (see the module text); the JSON shape of entry.run_race.

    Why `after` (L8): a callable(world) -> dict run in each schedule's world after the racing requests (RaceSpec.after);
    its keys are added to that schedule's answer. Trusted code only (testrun.py), never the reader's.
    """
    error = _input_error(req)
    if error is not None:
        return _refused(error)
    spec = RaceSpec(req)
    spec.after = after
    world = spec.fresh_world()
    violations = world.part_errors + world.sandbox.check_all()
    if violations:
        world.close()
        return _refused(None, violations)
    count = len(spec.requests)
    explicit = req.get("schedules")
    if explicit is None and count != 2:
        return _refused("schedules are enumerated for two requests; pass explicit `schedules` for more")
    try:
        return _run_schedules(req, spec, world, count, explicit)
    except RaceMemoryError as err:
        # Why a refusal, not a crash: the reader's own __hash__/__eq__ failed while its memory was saved or put back.
        return _refused(str(err))
    finally:
        world.close()  # Why: no schedule may have used it (refused, or none listed)


def _run_schedules(req, spec, world, count, explicit):
    """The schedules of a checked race. Why apart from run_race: one place catches the memory errors of all of them."""
    # Why the one-at-a-time orders first: every interleaving is judged against them (for more than two requests the
    # caller lists the orders it wants among its schedules).
    serial_steps = {1: [[]], 2: [[], [(1, None)]]}.get(count, [])
    serials = [spec.run_schedule(steps, world if i == 0 else None) for i, steps in enumerate(serial_steps)]
    counts = {"serial": len(serials), "single": 0, "double": 0, "capped": False}
    if explicit is not None:
        others = [[tuple(step) for step in steps] for steps in explicit]
    else:
        calls_a, calls_b = serials[0]["calls"][0], serials[1]["calls"][1]
        singles, doubles, capped = two_request_schedules(
            calls_a, calls_b, spec.seed, req.get("max_single", MAX_SINGLE_SWITCHES),
            req.get("max_double", MAX_DOUBLE_SWITCHES))
        reading = read_first_schedules(serials[0]["reads"][0], serials[1]["reads"][1])
        reading, capped_r = _sample(reading, max(0, min(req.get("max_double", MAX_DOUBLE_SWITCHES),
                                                        MAX_DOUBLE_SWITCHES)),
                                    Rand(spec.seed).stream("race-reads"))  # its own stream: the others stay as before
        counts.update(single=len(singles), double=len(doubles), capped=capped or capped_r)
        if reading:
            counts["read"] = len(reading)
        others = singles + doubles + reading
    unused = world if not serials else None
    schedules = serials + [spec.run_schedule(steps, unused if i == 0 else None) for i, steps in enumerate(others)]
    for schedule in schedules:
        schedule["matches_serial"] = serial_match(schedule, serials) if serials else None
    return {"ok": True, "violations": [], "error": None, "counts": counts, "schedules": schedules}
