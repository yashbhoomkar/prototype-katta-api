"""The modules the reader's code may import, and the simulated versions of the ones that touch time or chance.

Two decisions shape this file.

1. Every allowed module is handed out as a *facade*: a new module object holding only the names listed here. The
   real standard-library modules import `sys`, `os` and friends themselves (`dataclasses.sys`, `collections._sys`,
   `json.decoder.re`), so giving the reader a real module would hand over a path to `sys.modules` through plain
   attribute access that no dunder rule can see.
2. `time`, `datetime`, `random`, `secrets` and `uuid` are rebuilt on the world's clock and seed, so reader code
   that "looks at the clock" or "draws a random number" is deterministic and cannot reach the wall clock or the
   operating system's entropy.
"""

import base64 as _base64
import bisect as _bisect
import collections as _collections
import collections.abc as _collections_abc
import copy as _copy
import dataclasses as _dataclasses
import datetime as _datetime
import decimal as _decimal
import enum as _enum
import functools as _functools
import hashlib as _hashlib
import heapq as _heapq
import hmac as _hmac
import itertools as _itertools
import json as _json
import keyword as _keyword
import math as _math
import operator as _operator
import random as _random
import re as _re
import string as _string
import types as _types
import typing as _typing
import urllib.parse as _urllib_parse
import uuid as _uuid

from . import counted as _counted
from .errors import SandboxViolation
from .limits import Limits
from ..errors import PUBLIC_ERRORS
from .rules import PUBLIC_NAMES
from . import owned


def _facade(name, real, names, extra=None):
    """A module object called `name` with just `names` copied from `real` (plus `extra`)."""
    module = _types.ModuleType(name)
    for attr in names:
        module.__dict__[attr] = getattr(real, attr)
    for attr, value in (extra or {}).items():
        module.__dict__[attr] = value
    return module


def _own(cls):
    """A private subclass of a pure-Python class, so the reader can add or replace attributes on it without
    changing the shared class that the harness and later worlds use (for example `json.JSONEncoder.default = f`).

    Exception classes are not wrapped: `except json.JSONDecodeError` must still catch what the library raises.
    Classes whose instances the library itself creates (`uuid.UUID`, `hmac.HMAC`) are not wrapped either: a
    subclass would make `isinstance(uuid.uuid4(), uuid.UUID)` false. Their special methods cannot be assigned (the
    static check refuses it), which is the only way to change them for everyone.
    Built-in (C) types are immutable already and are returned as they are.
    """
    # 1 << 8 is Py_TPFLAGS_IMMUTABLETYPE: a type with it set cannot be changed, so it needs no copy.
    if not isinstance(cls, type) or issubclass(cls, BaseException) or cls.__flags__ & (1 << 8):
        return cls
    try:
        # Why new_class (not type(...)): it calls the metaclass's __prepare__, which Enum classes need.
        return _types.new_class(cls.__name__, (cls,), {}, lambda ns: ns.update(
            {"__module__": cls.__module__, "__qualname__": cls.__qualname__}))
    except TypeError:
        return cls


def _field_name_refusal(name):
    """Why `name` cannot be a dataclass field name, or None. Plain identifiers only."""
    if not isinstance(name, str) or not name.isidentifier() or _keyword.iskeyword(name):
        return f"{name!r} is not a plain identifier"
    if name.startswith("__") and name.endswith("__"):
        return f"{name!r} is a special name"
    return None


def _checked_dataclass(cls=None, /, **options):
    """`dataclasses.dataclass` that first refuses field names that are not plain identifiers.

    Why: the real `dataclass` writes each field name into source text and runs it with `exec` and the REAL
    builtins (generating `__init__`, `__eq__`, ...). A class built with a hostile name, such as
    "x,setattr(self,'leak',__import__('os'))", would therefore run attacker code outside the sandbox. Classes written
    with a `class` statement cannot have such names, so only classes built another way are refused here. This is the
    second layer behind refusing 3-argument `type()`.
    """
    def decorate(target):
        # Why only the reader's own classes: `dataclass(uuid.UUID)` would replace the shared class's __init__,
        # __eq__ and __repr__ for every later request.
        owned.require_reader_class(target, "dataclass")
        names = set(getattr(target, "__annotations__", None) or ())
        names.update(k for k, v in vars(target).items() if isinstance(v, _dataclasses.Field))
        for name in sorted(names, key=str):
            reason = _field_name_refusal(name)
            if reason:
                raise SandboxViolation(f"dataclass field {reason}; declare fields in a class statement", rule="dataclass")
        # Why mark the result: `slots=True` returns a NEW class, which is still the reader's.
        return owned.mark_class(_dataclasses.dataclass(target, **options))

    return decorate if cls is None else decorate(cls)


