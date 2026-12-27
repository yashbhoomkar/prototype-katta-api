"""One copy of a compiled program: start it, run a request in it, answer what it asks, stop it, put it back.

The program (cpp/harness.cpp) reaches the world only through foreign/host.js, which calls `_answer` here with a text and
gives the program the text that comes back; None means "stop now".

How a race pauses it: the race runner raises a RaceSignal inside `world.call_part`. The signal is kept here and the
program is stopped by a trap, which no catch and no destructor in it can notice; then the signal goes on to the race
runner as if the reader's own code had passed it up. The runner's memory snapshot (race_memory.py) saved the copy when
the request entered it, and puts it back.
"""

import json

import katta_host as _host
from pyodide.ffi import create_proxy

from .. import race_memory
from ..sandbox.errors import FunctionDeadline, RaceSignal, ReaderError, TimeLimitExceeded
from ..sandbox.limits import Limits
from .clients import CALLS, METHODS, call_method, error_kinds, plain

# Why so many: a branch is counted and not a line, and here the insides of std::set or a sort count too, which in Python
# are one line. Ten million branches take about 25 ms, so a loop that never ends is still stopped at once.
STEPS_PER_STATEMENT = 50
# Why: as large as the largest answer a request may give; a program that sends more is not asking a question
MAX_TEXT = 1024 * 1024
# Why these names of errors get today's records: verdict.js knows a limit by its kind
_LIMIT_KINDS = frozenset({"TimeLimitExceeded", "MemoryLimitExceeded", "RecursionLimitExceeded"})

# The runs in progress, innermost last. Why a stack: a server's call can reach another server, whose program then runs
# inside the first one's.
_RUNNING = []


class NotAvailable(Exception):
    """A call no client of ours makes: the program asked for a part it did not declare, or for an unknown operation."""


class _Run:
    """One entry into a program. Why `copy` is noted: a run is over once its copy was thrown away under it."""

    __slots__ = ("program", "copy", "stopped")

    def __init__(self, program):
        self.program, self.copy, self.stopped = program, program.copy, None


def _answer(text):
    """The program's question answered: a text, or None to stop it. Why nothing is ever raised from here: the caller is
    JavaScript, and an error in it would reach the program's own catch (...)."""
    run = _RUNNING[-1]
    if run.stopped is not None:
        return None
    try:
        if len(text) > MAX_TEXT:
            raise NotAvailable(f"a call may send at most {MAX_TEXT // 1024} KiB")
        out = json.dumps({"ok": run.program.asked(json.loads(text))}, default=plain, allow_nan=False)
    except Exception as err:  # noqa: BLE001 - every error of a part is the program's to catch
        out = json.dumps({"error": {"kind": type(err).__name__, "kinds": error_kinds(err), "message": str(err)}})
    except BaseException as err:  # noqa: BLE001 - a limit or a pause: it ends the run, and goes on from run()
        run.stopped = err
        return None
    if run.program.copy != run.copy:
        # Why: the server was asked again while it waited, and that request crashed the process this one runs in
        run.stopped = ReaderError({"kind": "ProgramCrash", "message": "the server's process crashed while this request waited", "file": None, "line": None})
        return None
    return out


def _print(text):
    """What the program printed, line by line into the request's log, as Python's print does."""
    if _RUNNING:
        for line in text.splitlines():
            _RUNNING[-1].program.world.log(line)


_host.connect(create_proxy(_answer), create_proxy(_print))


