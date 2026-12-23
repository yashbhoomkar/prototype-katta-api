"""What the Google libraries share: credentials and retry objects that are accepted, the protobuf times, message
objects with named fields, request dicts, the road to a part and management refusals.
"""

import datetime as _dt
import enum
import types

from ...errors import ClientError, EndpointConnectionError, ReadTimeoutError
from .. import common as shared
from . import errors

_EPOCH = _dt.datetime(1970, 1, 1, tzinfo=_dt.timezone.utc)
# Why: what `client.project` says when the code gave none; no project is real here
PROJECT = "katta-project"

epoch, management = shared.epoch, shared.management


def namespace(name, content):
    """A module-like object the reader imports by name. Why: `from katta.gcp import storage` then `storage.Client()`."""
    module = types.ModuleType(name)
    module.__dict__.update(content)
    return module


# ---- credentials: accepted and never checked ---------------------------------------------------------------------------
class Credentials:
    """google.auth and google.oauth2 credentials. Why it takes anything: the sandbox has no secrets, and code from the
    docs must still build its client. The attributes are the ones the signing samples read."""

    token = "katta-simulated-token"
    valid = True
    expired = False
    project_id = PROJECT
    service_account_email = signer_email = f"katta@{PROJECT}.iam.gserviceaccount.com"

    # Why any arguments: each real credential class has its own
    def __init__(self, *args, **kwargs):
        pass

    # Why: the loaders of a key file; there are no files, so the name is only accepted
    @classmethod
    def from_service_account_file(cls, filename, **kwargs):
        return cls()

    # Why: the other loader in the samples, for a key held in a variable
    @classmethod
    def from_service_account_info(cls, info, **kwargs):
        return cls()

    # Why: the loader code that ran on a developer's machine uses
    @classmethod
    def from_authorized_user_file(cls, filename, **kwargs):
        return cls()

    # Why: copied code narrows or refreshes credentials before signing
    def with_scopes(self, scopes, **kwargs):
        return self

    # Why: domain-wide delegation samples call it before making a client
    def with_subject(self, subject):
        return self

    # Why: the signing samples refresh before they read the token
    def refresh(self, request):
        return None


class _Transport:
    """google.auth.transport.requests.Request: only ever passed to refresh()."""

    # Why: transports take sessions and settings that nothing here uses
    def __init__(self, *args, **kwargs):
        pass


def auth_modules():
    """{name: module} for `auth`, `service_account` and `compute_engine`."""
    requests = namespace("requests", {"Request": _Transport})

    # Why the pair: `credentials, project = google.auth.default()`
    def default(scopes=None, request=None, **kwargs):
        return Credentials(), PROJECT

    auth = namespace("auth", {"default": default, "Credentials": Credentials,
                              "transport": namespace("transport", {"requests": requests})})
    return {"auth": auth, "service_account": namespace("service_account", {"Credentials": Credentials}),
            "compute_engine": namespace("compute_engine", {"Credentials": Credentials, "IDTokenCredentials":
                                                           Credentials})}


# ---- retry: api_core's decorator ----------------------------------------------------------------------------------------
def if_exception_type(*kinds):
    """api_core.retry.if_exception_type."""
    return lambda error: isinstance(error, kinds)


if_transient_error = if_exception_type(errors.InternalServerError, errors.TooManyRequests, errors.ServiceUnavailable)


