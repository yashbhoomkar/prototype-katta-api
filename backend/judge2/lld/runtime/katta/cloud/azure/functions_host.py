"""The Functions host: a function part whose file makes a `FunctionApp` is run through here.

What it does: checks every declared function when the world is built, works out which part each trigger and binding
speaks to (for the arrow check), and at run time hands each event to the one function it belongs to. The part's own
simulator (parts/function.py) still does the environments, cold starts, timeout, concurrency, errors and counters, so
an Azure function costs and fails as a Lambda-shaped one does.

Rules of the host (retries, poison queue, checkpoints, routes) are from learn.microsoft.com/azure/azure-functions,
read 2026-12-23. Choices made where the canvas has no host.json:
- HTTP: a route answers with and without the `/api` prefix, so the canvas's endpoint paths work as they are; keys of
  `auth_level` are not checked.
- Timer: the scheduler part on the canvas owns the time; a decorator that says another time is a build error.
"""

import base64
import binascii
import json
import re
from urllib.parse import unquote

from ...clients.stream import OffsetAndMetadata, make_stream_client
from ...clients.sql import make_sql_client
from ...parts.base import PartConfigError
from ...parts.http_types import BODYLESS, Response, error_response
from ...parts.function import THROTTLE_RETRY_AFTER_S
from ...parts.queue import next_message_ms
from ...parts.scheduler_cron import Cron, CronError
from ...sandbox.errors import ReaderError
from . import functions as api
from . import functions_types as t
from .functions_bindings import Bindings, Missing, Target, literal

# Why these numbers: the Queue Storage extension's maxDequeueCount (5), and the default batches of the Event Hubs
# (maxEventBatchSize 100) and Kafka (maxBatchSize 64) extensions; 10 is the queue part's largest receive
_POISON_AFTER = 5
_EVENT_HUB_BATCH, _KAFKA_BATCH, _QUEUE_BATCH = 100, 64, 10
# Why: the consumer's limit between polls is Kafka's rule; the host keeps its partitions however long a retry waits
_HOST_KEEPS_MS = 2 ** 31 - 1
_DEAD = "/$deadletterqueue"
# Why: the class each trigger hands over; the Python worker refuses a function annotated as anything else
_DELIVERED = {
    "http": (t.HttpRequest,), "queue": (t.QueueMessage,), "bus": (t.ServiceBusMessage,),
    "eventhub": (t.EventHubEvent,), "kafka": (t.KafkaEvent,), "eventgrid": (t.EventGridEvent, t.CloudEvent),
    "timer": (t.TimerRequest,),
}
# Why: the triggers whose source has no events in this judge, with what to use instead
_NO_EVENTS = {
    "blob": "object storage sends no events to a function here yet; put a queue message (or an Event Grid event) "
            "after the upload and trigger on that",
    "cosmos": "the document database has no change feed here yet; send a queue message after the write and trigger "
              "on that",
    "sql": "the SQL database has no change tracking here yet; send a queue message after the write and trigger on that",
}
# Why: the only triggers the host runs a retry policy for
_RETRIED = ("eventhub", "kafka", "timer")
_TIMESPAN = re.compile(r"^(\d\d):([0-5]\d):([0-5]\d)$")
# Why: the kinds of part whose arrow into a function means an HTTP request
_HTTP_SOURCES = frozenset({"server", "function", "worker", "load-balancer", "api-gateway", "cdn", "waf", "dns",
                           "external-service"})


# ---- routes ----------------------------------------------------------------------------------------------------------
# Why: the route constraints of ASP.NET Core that Azure Functions routes take
def _constraint(text, line):
    """A test of one constraint such as `int` or `length(3)`."""
    name, _, rest = text.partition("(")
    name, args = name.strip().lower(), rest[:-1] if rest else ""
    plain = {
        "int": lambda v: re.fullmatch(r"-?\d+", v) is not None and -2 ** 31 <= int(v) < 2 ** 31,
        "long": lambda v: re.fullmatch(r"-?\d+", v) is not None and -2 ** 63 <= int(v) < 2 ** 63,
        "bool": lambda v: v.lower() in ("true", "false"),
        "alpha": lambda v: re.fullmatch(r"[A-Za-z]*", v) is not None,
        "guid": lambda v: re.fullmatch(r"\{?[0-9a-fA-F]{8}-?(?:[0-9a-fA-F]{4}-?){3}[0-9a-fA-F]{12}\}?", v) is not None,
        "decimal": lambda v: re.fullmatch(r"-?\d+(\.\d+)?", v) is not None,
        "double": lambda v: re.fullmatch(r"-?\d+(\.\d+)?([eE][+-]?\d+)?", v) is not None,
        "datetime": lambda v: re.fullmatch(r"\d{4}-\d\d-\d\d([T ]\d\d:\d\d(:\d\d(\.\d+)?)?Z?)?", v) is not None,
        "required": lambda v: v != "",
    }
    plain["float"] = plain["double"]
    if name in plain and not args:
        return plain[name]
    if name == "regex" and args:
        try:
            pattern = re.compile(args, re.I)
        except re.error:
            raise PartConfigError(f"route: regex({args}) is not a valid pattern", line) from None
        return lambda v: pattern.search(v) is not None
    try:
        nums = [int(a) for a in args.split(",")]
    except ValueError:
        nums = []
    if name in ("minlength", "maxlength", "length") and nums:
        low = nums[0] if name != "maxlength" else 0
        high = nums[-1] if name != "minlength" else None
        return lambda v: len(v) >= low and (high is None or len(v) <= high)
    if name in ("min", "max", "range") and nums:
        low = nums[0] if name != "max" else None
        high = nums[-1] if name != "min" else None
        return lambda v: (re.fullmatch(r"-?\d+", v) is not None and (low is None or int(v) >= low)
                          and (high is None or int(v) <= high))
    raise PartConfigError(f"route: {text!r} is not a route constraint Azure Functions has", line)


def _split_segment(segment, line):
    """[literal or (content of a {...})] of one segment. Why by hand: a regex constraint holds braces, doubled."""
    out, i, literal_text = [], 0, ""
    while i < len(segment):
        pair = segment[i:i + 2]
        if pair in ("{{", "}}"):
            literal_text, i = literal_text + pair[0], i + 2
        elif segment[i] == "{":
            j, depth, content = i + 1, 0, ""
            while j < len(segment) and (depth or segment[j] != "}" or segment[j:j + 2] == "}}"):
                if segment[j:j + 2] in ("{{", "}}", "[[", "]]"):
                    content, j = content + segment[j], j + 2
                    continue
                depth += {"(": 1, ")": -1}.get(segment[j], 0)
                content, j = content + segment[j], j + 1
            if j >= len(segment):
                raise PartConfigError(f"route: a {{ has no }} in {segment!r}", line)
            if literal_text:
                out.append(literal_text)
            out.append((content,))
            literal_text, i = "", j + 1
        else:
            literal_text, i = literal_text + segment[i], i + 1
    if literal_text:
        out.append(literal_text)
    return out