def _enum_name_refusal(name):
    if not isinstance(name, str) or not name.isidentifier() or name.startswith("_"):
        return f"{name!r} is not a plain identifier (no leading underscore)"
    return None


def _functional_member_names(names):
    """The member names a functional Enum call would create, from the same forms Enum accepts."""
    if isinstance(names, str):
        return names.replace(",", " ").split()
    if hasattr(names, "keys"):
        return list(names.keys())
    out = []
    for item in names:
        # an item is a name, or a (name, value) pair
        out.append(item if isinstance(item, str) else (item[0] if isinstance(item, (tuple, list)) and item else item))
    return out


class _SafeEnumType(_enum.EnumType):
    """Metaclass of the facade's Enum classes: the functional call form checks its member names.

    Why: `Enum("S", {"__exit__": lambda self, *a: True, ...})` creates members and methods from dict KEYS, which the
    static check never sees. A `__exit__` that returns True swallowed a time limit (code review round 2). Names must
    be plain identifiers without a leading underscore, so no special method can be created this way. Looking a member
    up by value (`Color(1)`) has no names and passes straight through.
    """

    def __call__(cls, value, *args, **kwargs):
        names = args[0] if args else kwargs.get("names", None)
        if names is not None and names is not _enum._not_given:
            for name in _functional_member_names(names):
                reason = _enum_name_refusal(name)
                if reason:
                    raise SandboxViolation(f"enum member {reason}; declare members in a class statement", rule="enum")
        result = super().__call__(value, *args, **kwargs)
        # a functional call returns a NEW class, which is the reader's
        return owned.mark_class(result) if isinstance(result, type) else result


def _own_enum(cls):
    return _types.new_class(cls.__name__, (cls,), {"metaclass": _SafeEnumType}, lambda ns: ns.update(
        {"__module__": cls.__module__, "__qualname__": cls.__qualname__}))


def _public(real):
    """Every public name of a pure C module such as math or itertools (no imports of other modules inside)."""
    return [n for n in dir(real) if not n.startswith("_")]