def retry_module(sleep, now_ms):
    """`retry`: api_core.retry. Why the decorator really retries: on the reader's own function it decides whether a
    second attempt happens. As `retry=` of a client call it is accepted and changes nothing: errors surface at once,
    as with the generic clients."""

    # Why: the SDK's name, and code builds its own policies from it
    class Retry:
        # Why api_core's defaults: initial 1s, doubling to 60s, within 2 minutes
        def __init__(self, predicate=if_transient_error, initial=1.0, maximum=60.0, multiplier=2.0, timeout=120.0,
                     on_error=None, deadline=None):
            self._predicate, self._initial, self._maximum = predicate, initial, maximum
            self._multiplier, self._on_error = multiplier, on_error
            self._timeout = self._deadline = deadline if deadline is not None else timeout

        # Why copies: api_core's with_* never change the object they are called on
        def _with(self, **changes):
            kwargs = {"predicate": self._predicate, "initial": self._initial, "maximum": self._maximum,
                      "multiplier": self._multiplier, "timeout": self._timeout, "on_error": self._on_error}
            kwargs.update(changes)
            return Retry(**kwargs)

        # Why: the older and newer spelling of the same change
        def with_timeout(self, timeout):
            return self._with(timeout=timeout)

        with_deadline = with_timeout

        # Why: to retry other errors than the transient ones
        def with_predicate(self, predicate):
            return self._with(predicate=predicate)

        # Why: to change the backoff only
        def with_delay(self, initial=None, maximum=None, multiplier=None):
            return self._with(initial=initial or self._initial, maximum=maximum or self._maximum,
                              multiplier=multiplier or self._multiplier)

        # Why: api_core's Retry is used as a decorator
        def __call__(self, func, on_error=None):
            report = on_error or self._on_error

            # Why on the simulated clock: the waits between attempts are part of what a request takes
            def retried(*args, **kwargs):
                start, delay = now_ms(), self._initial
                while True:
                    try:
                        return func(*args, **kwargs)
                    except Exception as err:  # noqa: BLE001  (the predicate decides what is retried)
                        if not self._predicate(err):
                            raise
                        if report is not None:
                            report(err)
                        if self._timeout is not None and now_ms() - start + delay * 1000 > self._timeout * 1000:
                            raise errors.RetryError(f"Timeout of {self._timeout}s exceeded", err) from err
                        sleep(delay)
                        delay = min(delay * self._multiplier, self._maximum)
            return retried

    return namespace("retry", {"Retry": Retry, "if_exception_type": if_exception_type,
                               "if_transient_error": if_transient_error})