class _Param:
    """One `{name:constraint?}` of a route."""

    __slots__ = ("name", "tests", "optional", "default", "catch_all")

    # Why parsed once at build: a request only runs the tests
    def __init__(self, content, line):
        self.catch_all = content.startswith("*")
        content = content.lstrip("*")
        self.optional = content.endswith("?")
        content = content[:-1] if self.optional else content
        head, depth, pieces = "", 0, []
        for ch in content:
            depth += {"(": 1, ")": -1}.get(ch, 0)
            if ch == ":" and not depth:
                pieces.append(head)
                head = ""
            else:
                head += ch
        pieces.append(head)
        self.default = None
        if "=" in pieces[-1] and not pieces[-1].rstrip().endswith(")"):
            pieces[-1], _, self.default = pieces[-1].partition("=")
        self.name = pieces[0].strip()
        if not self.name:
            raise PartConfigError("route: a parameter needs a name", line)
        self.tests = tuple(_constraint(p, line) for p in pieces[1:])

    # Why: every constraint of a parameter must hold
    def accepts(self, value):
        return all(test(value) for test in self.tests)


class Route:
    """One route template, compiled: match a path's segments, and say how specific it is."""

    __slots__ = ("segments", "rank", "shape", "text")

    # Why the rank: literal segments beat mixed ones, constrained parameters, parameters and catch-alls, as ASP.NET
    def __init__(self, template, line):
        self.text = template.strip("/")
        self.segments, rank, shape = [], [], []
        for segment in filter(None, self.text.split("/")):
            pieces = _split_segment(segment, line)
            params = [_Param(p[0], line) for p in pieces if isinstance(p, tuple)]
            if not params:
                self.segments.append(("literal", "".join(pieces).lower(), None))
                rank.append(0)
                shape.append("".join(pieces).lower())
            elif len(pieces) == 1:
                p = params[0]
                self.segments.append(("param", p, None))
                rank.append((4 if p.tests else 5) if p.catch_all else (2 if p.tests else 3))
                shape.append(f"{{{rank[-1]}}}")
            else:
                found = iter(params)
                pattern = "".join(f"(?P<p{i}>.+?)" if isinstance(p, tuple) else re.escape(p)
                                  for i, p in enumerate(pieces))
                named = [(f"p{i}", next(found)) for i, p in enumerate(pieces) if isinstance(p, tuple)]
                self.segments.append(("mixed", re.compile(pattern, re.I), named))
                rank.append(1)
                shape.append(pattern.lower())
        self.rank, self.shape = tuple(rank), tuple(shape)

    def match(self, path):
        """{name: value} when the path's segments fit, else None."""
        out = {}
        for i, (kind, what, named) in enumerate(self.segments):
            if kind == "param" and what.catch_all:
                value = "/".join(path[i:]) or what.default
                if value is not None:
                    if not what.accepts(value):
                        return None
                    out[what.name] = value
                return out
            if i >= len(path):
                if kind == "param" and (what.optional or what.default is not None):
                    if what.default is not None:
                        out[what.name] = what.default
                    continue
                return None
            if kind == "literal":
                if path[i].lower() != what:
                    return None
            elif kind == "param":
                if not what.accepts(path[i]):
                    return None
                out[what.name] = path[i]
            else:
                found = what.fullmatch(path[i])
                if found is None or not all(p.accepts(found[g]) for g, p in named):
                    return None
                out.update((p.name, found[g]) for g, p in named)
        return out if len(path) <= len(self.segments) else None


# ---- timer expressions -----------------------------------------------------------------------------------------------
# Why: `every:` of a scheduler and an NCRONTAB that says the same must be told apart from a different time
def _period(cron):
    """The fixed interval in ms a cron is, when it is one that starts on the hour or the day; else None."""
    if len(cron.doms) != 31 or len(cron.months) != 12 or len(cron.dows) != 7:
        return None
    minutes, hours = sorted(cron.minutes), sorted(cron.hours)
    if len(hours) == 24:
        step = minutes[1] - minutes[0] if len(minutes) > 1 else 60
        return step * 60_000 if 60 % step == 0 and minutes == list(range(0, 60, step)) else None
    if minutes != [0]:
        return None
    step = hours[1] - hours[0] if len(hours) > 1 else 24
    return step * 3_600_000 if 24 % step == 0 and hours == list(range(0, 24, step)) else None


def timer_time(text, line):
    """What a timer decorator says: ("cron", Cron), ("every", ms) or ("setting", None)."""
    if not isinstance(text, str) or not text.strip():
        raise PartConfigError("timer_trigger: schedule must be an NCRONTAB expression", line)
    text = text.strip()
    if len(text) > 2 and text[0] == "%" and text[-1] == "%":
        return "setting", None
    span = _TIMESPAN.match(text)
    if span:
        hours, minutes, seconds = map(int, span.groups())
        return "every", (hours * 3600 + minutes * 60 + seconds) * 1000
    fields = text.split()
    if len(fields) == 6:
        if fields[0] != "0":
            raise PartConfigError(f"timer_trigger: {text!r} runs more than once a minute or off the minute; the "
                                  "finest schedule here is one minute, so the seconds field must be 0", line)
        fields = fields[1:]
    if len(fields) != 5:
        raise PartConfigError(f"timer_trigger: {text!r} is not an NCRONTAB expression ({{second}} {{minute}} "
                              "{hour} {day} {month} {day-of-week})", line)
    try:
        return "cron", Cron(" ".join(fields))
    except CronError as err:
        raise PartConfigError(f"timer_trigger: {text!r}: {err}", line) from None


def _same_time(said, cron, every_ms):
    """Whether a decorator's time is the schedule's. Why NCRONTAB's day rule is checked: it wants both day fields to
    match, where the scheduler's cron takes either."""
    how, value = said
    if how == "setting":
        return True
    if cron is None:
        return (value if how == "every" else _period(value)) == every_ms
    if how == "every":
        return _period(cron) == value
    if not (value.dom_star or value.dow_star) or not (cron.dom_star or cron.dow_star):
        return False
    return all(getattr(value, a) == getattr(cron, a) for a in ("minutes", "hours", "doms", "months", "dows"))


