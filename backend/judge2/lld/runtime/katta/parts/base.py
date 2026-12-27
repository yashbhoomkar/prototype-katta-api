"""The Part contract (23-LLD-JUDGE-PLAN.md section 9) and the two optional abilities.

Why this shape: the request path (World.call_part) must never ask "is this a SQL part?", so every simulator answers
the same two calls, `handle(request, ctx)` and `stats()`. Abilities that only some real parts have are separate
mixins (interface segregation): a cache can be killed and flushed, a load balancer can be killed but holds no data.
"""

import collections
import contextlib


class PartConfigError(Exception):
    """A part's file (schema, YAML settings) broke a rule; the world reports it like a static-check violation."""

    # Why a rule on the class (L7): the judge's stages sort part errors by it; a broken setting is a build finding
    # (Compile Error), and only NotWiredError below is a wiring one.
    rule = "part"

    # Why a line number: the reader's file is shown with the error, so it says where to look.
    def __init__(self, message, line=1):
        super().__init__(message)
        self.message = message
        self.line = line


class NotWiredError(PartConfigError):
    """A part's file names a part the canvas does not connect it to (a routing rule, a DNS record, a firewall's one
    target). Why its own class (L7): 21 section 7.1 makes this stage 2, Wiring Error, not stage 1's Compile Error, and
    the part that finds it should not need to know about stages."""

    rule = "wiring"


def config_line(lines, *path):
    """The line of `path` in the reader's YAML file, or of its nearest parent that has one (1 when none is known).

    Why: the host parses the YAML (Python reads no files) and sends the data plus a map of dotted paths to lines
    (workspace.js); a part that refuses a setting must still say where it is, so the deepest known prefix is used.
    """
    lines = lines or {}
    keys = [str(p) for p in path]
    while keys:
        line = lines.get(".".join(keys))
        if line is not None:
            return line
        keys.pop()
    return 1


# Why (SQL transactions, 23 section 14): a part that keeps something per connection must know whose call this is. `key`
# is (request id, depth of reader code): one request's handler, and apart from it the server it calls, stay the same
# session in every replay of a race. `host` is the code running ("link_server:2"), so its death can end the session.
Session = collections.namedtuple("Session", "key host")


class Request:
    """One operation sent to a part: what the reader's client asked for, already checked on the client side."""

    # Why __slots__: a heavy request makes hundreds of these, and nothing may add attributes to them.
    __slots__ = ("op", "args", "kwargs")

    # Why op, args, kwargs (not a SQL or Redis shape): every kind of part receives the same request type.
    def __init__(self, op, args=(), kwargs=None):
        self.op = op
        self.args = args
        self.kwargs = kwargs or {}


# Why (L10a, the meter): a request's work may be done much later, by a queue or stream reader, a push or a delayed
# message. Work must be billed to the request that caused it, so what caused the work running now is held in one place
# that every part shares, and each stored message remembers it. (None,) is the clock: a timer, or nobody.
CLOCK = (None,)


class Cause:
    __slots__ = ("ids",)

    # Why the clock first: nothing that runs before a request was caused by one
    def __init__(self):
        self.ids = CLOCK

    @contextlib.contextmanager
    def of(self, ids):
        """Run a block as work caused by `ids` (request ids, one per message of a batch, so a batch is shared fairly).
        Why put back after: the next piece of work in the same step has its own cause."""
        saved, self.ids = self.ids, tuple(ids) if ids else CLOCK
        try:
            yield
        finally:
            self.ids = saved