def _plain_modules():
    """Facades that do not depend on the world: pure functions and types."""
    mods = {}

    # json: parsing and printing text. JSONEncoder/Decoder let readers write `default=` hooks and subclasses.
    mods["json"] = _facade("json", _json, ["dumps", "loads", "JSONDecodeError"],
                           extra={"JSONEncoder": _own(_json.JSONEncoder), "JSONDecoder": _own(_json.JSONDecoder)})

    # math: pure numeric functions in C, no imports inside.
    mods["math"] = _facade("math", _math, _public(_math))

    # re: patterns over text. A catastrophic pattern is a C-level loop the statement budget cannot see; the
    # runner's wall-clock kill is the backstop (see sandbox/__init__ notes in core.py).
    mods["re"] = _facade("re", _re, [
        "compile", "match", "search", "fullmatch", "sub", "subn", "split", "findall", "finditer", "escape",
        "error", "Pattern", "Match", "RegexFlag", "IGNORECASE", "I", "MULTILINE", "M", "DOTALL", "S",
        "VERBOSE", "X", "ASCII", "A", "UNICODE", "U"])

    # decimal: exact money arithmetic. `getcontext`/`setcontext` are left out because the context is process-wide
    # state that would leak from one world into the next; `localcontext` scopes a change to a `with` block.
    mods["decimal"] = _facade("decimal", _decimal, [
        "Decimal", "Context", "localcontext", "DecimalException", "InvalidOperation", "DivisionByZero",
        "Inexact", "Rounded", "ROUND_CEILING", "ROUND_DOWN", "ROUND_FLOOR", "ROUND_HALF_DOWN",
        "ROUND_HALF_EVEN", "ROUND_HALF_UP", "ROUND_UP", "ROUND_05UP"])

    # collections: the containers handlers use most (counters, queues, ordered maps, records). `namedtuple` also
    # generates source and runs it with exec, but it checks every type and field name with `str.isidentifier()` and
    # `keyword.iskeyword()` first (verified by a test), so it needs no wrapper. `typing.NamedTuple` goes through it.
    mods["collections.abc"] = _facade("collections.abc", _collections_abc, [
        "Mapping", "MutableMapping", "Sequence", "MutableSequence", "Set", "MutableSet", "Iterable",
        "Iterator", "Callable", "Hashable", "Sized", "Container", "Collection", "Generator"])
    def namedtuple(*args, **kwargs):
        # Why mark the result: the class is built for the reader, so the reader may add class attributes to it.
        return owned.mark_class(_collections.namedtuple(*args, **kwargs))

    mods["collections"] = _facade("collections", _collections, [
        "deque", "defaultdict", "OrderedDict"],
        extra={"namedtuple": namedtuple, "abc": mods["collections.abc"], "Counter": _own(_collections.Counter),
               "ChainMap": _own(_collections.ChainMap)})

    # itertools: lazy iteration helpers; the three that never end are replaced by counted versions (counted.py).
    its = {n: getattr(_itertools, n) for n in _public(_itertools)}
    its["count"] = _counted.count
    its["cycle"] = _counted.cycle
    its["repeat"] = _counted.repeat
    mods["itertools"] = _facade("itertools", _itertools, [], extra=its)

    # functools: partial, reduce, caching and ordering helpers; `singledispatch` and `wraps`' internals use `sys`.
    # `wraps` and `total_ordering` assign attributes and special methods onto the object they are given, so they are
    # limited to the reader's own classes (and functions), like every other store.
    def wraps(wrapped, *args, **kwargs):
        decorate = _functools.wraps(wrapped, *args, **kwargs)

        def apply(wrapper):
            return decorate(owned.require_reader_class(wrapper, "functools.wraps"))
        return apply

    def total_ordering(cls):
        return _functools.total_ordering(owned.require_reader_class(cls, "functools.total_ordering"))

    mods["functools"] = _facade("functools", _functools, [
        "partial", "reduce", "lru_cache", "cache", "cmp_to_key", "cached_property"],
        extra={"wraps": wraps, "total_ordering": total_ordering})

    # dataclasses: plain records; `make_dataclass` is left out because it builds classes from strings.
    mods["dataclasses"] = _facade("dataclasses", _dataclasses, [
        "field", "asdict", "astuple", "fields", "replace", "is_dataclass", "MISSING",
        "FrozenInstanceError", "InitVar", "KW_ONLY"],
        extra={"dataclass": _checked_dataclass})

    # typing: annotations only. `get_type_hints` and `ForwardRef` are left out because they evaluate strings.
    mods["typing"] = _facade("typing", _typing, [
        "Any", "Optional", "Union", "List", "Dict", "Set", "FrozenSet", "Tuple", "Callable", "Iterable",
        "Iterator", "Sequence", "Mapping", "MutableMapping", "Literal", "Final", "ClassVar", "TypeVar",
        "Generic", "NamedTuple", "TypedDict", "cast", "overload", "Type", "NoReturn", "TYPE_CHECKING"])

    # enum: named constants (status codes, states).
    mods["enum"] = _facade("enum", _enum, ["auto", "unique"], extra={
        name: _own_enum(getattr(_enum, name)) for name in ("Enum", "IntEnum", "StrEnum", "Flag", "IntFlag")})

    # string: constants and Template. `Formatter` is left out: it reads attributes named by a format string.
    mods["string"] = _facade("string", _string, [
        "ascii_letters", "ascii_lowercase", "ascii_uppercase", "digits", "hexdigits", "octdigits",
        "punctuation", "printable", "whitespace", "capwords"], extra={"Template": _own(_string.Template)})

    # hashlib: digests for short codes and checksums. `scrypt` and file helpers are left out (memory and files);
    # pbkdf2 gets an iteration cap because it is one long C call the statement budget cannot interrupt.
    def pbkdf2_hmac(hash_name, password, salt, iterations, dklen=None):
        if iterations > 100_000:
            raise ValueError("pbkdf2_hmac: at most 100000 iterations in the simulated world")
        return _hashlib.pbkdf2_hmac(hash_name, password, salt, iterations, dklen)

    mods["hashlib"] = _facade("hashlib", _hashlib, [
        "md5", "sha1", "sha224", "sha256", "sha384", "sha512", "sha3_256", "sha3_512", "blake2b", "blake2s",
        "new"], extra={"pbkdf2_hmac": pbkdf2_hmac})

    # hmac: signed tokens and webhooks.
    mods["hmac"] = _facade("hmac", _hmac, ["new", "compare_digest", "digest", "HMAC"])

    # base64: encodings for ids and tokens.
    mods["base64"] = _facade("base64", _base64, [
        "b64encode", "b64decode", "urlsafe_b64encode", "urlsafe_b64decode", "standard_b64encode",
        "standard_b64decode", "b32encode", "b32decode", "b16encode", "b16decode"])

    # copy, heapq, bisect: pure helpers over containers.
    mods["copy"] = _facade("copy", _copy, ["copy", "deepcopy", "Error"])
    mods["heapq"] = _facade("heapq", _heapq, _public(_heapq))
    mods["bisect"] = _facade("bisect", _bisect, _public(_bisect))

    # operator: arithmetic and `itemgetter`. `attrgetter` and `methodcaller` are left out: they read attributes
    # by name and would bypass the getattr guard.
    mods["operator"] = _facade("operator", _operator, [
        "itemgetter", "add", "sub", "mul", "truediv", "floordiv", "mod", "neg", "lt", "le", "gt", "ge", "eq",
        "ne", "contains", "getitem", "not_", "truth", "and_", "or_"])

    # urllib.parse: short-link servers split and build URLs; no network code lives in it.
    parse = _facade("urllib.parse", _urllib_parse, [
        "urlparse", "urlsplit", "urlunparse", "urlunsplit", "urljoin", "quote", "quote_plus", "unquote",
        "unquote_plus", "parse_qs", "parse_qsl", "urlencode"])
    mods["urllib.parse"] = parse
    mods["urllib"] = _facade("urllib", _urllib_parse, [], extra={"parse": parse})

    # katta: the reader's door to the platform. A facade with only PUBLIC_NAMES (rules.py), never the real package.
    # The error classes are shared (a class from a library cannot be changed by the reader, see owned.py), so they
    # are set here; the clients hold a world's state, so `Sandbox.bind_public` replaces their placeholders per world.
    mods["katta"] = _types.ModuleType("katta")
    for public in PUBLIC_NAMES:
        mods["katta"].__dict__[public] = PUBLIC_ERRORS.get(public)  # None for a client until the world binds it

    # __future__: `from __future__ import annotations` is a compile-time switch; the module holds only flags.
    mods["__future__"] = _types.ModuleType("__future__")
    mods["__future__"].__dict__["annotations"] = None
    return mods