class Function:
    """One checked function: its trigger, inputs and outputs, and where each speaks to."""

    __slots__ = ("name", "trigger", "inputs", "outputs", "params", "annotations", "retry", "target", "route",
                 "methods", "many", "group", "topic")

    # Why filled by the host's checks: everything a run needs, read once
    def __init__(self, name, trigger, inputs, outputs, params, annotations, retry):
        self.name, self.trigger, self.inputs, self.outputs = name, trigger, inputs, outputs
        self.params, self.annotations, self.retry = params, annotations, retry
        self.target = self.route = self.methods = self.group = self.topic = None
        self.many = False


class Host:
    """One world's Functions host: built with `katta.azure`, asked once for every function part."""

    # Why the clients are made here: bindings and triggers use the same ones the reader's code gets
    def __init__(self, world, names):
        self.world = world
        self.bindings = Bindings(world, {**names, "sql": make_sql_client(world), "stream": make_stream_client(world)})

    def attach(self, part, loader, instance):
        """Take over `part` when its file makes a FunctionApp; False leaves it to the `handler(event, context)` path."""
        apps = list({id(v): v for v in instance.module.__dict__.values() if isinstance(v, api.FunctionRegister)}
                    .values())
        if not apps:
            return False
        if len(apps) > 1:
            raise PartConfigError("this file has more than one FunctionApp; a function part runs one app")
        app = App(self, part, loader, apps[0])
        part.app = app
        part.set_handler(app.handler, loader.instance)
        return True


class _Call:
    """One event on its way to one function."""

    __slots__ = ("fn", "operation", "make", "retry")

    # Why `make`: the delivered objects are built inside the environment that takes them
    def __init__(self, fn, operation, make, retry=None):
        self.fn, self.operation, self.make, self.retry = fn, operation, make, retry