class CallContext:
    """What the world gives a part for one call, and what the part reports back through it.

    Why a context object (not return values): a call can FAIL (an error is raised) and still cost simulated time
    and leave facts for the trace (the statement that violated a constraint, its plan). Fields set before the
    raise are kept by the world.
    """

    __slots__ = ("clock", "rand", "latency_us", "operation", "detail", "meter", "cache", "causes", "pin", "one_call",
                 "session", "units")

    # Why every field starts empty: a part sets only what it knows (latency, operation label, detail).
    def __init__(self, clock, rand):
        self.clock = clock          # read-only use: `ctx.clock.now_ms` is the time the call starts
        self.rand = rand            # the world's seeded streams; a part draws from its OWN named stream
        self.latency_us = 0         # simulated cost of the call in microseconds; the world advances the clock by it
        self.operation = None       # label for the trace hop ("SELECT", "SET"); None keeps the client's label
        self.detail = None          # JSON-able facts for the hop (SQL text, plan); None adds nothing
        # Why off by default: the extra facts are only for the meter (L10a), and a test's trace must stay as it was.
        self.meter = False
        self.cache = None           # under the meter, a caching part's facts: read, hit, fill, ttl_ms, sizes
        # Why: a receive or a delete belongs to the messages it moves, not to whatever is running; None keeps the current
        self.causes = None
        # Why: the race runner's copy pin, for a front part that picks among several servers (lb.py)
        self.pin = None
        # Why: a part killed for this one call (fail_next) can tell it from an outage: the call drops, the server stays
        self.one_call = False
        # Why: whose transaction a call belongs to (None: a part driven without a world)
        self.session = None
        # Why: a batch writes many rows in one call and must weigh that many on the pool (None: one)
        self.units = None


class PartEnv:
    """What the world gives a part at construction: the shared simulated facilities, never the world itself.

    Why not pass the World: a part that could reach the world could call other parts or change the clock behind the
    meter's back; this object holds only what a simulator legitimately needs (dependency inversion, plan section 10).
    """

    __slots__ = ("clock", "rand", "latency", "datetime_cls", "date_cls", "cause", "aws")

    # Why plain fields: the part reads them once at construction and never changes them.
    def __init__(self, clock, rand, latency, datetime_cls, date_cls, cause=None, aws=False):
        # Why: a part may allow a setting only when the design's code can use it (katta.aws)
        self.aws = aws
        self.clock = clock
        self.rand = rand
        self.latency = latency            # this kind's numbers from capacity.yaml, loaded by the host (ms)
        self.datetime_cls = datetime_cls  # the reader-visible datetime classes, so rows hold the reader's types
        self.date_cls = date_cls
        # Why a default: a part built alone (a part test) has no world whose work it could belong to
        self.cause = cause or Cause()


def approx_bytes(value):
    """The rough size of what a call carries, for the meter.

    Why rough: capacity numbers count in kilobytes (a read unit, a write unit, a node's bandwidth), so only the size of
    the data matters, not an encoding's exact overhead.
    """
    if value is None or isinstance(value, bool):
        return 1
    if isinstance(value, str):
        return len(value) if value.isascii() else len(value.encode("utf-8"))
    if isinstance(value, (bytes, bytearray)):
        return len(value)
    if isinstance(value, dict):
        return sum(approx_bytes(k) + approx_bytes(v) for k, v in value.items())
    if isinstance(value, (list, tuple, set, frozenset)):
        return sum(map(approx_bytes, value))
    # Why: a request or a response object weighs what its body weighs
    body = getattr(value, "body", None)
    if body is not None:
        return approx_bytes(body)
    # Why 8: a number, a date or an id is a fixed, small field
    return 8


def ms_to_us(ms, what):
    """Milliseconds from the latency table (may be fractional, e.g. 0.5) as whole microseconds."""
    if type(ms) not in (int, float) or ms < 0:
        raise ValueError(f"latency {what} must be a non-negative number of milliseconds, got {ms!r}")
    return round(ms * 1000)