def _make_sim_datetime(clock):
    """datetime types whose `now()`/`today()` read the simulated clock and never the local timezone."""
    dt = _datetime
    utc = dt.timezone.utc

    def now_utc():
        # Why arithmetic from the epoch: it uses no system call, no local timezone and no deprecated function.
        return dt.datetime(1970, 1, 1) + dt.timedelta(milliseconds=clock.epoch_ms)

    class SimDatetime(dt.datetime):
        __slots__ = ()

        @classmethod
        def now(cls, tz=None):
            naive = now_utc()
            value = cls(naive.year, naive.month, naive.day, naive.hour, naive.minute, naive.second,
                        naive.microsecond)
            if tz is None:
                return value  # the simulated world is in UTC; a naive "now" is UTC
            return value.replace(tzinfo=utc).astimezone(tz)

        @classmethod
        def utcnow(cls):
            return cls.now()

        @classmethod
        def today(cls):
            return cls.now()

        @classmethod
        def fromtimestamp(cls, ts, tz=None):
            # Why not the parent: with tz=None it uses the machine's timezone, which differs between a browser
            # and the server, so the same seed would print different dates.
            base = dt.datetime(1970, 1, 1) + dt.timedelta(seconds=ts)
            value = cls(base.year, base.month, base.day, base.hour, base.minute, base.second, base.microsecond)
            return value if tz is None else value.replace(tzinfo=utc).astimezone(tz)

        @classmethod
        def utcfromtimestamp(cls, ts):
            return cls.fromtimestamp(ts)

        def astimezone(self, tz=None):
            aware = self if self.tzinfo is not None else self.replace(tzinfo=utc)
            return dt.datetime.astimezone(aware, utc if tz is None else tz)

        def timestamp(self):
            aware = self if self.tzinfo is not None else self.replace(tzinfo=utc)
            return dt.datetime.timestamp(aware)

    class SimDate(dt.date):
        __slots__ = ()

        @classmethod
        def today(cls):
            now = now_utc()
            return cls(now.year, now.month, now.day)

        @classmethod
        def fromtimestamp(cls, ts):
            base = dt.datetime(1970, 1, 1) + dt.timedelta(seconds=ts)
            return cls(base.year, base.month, base.day)

    # Why renamed: `repr()` and error messages should say `datetime.datetime`, as a reader expects.
    for cls, real in ((SimDatetime, dt.datetime), (SimDate, dt.date)):
        cls.__name__ = real.__name__
        cls.__qualname__ = real.__qualname__
        cls.__module__ = "datetime"
    return SimDatetime, SimDate