# ---- protobuf times ------------------------------------------------------------------------------------------------------
def time_modules(new_datetime, now_ms):
    """(timestamp_pb2, duration_pb2, to_datetime): protobuf's two time messages, and epoch ms -> the reader's datetime.

    Why the reader's datetime class: what a message returns must compare with `datetime.now(timezone.utc)`.
    """
    zero = new_datetime(1970, 1, 1, tzinfo=_dt.timezone.utc)

    # Why: every message field that is a time goes through this one conversion
    def to_datetime(ms):
        return None if ms is None else zero + _dt.timedelta(milliseconds=ms)

    # Why: the form `schedule_time` and `seek` take in the docs
    class Timestamp:
        # Why: fields as the protobuf message has them
        def __init__(self, seconds=0, nanos=0):
            self.seconds, self.nanos = seconds, nanos

        # Why: the call the Tasks samples make
        def FromDatetime(self, moment):
            self._set(epoch(moment))

        # Why: for a time given as seconds since 1970
        def FromSeconds(self, seconds):
            self.seconds, self.nanos = int(seconds), 0

        # Why: for a time given in milliseconds
        def FromMilliseconds(self, millis):
            self._set(millis / 1000)

        # Why: now is the simulated clock, not the host's
        def GetCurrentTime(self):
            self._set(now_ms() / 1000)

        # Why: to compare with the reader's datetimes
        def ToDatetime(self, tzinfo=None):
            moment = to_datetime(self.seconds * 1000 + self.nanos // 1_000_000)
            # Why naive by default: protobuf's ToDatetime() returns UTC without a zone
            return moment.replace(tzinfo=None) if tzinfo is None else moment.astimezone(tzinfo)

        # Why: code logs or stores a time as a number
        def ToSeconds(self):
            return self.seconds

        # Why: one place that splits seconds from nanoseconds
        def _set(self, value):
            self.seconds = int(value // 1)
            self.nanos = int(round((value - self.seconds) * 1e9))

    # Why: the form `dispatch_deadline` takes in the docs
    class Duration:
        # Why: fields as the protobuf message has them
        def __init__(self, seconds=0, nanos=0):
            self.seconds, self.nanos = seconds, nanos

        # Why: the common way to build a deadline
        def FromSeconds(self, seconds):
            self.seconds, self.nanos = int(seconds), 0

        # Why: how the samples set a dispatch deadline
        def FromTimedelta(self, delta):
            total = delta.total_seconds()
            self.seconds = int(total // 1)
            self.nanos = int(round((total - self.seconds) * 1e9))

        # Why: to add it to a datetime
        def ToTimedelta(self):
            return _dt.timedelta(seconds=self.seconds, microseconds=self.nanos // 1000)

        # Why: code logs or compares a length as a number
        def ToSeconds(self):
            return self.seconds

    return (namespace("timestamp_pb2", {"Timestamp": Timestamp}), namespace("duration_pb2", {"Duration": Duration}),
            to_datetime)


def millis(value, what="timestamp"):
    """A time the reader gave (datetime, Timestamp, {"seconds": n}) as epoch ms; None stays None."""
    if value is None:
        return None
    if isinstance(value, _dt.datetime):
        return int(epoch(value) * 1000)
    if isinstance(value, dict):
        return int(value.get("seconds", 0) * 1000 + value.get("nanos", 0) // 1_000_000)
    if hasattr(value, "seconds") and hasattr(value, "nanos") and not isinstance(value, _dt.timedelta):
        return int(value.seconds * 1000 + value.nanos // 1_000_000)
    raise TypeError(f"{what}: expected a datetime or a Timestamp, got {type(value).__name__}")


def duration_ms(value, what="duration"):
    """A length of time (timedelta, Duration, {"seconds": n}, a number of seconds, "10s") in ms; None stays None."""
    if value is None:
        return None
    if isinstance(value, _dt.timedelta):
        return int(value.total_seconds() * 1000)
    if isinstance(value, (int, float)):
        return int(value * 1000)
    if isinstance(value, str) and value.endswith("s"):
        return int(float(value[:-1]) * 1000)
    if isinstance(value, dict):
        return int(value.get("seconds", 0) * 1000 + value.get("nanos", 0) // 1_000_000)
    if hasattr(value, "seconds") and hasattr(value, "nanos"):
        return int(value.seconds * 1000 + value.nanos // 1_000_000)
    raise TypeError(f"{what}: expected a timedelta or a Duration, got {type(value).__name__}")


# ---- messages -----------------------------------------------------------------------------------------------------------
class Message:
    """A proto-plus message: named fields with defaults, built from keywords or a dict, unknown names refused.

    `_fields`: name -> default (a callable is called, for lists and maps). `_types`: name -> Message class, so a
    nested dict becomes its message.
    """

    _fields = {}
    _types = {}

    # Why read-only: these tables are shared by every world of the process, and reader code can reach them
    def __init_subclass__(cls, **kwargs):
        super().__init_subclass__(**kwargs)
        cls._fields = types.MappingProxyType(dict(cls._fields))
        cls._types = types.MappingProxyType(dict(cls._types))

    # Why a dict or keywords: both forms are all over the docs
    def __init__(self, mapping=None, **kwargs):
        given = dict(mapping.as_dict() if isinstance(mapping, Message) else mapping or {}, **kwargs)
        for name in given:
            if name not in self._fields:
                raise ValueError(f"Unknown field for {type(self).__name__}: {name}")
        self.__dict__["_set"] = set()
        for name, default in self._fields.items():
            value = given.get(name)
            if value is None:
                self.__dict__[name] = default() if callable(default) else default
            else:
                setattr(self, name, value)

    # Why through one place: an assigned dict becomes its message too, and presence is remembered
    def __setattr__(self, name, value):
        if name not in self._fields:
            raise AttributeError(f"Unknown field for {type(self).__name__}: {name}")
        kind = self._types.get(name)
        if kind is not None and isinstance(value, dict):
            value = kind(value)
        elif kind is not None and isinstance(value, (list, tuple)):
            value = [kind(v) if isinstance(v, dict) else v for v in value]
        self.__dict__[name] = value
        self._set.add(name)

    # Why: `"schedule_time" in task` is how proto-plus answers presence
    def __contains__(self, name):
        return name in self._set

    def as_dict(self):
        """The fields that were set."""
        return {name: self.__dict__[name] for name in self._fields if name in self._set}

    # Why: replies are compared in tests
    def __eq__(self, other):
        return type(other) is type(self) and all(self.__dict__[n] == other.__dict__[n] for n in self._fields)

    # Why: a printed message must show its values
    def __repr__(self):
        return f"{type(self).__name__}({', '.join(f'{k}={v!r}' for k, v in self.as_dict().items())})"


class Enum(enum.IntEnum):
    """Proto enums are ints with names."""


def request(given, allowed, **flat):
    """One gapic method's arguments: `request=` (dict or message) or the flattened fields, never both.

    Why here: every gRPC method takes both forms, with the same refusals.
    """
    passed = {k: v for k, v in flat.items() if v is not None}
    if given is None:
        return passed
    if passed:
        raise ValueError("If the `request` argument is set, then none of the individual field arguments should be set.")
    out = dict(given.as_dict() if isinstance(given, Message) else given)
    for name in out:
        if name not in allowed.split():
            raise ValueError(f"Unknown field for the request: {name}")
    return out


class Pager:
    """A gapic list result: iterate the items, or `.pages`. Why lazy: a page is one call, made when reached."""

    # Why the first page at once: the real client has already made that request when the method returns
    def __init__(self, fetch, field, token=None):
        self._fetch, self._field = fetch, field
        self._page = fetch(token)

    # Why: the loop form that sees one reply at a time, with its token
    @property
    def pages(self):
        yield self._page
        while self._page.next_page_token:
            self._page = self._fetch(self._page.next_page_token)
            yield self._page

    # Why: most code only wants the items
    def __iter__(self):
        for page in self.pages:
            yield from getattr(page, self._field)

    # Why: the pager answers for the current page's fields, `next_page_token` above all
    def __getattr__(self, name):
        if name.startswith("_"):
            raise AttributeError(name)
        return getattr(self._page, name)


class Page(types.SimpleNamespace):
    """One page of a list reply: the items under their field name and `next_page_token`."""


def paged(items, token, size, field, make=lambda v: v):
    """A page of a result already in hand. Why: these lists are small and the part answers them in one call."""
    start = int(token or 0)
    end = len(items) if not size else start + size
    return Page(**{field: [make(v) for v in items[start:end]]},
                next_page_token=str(end) if end < len(items) else "")


# ---- the road to a part ---------------------------------------------------------------------------------------------------
def road(world, kind, noun, generic, holders, grpc=True, check=None):
    """(find, parts, call): the shared road (cloud/common.py) with api_core's errors; find(name) gives the part."""

    # Why NotFound for no part of the cloud: to the reader's code the resource is not there
    def fail(why, message):
        cls = {"duplicate": errors.InvalidArgument, "nothing": errors.NotFound}.get(why, errors.GoogleAPICallError)
        return cls(message)

    find, parts, call = shared.road(world, "gcp", kind, noun, generic, holders, fail,
                                    lambda err: errors.translate(err, grpc), check=check,
                                    catch=(ClientError, ReadTimeoutError, EndpointConnectionError))

    # Why only the part: the clients keep the name they were given
    def part_of(name):
        found = find(name)
        return None if found is None else found[0]

    return part_of, parts, call


def refusal(method, where, part, exists):
    """The error of a management call. Why AlreadyExists for creating what the file declares: it does exist, and
    `create_topic` inside `try ... except AlreadyExists` is the commonest first line of copied code."""
    message = f"{method} is a management operation and is not run from code: {where.format(part=part or '<part>')}"
    if exists and method.startswith("create"):
        return errors.AlreadyExists(message)
    return errors.GoogleAPICallError(message)