class Part:
    """One simulated kind of part. Subclasses set `kind` (the capacity.yaml kind) and register themselves."""

    kind = None
    copy = 1  # Why 1: replicas are an engine concern (L10); one logical copy holds the state

    def handle(self, request, ctx):
        """Run one request and return its reply, or raise the error the real driver would raise."""
        raise NotImplementedError

    def stats(self):
        """Counters the meter reads (operations, hits, evictions); plain JSON-able numbers."""
        raise NotImplementedError

    def meter_bytes(self, request, reply):
        """The bytes one call carried, both ways. Why a method: a part whose request is mostly text of its own (SQL)
        counts only its data, and the world never asks which kind it is."""
        return approx_bytes(request.args) + approx_bytes(request.kwargs) + approx_bytes(reply)

    # Why on every part (World.close): a part that holds memory Python's collector does not count (SQLite's) frees it here
    def close(self):
        pass


class Failable:
    """A part that can be killed and restarted, or made slow (the `kill` and `slow` faults of plan section 9).

    Why the state lives here and the reaction in `handle`: a down part must raise ITS client's error
    (OperationalError for SQL, ConnectionError for a cache), which only the simulator knows.
    """

    down = False
    extra_latency_ms = 0
    failing = False

    # Why only a flag: the reaction (which error, how fast) belongs to the part's own handle().
    def kill(self):
        self.down = True

    # Why only a flag, read by World.live_call: one call is refused once, with the part's own "down" error
    # (the `fail_next` fault, L-G08); `on=False` disarms one that no call used. Why `skip`: a handler may swallow the
    # error of its second or third call only, so the test fails each call of a request in turn. Why `mode`: a client
    # raises a timeout apart from a refusal, and code that catches only one of them reports a lost write as done.
    def fail_next(self, on=True, skip=0, mode="down"):
        self.failing = bool(on)
        self.fail_skip = skip
        self.fail_mode = mode

    # Why apart from kill and restart: a dropped call (fail_next) refuses that one call and leaves the server, and every
    # other caller's connection, as it was; a part that keeps connections overrides these two.
    def drop_call(self):
        self.kill()

    def drop_done(self):
        self.restart()

    # Why data stays: a process restart is not a wipe; the `flush` action models an emptied part.
    def restart(self):
        self.down = False

    # Why integers: the clock counts whole milliseconds.
    def slow(self, extra_ms):
        # Why validated: a negative or fractional value would make the clock go backwards or drift.
        if type(extra_ms) is not int or extra_ms < 0:
            raise ValueError("slow: extra_ms must be a non-negative int number of milliseconds")
        self.extra_latency_ms = extra_ms


class Stateful:
    """A part that holds data: it can be emptied (the `flush` fault) and read back for assertions."""

    # Why abstract here: only parts that hold data implement it.
    def flush(self):
        raise NotImplementedError

    def snapshot(self):
        """The part's whole data as plain JSON-able values (for checks and the result screen)."""
        raise NotImplementedError

    def sizes(self):
        """{table or collection: how many records}. Why apart from snapshot: the meter asks which tables grow (L-G14)
        and must not copy every row to count them. Empty for a part whose reads never go through a whole table."""
        return {}


class Transactional:
    """A part whose callers can hold something open across calls (a database transaction), which must not outlive the
    reader code that opened it."""

    def leftover(self, key):
        """Whether session `key` ended with a transaction to roll back (the world then makes the "abandon" call)."""
        raise NotImplementedError

    def disconnect(self, name, copy=None):
        """The compute part `name`, or one `copy` of it, died with its connections."""
        raise NotImplementedError

    def begin_race(self, race):
        """Keep the sessions apart until `end_race` (23 section 14.2); `race` is what the parts and the runner share."""
        raise NotImplementedError

    def end_race(self):
        raise NotImplementedError

    def open_sessions(self, request_id):
        """The keys of the sessions of `request_id` that hold something open."""
        raise NotImplementedError

    def take_read(self, key, args):
        """Keep what session `key`'s next statement would read, without running it ("both read, then both write")."""
        raise NotImplementedError


class ClientFacing:
    """A part that the callers' apps stay connected to (a realtime gateway). Why a test's ability and not the reader's:
    only a client opens or closes its own connection and reads what reached it."""

    def connect(self, id, user=None):
        raise NotImplementedError

    def disconnect(self, id):
        raise NotImplementedError

    def received(self, id):
        """What reached connection `id` since the last read."""
        raise NotImplementedError