class App:
    """The functions of one part, and their way in."""

    # Why everything is checked here: a mistake in a decorator is a build finding with its line
    def __init__(self, host, part, loader, app):
        self.world, self.bindings = host.world, host.bindings
        self.part, self.loader = part, loader
        self.functions, self.routes = {}, []
        self.queues, self.streams, self.timers = [], [], {}
        self.grid = None
        self._timer_retries = []
        self._timeline = None
        for builder in app._function_builders:
            fn = self._prepare(builder, app)
            if fn.name in self.functions:
                raise self._error(fn.trigger, f"two functions are called {fn.name!r}; names must be unique")
            self.functions[fn.name] = fn
        self._place_triggers()

    # ---- build -------------------------------------------------------------------------------------------------
    # Why the file too: a blueprint's function lives in another file than the part's
    @staticmethod
    def _error(declared, message):
        err = PartConfigError(message, declared.line)
        err.file = declared.file
        return err

    def _prepare(self, builder, app):
        """One function's declarations, checked as the host's indexing checks them."""
        name, fn = builder.get_function_name(), builder.get_user_function()
        declared = list(builder._declared)
        code = getattr(fn, "__code__", None)
        if code is None:
            raise PartConfigError(f"{name}: decorate a function defined with def")
        for d in declared:
            if d.kind == "unsupported":
                raise self._error(d, f"{d.decorator}: {api.UNSUPPORTED[d.decorator]}")
        triggers = [d for d in declared if d.direction == "trigger"]
        if len(triggers) != 1:
            raise PartConfigError(f"Function {name} does not have a trigger. A valid function must have one and only "
                                  "one trigger registered.", code.co_firstlineno)
        trigger = triggers[0]
        if trigger.kind in _NO_EVENTS:
            raise self._error(trigger, f"{trigger.decorator}: {_NO_EVENTS[trigger.kind]}")
        if trigger.kind in ("table", "unknown", "http_out"):
            raise self._error(trigger, f"{trigger.decorator}: a trigger of this type is not available yet")
        params = code.co_varnames[:code.co_argcount + code.co_kwonlyargcount]
        annotations = self._annotations(fn)
        bound = [d for d in declared if d.arg != "$return"]
        args = [d.arg for d in bound]
        if len(set(args)) != len(args) or len([d for d in declared if d.arg == "$return"]) > 1:
            raise self._error(trigger, f"Function {name}: two bindings have the same name")
        for d in bound:
            if d.arg not in params:
                raise self._error(d, f"Function {name}: {d.decorator} declares {d.arg!r}, but the function has no "
                                     "parameter of that name")
            hint = annotations.get(d.arg)
            is_out = isinstance(hint, t._OutOf) or hint is t.Out or (isinstance(hint, str) and "Out[" in hint)
            if hint is not None and is_out != (d.direction == "out"):
                raise self._error(d, f"Function {name}: the parameter {d.arg!r} of an output binding is annotated "
                                     "func.Out[...], and no other parameter is")
        for p in params:
            if p not in args and p != "context":
                raise self._error(trigger, f"Function {name}: the parameter {p!r} has no binding; declare it with a "
                                           "decorator, or remove it")
        hint = annotations.get(trigger.arg)
        if isinstance(hint, type) and hint not in _DELIVERED[trigger.kind]:
            raise self._error(trigger, f"Function {name}: {trigger.decorator} gives {trigger.arg!r} a "
                                       f"func.{_DELIVERED[trigger.kind][0].__name__}, not {hint.__name__}")
        retry = self._retry(builder, trigger)
        outputs = [(d, self.bindings.resolve(d) if d.kind != "http_out" else None)
                   for d in declared if d.direction == "out"]
        inputs = [(d, self.bindings.resolve(d)) for d in declared if d.direction == "in"]
        if trigger.kind != "http" and any(d.kind == "http_out" for d, _ in outputs):
            raise self._error(trigger, f"Function {name}: only an HTTP function has an HTTP response")
        out = Function(name, trigger, inputs, outputs, params, annotations, retry)
        if trigger.kind == "http":
            route = trigger.params.get("route")
            out.route = Route(name if route is None else str(route), trigger.line)
            methods = trigger.params.get("methods")
            out.methods = None if methods is None else frozenset(str(getattr(m, "value", m)).upper() for m in methods)
        return out

    # Why guarded: an annotation is the reader's expression and runs when it is first read
    def _annotations(self, fn):
        try:
            return dict(self.world.sandbox.run_guarded(lambda: fn.__annotations__))
        except Exception:  # noqa: BLE001  (an annotation that cannot be read is no annotation)
            return {}

    def _retry(self, builder, trigger):
        """(max retries or None for ever, delay(n) in ms) of `@app.retry`."""
        d = builder._retry
        if d is None:
            return None
        if trigger.kind not in _RETRIED:
            raise self._error(d, "retry: a retry policy is run only for Timer, Event Hubs, Kafka and Cosmos DB "
                                 "triggers; Queue Storage and Service Bus redeliver by themselves, and an HTTP "
                                 "caller retries")
        p = d.params
        strategy = str(getattr(p["strategy"], "value", p["strategy"])).lower()
        try:
            most = int(p["max_retry_count"])
            times = {}
            for key in ("delay_interval", "minimum_interval", "maximum_interval"):
                if p[key] is not None:
                    hours, minutes, seconds = map(int, str(p[key]).split(":"))
                    times[key] = (hours * 3600 + minutes * 60 + seconds) * 1000
            if strategy == "fixed_delay":
                delay = times["delay_interval"]
                wait = lambda n: delay  # noqa: E731
            elif strategy == "exponential_backoff":
                low, high = times["minimum_interval"], times["maximum_interval"]
                wait = lambda n: min(high, low * 2 ** min(n - 1, 32))  # noqa: E731
            else:
                raise ValueError(strategy)
        except (ValueError, KeyError, TypeError):
            raise self._error(d, "retry: give strategy \"fixed_delay\" with delay_interval, or "
                                 "\"exponential_backoff\" with minimum_interval and maximum_interval (\"00:00:10\"), "
                                 "and a whole max_retry_count") from None
        return (None if most < 0 else most), wait

    def _place_triggers(self):
        """Work out what calls each function, and refuse two functions for one thing."""
        taken = {}

        # Why one check for every trigger: an event must have one function to go to
        def claim(key, fn, what):
            if key in taken:
                raise self._error(fn.trigger, f"two functions, {taken[key]!r} and {fn.name!r}, are triggered by "
                                              f"{what}; one of them would never run")
            taken[key] = fn.name

        timers = []
        for fn in self.functions.values():
            kind = fn.trigger.kind
            if kind == "http":
                for other in self.routes:
                    both = fn.methods is None or other.methods is None or fn.methods & other.methods
                    if other.route.shape == fn.route.shape and both:
                        raise self._error(fn.trigger, f"two functions, {other.name!r} and {fn.name!r}, answer the "
                                                      f"route {fn.route.text!r}")
                self.routes.append(fn)
            elif kind in ("queue", "bus"):
                self._place_queue(fn, claim)
            elif kind in ("eventhub", "kafka"):
                self._place_stream(fn, claim)
            elif kind == "eventgrid":
                if self.grid is not None:
                    raise self._error(fn.trigger, f"two functions, {self.grid.name!r} and {fn.name!r}, have an Event "
                                                  "Grid trigger; a subscription names the function app only, so put "
                                                  "the second in a function part of its own")
                self.grid = fn
            else:
                if fn.trigger.params.get("run_on_startup"):
                    raise self._error(fn.trigger, f"{fn.trigger.decorator}: run_on_startup is not available; the "
                                                  "scheduler part decides when it runs")
                timers.append(fn)
        # Why literal routes first: the most specific route wins, as ASP.NET orders them
        self.routes.sort(key=lambda f: f.route.rank)
        self._place_timers(timers)

    # Why: a queue or subscription is found, checked against its service, and given one function
    def _place_queue(self, fn, claim):
        d, kind = fn.trigger, fn.trigger.kind
        service = "azure.queue-storage" if kind == "queue" else "azure.service-bus"
        bindings, p = self.bindings, d.params
        if p.get("topic_name") is not None:
            topic, sub = literal(d, "topic_name"), literal(d, "subscription_name")
            sub, dead, _ = sub.partition(_DEAD)
            name = f"{topic}/{sub}"
            target = bindings.pick(d, f"subscription {name!r}",
                                   [(n, name) for n, q in self.world.parts_of_kind("queue")
                                    if "/" in name and name in q.queues], "topic")
            name += dead
        else:
            name = literal(d, "queue_name")
            # Why Service Bus only: Queue Storage has no such sub-queue, so there the name is looked up as written
            dead = _DEAD if kind == "bus" and name.endswith(_DEAD) else ""
            target = bindings.queue(d, name[:len(name) - len(dead)], service)
        if isinstance(target, Target):
            part = self.world.part(target.part)
            native = part.native()
            if kind == "bus":
                sessions = part.queues[target.name].s.sessions
                if bool(p.get("is_sessions_enabled")) != bool(sessions) and not dead:
                    raise self._error(d, f"{d.decorator}: the queue or subscription {name!r} "
                                         + ("has sessions; set is_sessions_enabled=True" if sessions else
                                            "has no sessions; remove is_sessions_enabled"))
                # Why: every Service Bus queue moves a message aside after its tenth delivery
                native.service_bus(part.queues[target.name])
                if dead:
                    holder, state = part.queues[target.name].dlq
                    target = Target(holder.name, state.s.name)
            fn.many = str(getattr(p.get("cardinality"), "value", p.get("cardinality"))).upper() == "MANY"
            claim(("queue", target.part, target.name), fn, f"the queue {target.name!r}")
            self.queues.append(fn)
        fn.target = target

    # Why: a hub or topic is read by one function per consumer group
    def _place_stream(self, fn, claim):
        d, p = fn.trigger, fn.trigger.params
        if d.kind == "eventhub":
            target = self.bindings.holder(d, "event-stream", "topics", "event hub", literal(d, "event_hub_name"),
                                          "stream")
        else:
            if p.get("avro_schema"):
                raise self._error(d, "kafka_trigger: Avro schemas are not available yet")
            target = self.bindings.kafka(d, literal(d, "topic"))
        fn.group = p.get("consumer_group") or "$Default"
        if not isinstance(fn.group, str) or "%" in fn.group:
            raise self._error(d, f"{d.decorator}: consumer_group must be a name written out")
        fn.many = str(getattr(p.get("cardinality"), "value", p.get("cardinality"))).upper() == "MANY"
        fn.target = target
        if isinstance(target, Target):
            claim(("stream", target.part, target.name, fn.group), fn,
                  f"{target.name!r} in consumer group {fn.group!r}")
            self.streams.append(_Stream(fn))

    def _place_timers(self, timers):
        """Give every schedule that fires this part its function, and hold each decorator to the schedule's time."""
        said = {fn.name: timer_time(fn.trigger.params.get("schedule"), fn.trigger.line) for fn in timers}
        for fn in timers:
            fn.target = []
        if not timers:
            return
        for scheduler, part in self.world.parts_of_kind("scheduler"):
            for schedule, cron, every_ms, written in part.schedules_for(self.part.name):
                fits = [fn for fn in timers if _same_time(said[fn.name], cron, every_ms)]
                named = [fn for fn in timers if fn.name == schedule]
                fn = (named or ([timers[0]] if len(timers) == 1 else fits) or [timers[0]])[0]
                if fn not in fits:
                    raise self._error(fn.trigger, f"the scheduler part owns the time: schedule {schedule!r} of "
                                      f"{scheduler} says {written!r}, but {fn.trigger.decorator} says "
                                      f"{fn.trigger.params.get('schedule')!r}; make them agree (NCRONTAB has a "
                                      "seconds field first: \"0 */5 * * * *\" is every 5 minutes)")
                self.timers[schedule] = fn
                fn.target.append(scheduler)

    # ---- wiring (stage 2) --------------------------------------------------------------------------------------
    def wiring(self, found):
        """Every trigger and binding follows an arrow, and every arrow into the part has a trigger for it."""
        me = self.part.name
        sources = set()
        for fn in self.functions.values():
            d = fn.trigger
            if isinstance(fn.target, Missing):
                found.add(d.file, d.line, f"{d.decorator} of {fn.name}: {fn.target.reason}")
            elif isinstance(fn.target, Target):
                found.need(fn.target.part, me, d.file, d.line, f"{d.decorator} of {fn.name}")
                sources.add(fn.target.part)
            if d.kind == "timer":
                for scheduler in fn.target:
                    found.need(scheduler, me, d.file, d.line, f"{d.decorator} of {fn.name}")
                if not fn.target:
                    found.add(d.file, d.line, f"{d.decorator} of {fn.name}: no schedule fires {me}; draw a scheduler "
                                              f"with an arrow to {me} and add a schedule with `target: {me}`")
            if d.kind == "eventgrid":
                subscribed = [n for n, p in self.world.parts_of_kind("pubsub")
                              if any(s.push_target == me for topic in p.topics.values() for s in topic.subs)]
                for source in subscribed:
                    found.need(source, me, d.file, d.line, f"{d.decorator} of {fn.name}")
                if not subscribed:
                    found.add(d.file, d.line, f"{d.decorator} of {fn.name}: no topic sends to {me}; add `- to: {me}` "
                                              "to a topic's subscriptions")
            for decl, target in (*fn.inputs, *fn.outputs):
                if isinstance(target, Missing):
                    found.add(decl.file, decl.line, f"{decl.decorator} of {fn.name}: {target.reason}")
                elif isinstance(target, Target):
                    found.need(me, target.part, decl.file, decl.line, f"{decl.decorator} of {fn.name}")
        # Why the first trigger's place: a missing trigger has no line of its own
        first = next((fn.trigger for fn in self.functions.values()), None)
        for source, to in sorted(found.arrows):
            if to == me:
                why = self._untriggered(source, sources)
                if why:
                    found.add(first.file if first else self.loader.file, first.line if first else 1,
                              f"the arrow from {source} to {me}: {why}")

    def _untriggered(self, source, sources):
        """Why nothing in this app is started by `source`, or None when something is."""
        part = self.world.part(source)
        # Why no part means a caller: clients are drawn but are not parts, and they speak HTTP
        kind = "load-balancer" if part is None else part.kind
        if kind in _HTTP_SOURCES:
            return None if self.routes else "it sends HTTP requests, and no function here has an HTTP trigger (route)"
        if kind == "scheduler":
            return None if self.timers else "a schedule needs a timer_trigger"
        if kind == "pubsub":
            return None if self.grid is not None else "its events need an event_grid_trigger"
        if source in sources:
            return None
        if kind == "queue":
            return "no queue_trigger or service_bus trigger here reads a queue or subscription of it"
        if kind == "event-stream":
            return "no event_hub_message_trigger or kafka_trigger here reads it"
        return f"a {kind} does not start a function here; call it from the function, with the arrow the other way"

    # ---- the timeline ------------------------------------------------------------------------------------------
    def connect(self, timeline):
        self._timeline = timeline

    # Why: the clock may only jump far when nothing listens
    def polls(self):
        return bool(self.queues or self.streams)

    def step(self, timeline):
        """One step of the host's listeners: retries that are due, queue triggers, then event stream triggers."""
        now = self.world.clock.now_ms
        due = [r for r in self._timer_retries if r[0] <= now]
        if due:
            self._timer_retries = [r for r in self._timer_retries if r[0] > now]
            for _, attempt, fn, error in due:
                with timeline.delivery() as trace:
                    res = self.world.live_call(self.part.name, "APP", (self._timer_call(fn, None, attempt, error),), {})
                    trace.response = {"outcome": res["outcome"], "attempt": attempt, "error": res.get("error")}
                    self._retry_timer(fn, res, attempt)
        for fn in self.queues:
            self._poll_queue(fn, timeline)
        for stream in self.streams:
            self._poll_stream(stream, timeline)

    def next_work_ms(self, now):
        """The earliest time a step can do anything, or infinity (so the clock can jump over quiet stretches)."""
        wake = min((max(now, r[0]) for r in self._timer_retries), default=float("inf"))
        for fn in self.queues:
            wake = min(wake, next_message_ms(self.world.part(fn.target.part), fn.target.name, now))
        for stream in self.streams:
            wake = min(wake, self._stream_next(stream, now))
        return wake

    # Why: queued work of an app must be done before a run is metered
    def pending(self):
        return self.next_work_ms(self.world.clock.now_ms) != float("inf")

    def _poll_queue(self, fn, timeline):
        """The queue trigger's listener: receive, run the function for each message (or the batch), settle each."""
        world, me = self.world, self.part
        source, name = world.part(fn.target.part), fn.target.name
        client = timeline.queue_client(name)
        for _ in range(timeline.pollers):
            if not me.can_run() or not any(r["queue"] == name and r["visible"] for r in source.deliverable_work()):
                return
            with timeline.delivery() as trace:
                try:
                    got = client.receive_message(MaxNumberOfMessages=_QUEUE_BATCH, WaitTimeSeconds=0,
                                                 AttributeNames=["ApproximateReceiveCount"]).get("Messages", [])
                except Exception:  # noqa: BLE001  (queue down or slow: the listener tries again next step)
                    return
                if not got:
                    return
                timeline.count_batch()
                first_error, outcome = None, "ok"
                for group in [got] if fn.many else [[m] for m in got]:
                    res = self._run_messages(fn, source, client, group)
                    if res["outcome"] != "ok":
                        outcome, first_error = res["outcome"], first_error or res.get("error")
                        if outcome in ("throttled", "unavailable"):
                            break
                trace.response = {"outcome": outcome, "messages": len(got), "error": first_error}

    def _run_messages(self, fn, source, client, group):
        """One run for one message (or one batch), and what the host then does with the messages."""
        world = self.world
        native = source.native()
        records = [native.held_record(fn.target.name, m["ReceiptHandle"]) for m in group]
        records = [r for r in records if r is not None]
        if not records:
            return {"outcome": "ok"}
        with world.cause.of([c for m in group for c in source.cause_of(m["MessageId"])]):
            raw = None
            if fn.trigger.kind == "queue":
                try:
                    raw = base64.b64decode(records[0]["body"].encode("ascii"), validate=True)
                except (binascii.Error, ValueError):
                    error = {"errorType": "MessageDecodingFailed", "errorMessage":
                             f"the message on {fn.target.name!r} is not base64, which a queue trigger expects; send "
                             "it with message_encode_policy=BinaryBase64EncodePolicy() or TextBase64EncodePolicy()"}
                    self._poison(client, source, fn.target.name, records[0])
                    return {"outcome": "error", "error": error}
            call = _Call(fn, f"{fn.trigger.decorator} {fn.target.name}",
                         lambda: self._queue_event(fn, records, raw))
            res = world.live_call(self.part.name, "APP", (call,), {})
            if res["outcome"] == "ok":
                for r in records:
                    self._quietly(client.delete_message, ReceiptHandle=r["handle"])
            elif res["outcome"] in ("error", "timeout"):
                for r in records:
                    if fn.trigger.kind == "queue" and r["count"] >= _POISON_AFTER:
                        self._poison(client, source, fn.target.name, r)
                    else:
                        # Why at once: the host releases a failed message (abandon; visibilityTimeout 0 by default)
                        self._quietly(client.change_message_visibility, ReceiptHandle=r["handle"], VisibilityTimeout=0)
        return res

    # Why swallowed: a late or refused settlement only means the message comes back, as at work
    @staticmethod
    def _quietly(call, **kwargs):
        try:
            call(**kwargs)
        except Exception:  # noqa: BLE001
            pass

    def _poison(self, client, source, name, record):
        """Move a message to `<queue>-poison`. Why only when declared: the host makes that queue itself at work, but
        nothing here can see a queue no file declares."""
        poison = f"{name}-poison"
        if poison in source.queues:
            self._quietly(self._timeline.queue_client(poison).send_message, MessageBody=record["body"])
        self._quietly(client.delete_message, ReceiptHandle=record["handle"])

    def _queue_event(self, fn, records, raw):
        """(the trigger's argument, what its binding expressions can name) for queue messages."""
        when = self.bindings.when
        if fn.trigger.kind == "queue":
            r = records[0]
            message = t.QueueMessage(id=r["id"], body=raw, pop_receipt=r["handle"])
            message._dequeue_count = r["count"]
            message._insertion_time, message._expiration_time = when(r["sent"]), when(r["expires"])
            message._time_next_visible = when(r["until"])
            text = raw.decode("utf-8", errors="replace")
            return message, {**_properties(text), "queuetrigger": text, "id": r["id"], "dequeuecount": r["count"],
                             "insertiontime": message.insertion_time, "expirationtime": message.expiration_time,
                             "popreceipt": r["handle"]}
        messages = [self._bus_message(r) for r in records]
        if fn.many:
            return messages, {}
        m = messages[0]
        return m, {**_properties(m.get_body().decode("utf-8", errors="replace")), "messageid": m.message_id,
                   "deliverycount": m.delivery_count, "sequencenumber": m.sequence_number,
                   "correlationid": m.correlation_id, "sessionid": m.session_id}

    # Why: the trigger hands over the binding class, filled from what the queue stored
    def _bus_message(self, r):
        when, props, dead = self.bindings.when, r["props"], r["dead"]
        body = base64.b64decode(r["body"]) if props.get("binary") else r["body"].encode("utf-8")
        ttl = None if r["expires"] is None else when(r["expires"]) - when(r["sent"])
        return t.ServiceBusMessage(
            body=body, content_type=props.get("content_type"), correlation_id=props.get("correlation_id"),
            message_id=props.get("message_id") or r["id"], session_id=r["session"], subject=props.get("subject"),
            label=props.get("subject"), to=props.get("to"), reply_to=props.get("reply_to"),
            reply_to_session_id=props.get("reply_to_session_id"), partition_key=props.get("partition_key"),
            application_properties=dict(props.get("application_properties") or {}), delivery_count=r["count"],
            sequence_number=r["seq"], enqueued_sequence_number=props.get("origin", r["seq"]),
            enqueued_time_utc=when(r["sent"]), expires_at_utc=when(r["expires"]), expiration_time=when(r["expires"]),
            locked_until=when(r["until"]), lock_token=r["handle"], time_to_live=ttl, state=r["state"],
            dead_letter_reason=dead and dead[0], dead_letter_error_description=dead and dead[1],
            dead_letter_source=dead and dead[2], metadata={})

    # ---- event streams -----------------------------------------------------------------------------------------
    def _stream_next(self, s, now):
        if s.backlog:
            return max(now, s.due)
        source, group = self.world.part(s.fn.target.part), s.fn.group
        rows = [r for r in source.deliverable_work() if r["topic"] == s.fn.target.name]
        found = next((r for r in rows if r.get("group") == group), None)
        unread = any(found["lag"]) if found else any(any(r["end_offsets"]) for r in rows if "group" not in r)
        return now if unread else float("inf")

    def _poll_stream(self, s, timeline):
        """The event hub or Kafka trigger's listener. Why a failed batch is checkpointed too: the host moves on unless a
        retry policy says to run it again first."""
        fn, world, me = s.fn, self.world, self.part
        now = world.clock.now_ms
        if not me.can_run() or self._stream_next(s, now) > now:
            return
        with timeline.delivery() as trace:
            if not s.backlog:
                if s.consumer is None:
                    s.consumer = timeline.stream_client(fn.target.name).consumer(
                        group_id=fn.group, auto_offset_reset="earliest", enable_auto_commit=False,
                        max_poll_interval_ms=_HOST_KEEPS_MS)
                batch = _EVENT_HUB_BATCH if fn.trigger.kind == "eventhub" else _KAFKA_BATCH
                got = s.consumer.poll(max_records=batch)
                for tp in sorted(got):
                    records = got[tp]
                    s.backlog.extend([(tp.partition, records)] if fn.many else [(tp.partition, [r]) for r in records])
                if not s.backlog:
                    return
                timeline.count_batch()
            outcome, first_error, events = "ok", None, 0
            while s.backlog:
                partition, records = s.backlog[0]
                res = self._run_events(s, partition, records)
                if res["outcome"] in ("throttled", "unavailable"):
                    outcome = res["outcome"]
                    break
                events += len(records)
                if res["outcome"] != "ok":
                    outcome, first_error = res["outcome"], first_error or res.get("error")
                    if fn.retry and (fn.retry[0] is None or s.attempt < fn.retry[0]):
                        s.attempt += 1
                        s.error = res.get("error")
                        s.due = world.clock.now_ms + fn.retry[1](s.attempt)
                        break
                s.backlog.pop(0)
                s.attempt, s.error = 0, None
            if not s.backlog:
                self._quietly(s.consumer.commit)
            trace.response = {"outcome": outcome, "events": events, "error": first_error}

    # Why: one run for one event or one batch of a partition, billed to whoever sent them
    def _run_events(self, s, partition, records):
        fn, world = s.fn, self.world
        source, topic = world.part(fn.target.part), fn.target.name
        causes = [c for r in records for c in source.cause_of(topic, partition, r.offset)]
        retry = None if not fn.retry else t.RetryContext(s.attempt, -1 if fn.retry[0] is None else fn.retry[0],
                                                         s.error)
        native = source.native()
        stored = [native.held_record(topic, partition, r.offset) for r in records]
        with world.cause.of(causes):
            call = _Call(fn, f"{fn.trigger.decorator} {topic}",
                         lambda: self._stream_event(fn, partition, [x for x in stored if x is not None]), retry)
            return world.live_call(self.part.name, "APP", (call,), {})

    # Why: Event Hubs and Kafka give different classes for the same stored record
    def _stream_event(self, fn, partition, records):
        when, topic = self.bindings.when, fn.target.name
        events = []
        for r in records:
            key = None if r["key"] is None else r["key"].decode("utf-8", errors="replace")
            body = r["value"] or b""
            if fn.trigger.kind == "kafka":
                events.append(t.KafkaEvent(
                    body=body, key=key, offset=r["offset"], partition=partition, topic=topic,
                    timestamp=when(r["time"]).isoformat(), trigger_metadata={},
                    headers=[{"Key": k, "Value": v} for k, v in r["headers"]]))
            else:
                events.append(t.EventHubEvent(
                    body=body, partition_key=key, sequence_number=r["offset"], offset=str(r["offset"]),
                    enqueued_time=when(r["time"]), iothub_metadata={}, trigger_metadata={"PartitionContext": {
                        "PartitionId": str(partition), "EventHubName": topic, "ConsumerGroup": fn.group}}))
        if fn.many:
            return events, {}
        first = events[0]
        data = _properties(first.get_body().decode("utf-8", errors="replace"))
        return first, {**data, "partitionkey": key, "partition": partition, "offset": first.offset}

    # ---- the part's entry points -------------------------------------------------------------------------------
    def serve(self, part, req, ctx):
        """One HTTP request: the route and method choose the function, else 404 as the host answers."""
        found = self._route(req.method, req.path)
        if found is None:
            ctx.latency_us = part._invoke_us
            ctx.detail = {"no_route": True}
            return Response(None, 404)
        fn, params = found
        call = _Call(fn, None, lambda: self._http_event(req, params))
        run = part._invoke(lambda rid: (call, rid), ctx)
        if run.kind == "throttled":
            return error_response(429, "too_many_requests", {"Retry-After": str(THROTTLE_RETRY_AFTER_S)})
        if run.kind == "timeout":
            ctx.detail["error"] = {"kind": "Timeout",
                                   "message": f"the function ran past its {part.timeout_seconds} second timeout"}
            return error_response(504, "gateway_timeout")
        if run.kind == "error":
            ctx.detail["error"] = getattr(run.error, "record", None) or {"kind": type(run.error).__name__,
                                                                         "message": str(run.error)}
            return Response(None, 500)
        return run.value

    def _route(self, method, path):
        """(function, route parameters) for a request. Why the two tries: `/api/...` is the host's prefix, and a path
        without it is the canvas's own."""
        segments = [unquote(s) for s in path.strip("/").split("/")] if path.strip("/") else []
        tries = [segments[1:], segments] if segments[:1] and segments[0].lower() == "api" else [segments]
        for candidate in tries:
            for fn in self.routes:
                if fn.methods is None or method in fn.methods:
                    params = fn.route.match(candidate)
                    if params is not None:
                        return fn, params
        return None

    # Why: the request as the SDK shows it, and what `{...}` in a binding may name
    def _http_event(self, req, params):
        headers = req.headers.to_dict()
        query = dict(req.query_params)
        host = headers.get("host") or f"{self.part.name}.azurewebsites.net"
        url = f"https://{host}{req.url}"
        request = t.HttpRequest(req.method, url, headers=headers, params=query, route_params=params, body=req.body)
        return request, {**_properties(req.body.decode("utf-8", errors="replace")), **params, "query": query,
                         "headers": headers}

    # Why: an APP call is one run for work the host took from a queue, a stream or its own retry list
    def invoke(self, part, call, ctx):
        ctx.operation = call.operation
        return part._batch_result(part._run_event(lambda rid: (call, rid), ctx), [])

    def push(self, part, delivery, ctx):
        """One Event Grid delivery (the pub/sub part's push; its retries and dead letter are the timeline's)."""
        ctx.operation = f"event_grid_trigger {delivery['topic']}"
        if self.grid is None:
            return self._no_function(f"no function of {part.name} has an event_grid_trigger")
        call = _Call(self.grid, ctx.operation, lambda: self._grid_event(delivery))
        return part._batch_result(part._run_event(lambda rid: (call, rid), ctx), [])

    def schedule(self, part, fire, ctx):
        """One fire of the scheduler part."""
        ctx.operation = f"timer_trigger {fire['schedule']}"
        fn = self.timers.get(fire["schedule"])
        if fn is None:
            return self._no_function(f"no function of {part.name} has a timer_trigger")
        call = self._timer_call(fn, fire)
        result = part._batch_result(part._run_event(lambda rid: (call, rid), ctx), [])
        self._retry_timer(fn, result, 0)
        return result

    # Why the same shape as a run's result: the timeline reads one
    @staticmethod
    def _no_function(message):
        return {"outcome": "error", "delete": [], "request_id": None,
                "error": {"errorType": "NoFunction", "errorMessage": message}}

    # Why: a fire and its retries hand over the same kind of request
    def _timer_call(self, fn, fire, attempt=0, error=None):
        retry = None if not fn.retry else t.RetryContext(attempt, -1 if fn.retry[0] is None else fn.retry[0], error)

        # Why: built inside the run, so its time is that run's
        def make():
            now = self.bindings.iso()
            status = {"Last": now, "Next": None, "LastUpdated": now}
            return t.TimerRequest(past_due=False, schedule_status=status, schedule={}), {}
        return _Call(fn, f"timer_trigger {fn.name}", make, retry)

    # Why the host's own list: a retry policy runs the function again without the scheduler firing
    def _retry_timer(self, fn, result, attempt):
        if result["outcome"] in ("error", "timeout") and fn.retry and (fn.retry[0] is None or attempt < fn.retry[0]):
            self._timer_retries.append((self.world.clock.now_ms + fn.retry[1](attempt + 1), attempt + 1, fn,
                                        result.get("error")))

    def _grid_event(self, delivery):
        """The event as the Event Grid trigger gives it: CloudEvent or EventGridEvent, by what was published."""
        try:
            body = json.loads(delivery["message"])
        except ValueError:
            body = None
        if not isinstance(body, dict) or not ("specversion" in body or "eventType" in body):
            raise ReaderError({"kind": "ValueError", "file": None, "line": None, "message":
                               f"what was published to {delivery['topic']!r} is not an Event Grid event; publish with "
                               "EventGridPublisherClient"})

        # Why: an event's time is optional and may not parse
        def when(text):
            try:
                return self.bindings.datetime.fromisoformat(text.replace("Z", "+00:00"))
            except (ValueError, AttributeError):
                return None

        if "specversion" in body:
            known = ("specversion", "id", "source", "type", "time", "subject", "datacontenttype", "dataschema",
                     "data", "data_base64")
            data = body.get("data")
            if "data_base64" in body:
                data = base64.b64decode(body["data_base64"])
            event = t.CloudEvent(
                id=body.get("id"), source=body.get("source"), type=body.get("type"),
                specversion=body.get("specversion"), data=data, time=when(body.get("time")),
                subject=body.get("subject"), datacontenttype=body.get("datacontenttype"),
                dataschema=body.get("dataschema"), **{k: v for k, v in body.items() if k not in known})
        else:
            event = t.EventGridEvent(
                id=body.get("id"), data=body.get("data"), subject=body.get("subject"),
                topic=body.get("topic") or "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/katta/"
                                           f"providers/Microsoft.EventGrid/topics/{delivery['topic']}",
                event_type=body.get("eventType"), event_time=when(body.get("eventTime")),
                data_version=body.get("dataVersion", ""))
        return event, body

    # ---- one run ------------------------------------------------------------------------------------------------
    def handler(self, event, context, environment):
        """function.py's handler contract: run the function the call names, in this environment's copy of the file."""
        call, request_id = event
        loader = self.loader
        instance = loader.instance(environment)
        builders = instance.binders.get("azure")
        if builders is None:
            app = next(v for v in instance.module.__dict__.values() if isinstance(v, api.FunctionRegister))
            builders = instance.binders["azure"] = {b.get_function_name(): b for b in app._function_builders}
        builder = builders[call.fn.name]
        return loader.run(instance, environment, lambda: self._run(builder.get_user_function(), call, request_id))

    def _run(self, user_function, call, request_id):
        """Inputs read, the function called, outputs written: all inside the run, so their time and errors are its."""
        fn, bindings = call.fn, self.bindings
        value, data = call.make()
        args = {fn.trigger.arg: value}
        for decl, _ in fn.outputs:
            if decl.arg != "$return":
                args[decl.arg] = t.Out()
        for decl, target in fn.inputs:
            args[decl.arg] = bindings.guarded(decl, self._read, target, data, fn.annotations.get(decl.arg))
        if "context" in fn.params:
            args["context"] = t.Context(request_id, fn.name, call.retry or t.RetryContext(0, 0))
        returned = user_function(**args)
        response = None
        for decl, target in fn.outputs:
            out = returned if decl.arg == "$return" else args[decl.arg].get()
            if decl.kind == "http_out":
                response = out
            elif out is not None:
                bindings.guarded(decl, self._write, target, out, data)
        return _response(response) if fn.trigger.kind == "http" else None

    # Why: an input naming nothing on the canvas fails the run in words
    def _read(self, declared, target, data, annotation):
        if isinstance(target, Missing):
            raise LookupError(target.reason)
        return self.bindings.read(declared, target, data, annotation)

    # Why: as for an input
    def _write(self, declared, target, value, data):
        if isinstance(target, Missing):
            raise LookupError(target.reason)
        self.bindings.write(declared, target, value, data)