def _world_modules(clock, rand, sleeper):
    """Facades that depend on the world's clock and seed."""
    mods = {}

    # datetime: types for dates and durations; "now" comes from the simulated clock.
    sim_datetime, sim_date = _make_sim_datetime(clock)
    mods["datetime"] = _facade("datetime", _datetime, ["time", "timedelta", "timezone", "MINYEAR", "MAXYEAR"],
                               extra={"datetime": sim_datetime, "date": sim_date, "UTC": _datetime.timezone.utc})

    # time: reading the clock returns simulated time; `sleep` moves the simulated clock (it costs no real time).
    def time_time():
        return clock.epoch_ms / 1000

    def time_ns():
        return clock.epoch_ms * 1_000_000

    def monotonic():
        return clock.now_ms / 1000

    def monotonic_ns():
        return clock.now_ms * 1_000_000

    def sleep(seconds):
        # Why cap one sleep: it moves the clock for every later TTL and timeout in the world.
        ms = round(seconds * 1000)
        if ms < 0:
            raise ValueError("sleep length must be non-negative")
        if ms > Limits.MAX_SLEEP_MS:
            raise ValueError(f"sleep: at most {Limits.MAX_SLEEP_MS // 1000} seconds in the simulated world")
        sleeper(ms)

    def gmtime(seconds=None):
        import time as real_time
        return real_time.gmtime(time_time() if seconds is None else seconds)

    def strftime(fmt, t=None):
        import time as real_time
        return real_time.strftime(fmt, gmtime() if t is None else t)

    mods["time"] = _facade("time", None, [], extra={
        "time": time_time, "time_ns": time_ns, "monotonic": monotonic, "monotonic_ns": monotonic_ns,
        "perf_counter": monotonic, "perf_counter_ns": monotonic_ns, "sleep": sleep,
        "gmtime": gmtime, "localtime": gmtime, "strftime": strftime})

    # random: module-level functions draw from the world's "random" stream; `Random(seed)` is a private stream.
    stream = rand.stream("random")
    names = ["random", "randint", "randrange", "choice", "choices", "shuffle", "sample", "uniform", "gauss",
             "getrandbits", "triangular", "betavariate", "expovariate", "normalvariate"]

    class Random(_random.Random):
        # Why a subclass: `random.Random()` with no argument seeds from the operating system, which would make
        # a run unrepeatable; here it seeds from a draw of the world's stream.
        def __init__(self, x=None):
            super().__init__(stream.getrandbits(64) if x is None else x)

        def seed(self, a=None, version=2):
            super().seed(stream.getrandbits(64) if a is None else a, version)

    Random.__module__ = "random"
    mods["random"] = _facade("random", stream, names, extra={"Random": Random})

    # secrets: tokens for sessions and short codes, from a seeded stream (a real runner would use the OS).
    tokens = rand.stream("secrets")
    mods["secrets"] = _facade("secrets", None, [], extra={
        "token_bytes": rand.token_bytes, "token_hex": rand.token_hex, "token_urlsafe": rand.token_urlsafe,
        "randbelow": lambda n: tokens.randrange(n), "randbits": lambda k: tokens.getrandbits(k),
        "choice": lambda seq: tokens.choice(seq), "compare_digest": _hmac.compare_digest})

    # uuid: uuid4 is seeded; uuid1 and uuid7 mix in the clock or the machine and are left out. uuid3/uuid5 are
    # pure hashes of their inputs.
    mods["uuid"] = _facade("uuid", _uuid, [
        "UUID", "uuid3", "uuid5", "NAMESPACE_DNS", "NAMESPACE_URL", "NAMESPACE_OID", "NAMESPACE_X500"],
        extra={"uuid4": rand.uuid4})
    return mods


def build_modules(clock, rand, sleeper=None):
    """All importable facades for one world, keyed by dotted module name."""
    # Why a default: with no one to record a sleep, it only moves the simulated clock
    sleeper = sleeper or clock.advance
    mods = _plain_modules()
    mods.update(_world_modules(clock, rand, sleeper))
    return mods