class ForeignProgram:
    """The program of one copy of a part. `copy` is the host's number for its instance, None while none is running."""

    def __init__(self, world, part, file, program):
        self.world, self.part, self.file = world, part, file
        self._program = program
        self.copy = None
        self.described = None
        self._clients = frozenset()
        self._closed = False
        self._starting = False
        self._save = None
        self._steps = world.limits.MAX_STATEMENTS_PER_REQUEST * STEPS_PER_STATEMENT

    def ready(self):
        """Start the process if it is not running (its first use, or after a crash)."""
        if self.copy is not None:
            return
        if self._closed:
            # Why loud: a program started anew in silence would have lost what its server kept in memory
            raise RuntimeError(f"{self.part}: the world of this program is over")
        copy = _host.open(self._program)
        if not copy:
            raise ReaderError({"kind": "MemoryLimitExceeded", "message": "the copies of your design hold too much memory together", "file": self.file, "line": None})
        self.copy = copy
        self._starting = True
        try:
            described = json.loads(self._enter(lambda: _host.start(copy, Limits.MAX_STATEMENTS_PER_LOAD)))
        finally:
            self._starting = False
        if described["error"] is not None:
            self._crash()
            raise ReaderError(self._record(described["error"]))
        self.described = described
        self._clients = frozenset((c["client"], c["part"]) for c in described["clients"])

    def run(self, message):
        """One request; the program's answer as a dict. An error nobody caught in it becomes a ReaderError."""
        text = json.dumps(message)
        out = json.loads(self._enter(lambda: _host.run(self.copy, text, self._steps)))
        if out.get("error") is not None:
            raise self._error(out["error"])
        return out

    def _enter(self, start):
        """Run `start()` with this program as the one that asks; its text, or the error that ended it."""
        run = _Run(self)
        _RUNNING.append(run)
        try:
            out = start()
        finally:
            _RUNNING.pop()
        if run.stopped is not None:
            # Why not for a switch: the race runner puts the saved memory back; anything else ended the process midway
            # Why a deadline too: Lambda kills the process, so its memory is gone
            if isinstance(run.stopped, FunctionDeadline) or not isinstance(run.stopped, RaceSignal) or not self._saved_now():
                self._crash()
            raise run.stopped
        if out[0] != "+":
            self._crash()
            raise self._error(json.loads(out[1:]))
        return out[1:]

    def _error(self, error):
        record = self._record(error)
        if record["kind"] == "TimeLimitExceeded":
            return TimeLimitExceeded(record["message"])
        return ReaderError(record)

    def _record(self, error):
        """An error as the trace writes it. Why the part's file when the program named none: the reader must at least know
        whose code it was. Why a missing file is not our own: a line inside katta.h tells the reader nothing."""
        file, line = error.get("file"), error.get("line")
        if not isinstance(file, str) or not self.world.is_foreign_file(file):
            file, line = self.file, None
        return {"kind": str(error.get("kind")), "message": str(error.get("message")), "file": file, "line": line}

    # ---- what it asks -----------------------------------------------------------------------------------------------
    def asked(self, question):
        """One question of the program, answered through the world."""
        client, op, args = question.get("client"), question.get("op"), question.get("args")
        if not isinstance(args, list):
            raise NotAvailable("a call needs a list of arguments")
        if client == "world":
            return self._asked_world(op, args)
        part = question.get("part")
        if self._starting:
            raise NotAvailable("a part can be called only while a request is handled, not while the program starts")
        if (client, part) not in self._clients:
            raise NotAvailable(f"{client} {part!r} was not declared at the top of the file")
        does = CALLS.get(client, {}).get(op)
        if does is None and op not in METHODS.get(client, ()):
            raise NotAvailable(f"{client} has no operation {op!r}")
        world = self.world
        file, line = question.get("file"), question.get("line")
        at = [file, line] if isinstance(file, str) and world.is_foreign_file(file) and type(line) is int and line > 0 else None
        # Why these lines: the page shows which lines a request ran, and the ones that call a part are the ones we know
        if at is not None and world.current_trace is not None:
            world.current_trace.record_line(file, line)
        previous, world.reader_at = world.reader_at, at
        try:
            if does is None:
                return plain(call_method(world, client, part, op, args))
            return plain(does(lambda name, values: world.call_part(part, name, values), args))
        finally:
            world.reader_at = previous

    def _asked_world(self, op, args):
        """Time and chance: the world's own, so two runs with one seed are the same and a replay sees what it saw."""
        world = self.world
        if op == "now":
            return world.clock.epoch_ms
        value = args[0] if len(args) == 1 else None
        if type(value) is not int or value < 0:
            raise NotAvailable(f"{op!r} needs a number")
        if op == "sleep":
            if value > Limits.MAX_SLEEP_MS:
                raise ValueError(f"sleep: at most {Limits.MAX_SLEEP_MS // 1000} seconds in the simulated world")
            world.sandbox.sleeper(value)
            return None
        if op == "random" and value <= 4096:
            return world.rand.stream("program").randbytes(value).hex()
        # Why Python's own stream: a description's example can hold an id made by secrets.token_urlsafe, and random_id must give the same one
        if op == "token" and value <= 4096:
            return world.rand.token_urlsafe(value)
        raise NotAvailable(f"the world has no operation {op!r}")

    # ---- its process ------------------------------------------------------------------------------------------------
    def _crash(self):
        """The process is gone, as after a real crash: the next request starts a new one. Why the host does not use this
        copy again: an outer request may still be running in it, and a race's save may still want it back."""
        if self.copy is not None:
            _host.drop(self.copy)
            self.copy = None

    def close(self):
        """Give the copy back. Why: only the world knows when nobody will ask this program again (loader.py)."""
        self._forget()
        self._closed = True
        if self.copy is not None:
            _host.close(self.copy)
            self.copy = None

    # Why one save at a time: the race runner's attempts never overlap, and each save holds megabytes
    def _forget(self):
        if self._save is not None:
            _host.forget(self._save[1])
            self._save = None

    def _saved_now(self):
        return self._save is not None and self._save[0] == self.copy

    def save(self):
        self._forget()
        if self.copy is not None:
            self._save = (self.copy, _host.save(self.copy))
        return self._save

    def restore(self, saved):
        if saved is None:
            # Why: the process did not run when the attempt entered it, so it was started by the attempt itself
            self._crash()
            return
        if self.copy is not None and self.copy != saved[0]:
            _host.drop(self.copy)
        self.copy = saved[0]
        _host.restore(saved[1])


# Why registered and not a case inside race_memory.py: the runner's memory walk then knows nothing of compiled programs,
# and a world of Python code never loads this file
race_memory.FOREIGN[ForeignProgram] = (ForeignProgram.save, ForeignProgram.restore)