class _Stream:
    """One stream trigger's listener: its consumer and the batches it has read and not yet finished."""

    __slots__ = ("fn", "consumer", "backlog", "attempt", "due", "error")

    # Why a backlog: a batch being retried holds the checkpoint until it is done
    def __init__(self, fn):
        self.fn, self.consumer, self.backlog, self.attempt, self.due, self.error = fn, None, [], 0, 0, None


# Why: binding expressions can name a property of a JSON payload
def _properties(text):
    if not text.startswith("{"):
        return {}
    try:
        value = json.loads(text)
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


def _response(value):
    """The HTTP response of what a function returned (or set on its `Out`): HttpResponse, text, or nothing (204)."""
    if value is None:
        return Response(None, 204)
    if isinstance(value, str):
        return Response(value.encode("utf-8"), 200, {"content-type": "text/plain; charset=utf-8"})
    if not isinstance(value, t.HttpResponse):
        raise TypeError(f"an HTTP function returns func.HttpResponse or text, not {type(value).__name__}")
    status = value.status_code
    headers = {name: text for name, text in value.headers.items()}
    if not any(name.lower() == "content-type" for name in headers):
        kind = value.mimetype
        headers["content-type"] = f"{kind}; charset={value.charset}" if kind.startswith("text/") else kind
    if status in BODYLESS:
        headers = {k: v for k, v in headers.items() if k.lower() != "content-type"}
        return Response(None, status, headers)
    return Response(value.get_body(), status, headers)