class Delivering:
    """A part that delivers messages to people outside the design (push, email, SMS)."""

    def delivered(self, to):
        """What reached the address `to` since the last read."""
        raise NotImplementedError

    def unreachable(self, to):
        """Make sends to `to` fail, as to an address that bounces."""
        raise NotImplementedError


class Purgeable:
    """A part with stored answers that can be dropped (an edge cache).

    Why not Stateful: what it holds is a copy of answers, not the system's data, so it is in no race's final state;
    the meter only needs to drop it to see what a miss costs (L10a).
    """

    def purge(self):
        raise NotImplementedError


class Linked:
    """A part whose file names other parts (a dead-letter queue, a subscription's target), resolved once the world
    has built every part.

    Why a second phase: a file may name a part declared later on the canvas, so names can only be checked after all
    parts exist; a bad name is a PartConfigError at its own line, reported like any other file mistake. Later phases
    also require an arrow on the canvas for each such name (the wiring check); this phase checks only that it exists.
    """

    def link(self, links):
        """Resolve the names in this part's file through `links` (a PartLinks); raise PartConfigError on a bad one."""
        raise NotImplementedError


class PartLinks:
    """What `Linked.link` may look up: the other parts by name or by kind, never the world itself.

    Why not the World: linking must not run requests, move the clock or reach the sandbox (the PartEnv rule).
    """

    __slots__ = ("_parts",)

    # Why a reference to the dict (not a copy): the world never changes its parts after building them.
    def __init__(self, parts):
        self._parts = parts

    # Why None for a missing name: the caller names the file and line of the bad reference in its own error.
    def part(self, name):
        return self._parts.get(name)

    # Why canvas order: resolution that walks several parts must give the same answer on every run.
    def parts_of_kind(self, kind):
        return [(name, part) for name, part in self._parts.items() if part.kind == kind]


class WorkSource:
    """A messaging part that holds work for consumers (a queue's messages, a stream's records, a topic's pushes).

    Why a world-facing listing: a test step "deliver queued messages" (21 section 7.3) and the consumer runtime of
    phase L4c part 2 must know what is deliverable now without calling the reader's client or recording a hop.
    """

    def deliverable_work(self):
        """Plain JSON-able rows describing what a consumer could receive now (and when the next item is due)."""
        raise NotImplementedError


class Duplicating:
    """A queue or stream that can deliver every message twice: the generic test L-G07 (23 section 7.1, "Duplicate message").

    Why a switch on the part (set by tests through `World.perform`, never by the reader): at-least-once delivery means
    a correct consumer must tolerate a second copy, and only a forced copy of EVERY message proves it does.
    """

    duplicate_delivery = False

    # Why a bool check: a typo such as on="yes" must not silently leave the switch off.
    def deliver_twice(self, on=True):
        if type(on) is not bool:
            raise ValueError("deliver_twice: on must be true or false")
        self.duplicate_delivery = on
        return on


class PushSource:
    """A part that pushes messages to compute parts (a pub/sub topic's function subscriptions).

    Why the world drains them (not the part calling the function): a part never runs reader code; the world's
    consumer runtime (L4c part 2) takes due deliveries and invokes the target, recording its own hops.
    """

    def pending_push_deliveries(self, target=None):
        """Every delivery not yet taken (due or not), oldest first, optionally only those for `target`."""
        raise NotImplementedError

    def take_push_deliveries(self, target=None):
        """Remove and return the deliveries due now, oldest first, optionally only those for `target`."""
        raise NotImplementedError

    # Why: the timeline jumps over a stretch in which nothing is due; without it a day's advance is 864,000 steps
    def next_push_ms(self):
        """When the next waiting delivery is due (sim ms), or infinity when none waits."""
        raise NotImplementedError
