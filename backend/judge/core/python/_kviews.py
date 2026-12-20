# _kviews: what reader code sees of Python (JUDGE.md 5.1, 6). Real standard-library modules keep working underneath (dataclasses, enum and typing need sys and os),
# so reader code only gets read-only *views* of them: public names, no modules, no attribute writes, copies of shared containers.
# It also supplies the harness's own clock, random generator and ids, and the runtime guard on writes to shared classes. Loaded by _krt, never as a reader module.
import sys
import types
import builtins
import copy as _copy
import weakref
import hashlib
import random as _random
import datetime as _dt
import uuid as _uuid
import math, json, re, dataclasses, typing, enum, collections, collections.abc, itertools, functools, heapq, bisect, decimal  # noqa: E401,F401  (preloaded so reader imports never touch the file system)
import _ksdk
import _kcheck

# the __name__ of every view starts with this, so no key of sys.modules can ever be built from it (see Ctx.view)
VIEW_NAME_PREFIX = 'view:'

# the module name of a reader file is this prefix, the copy number and the part name (user.c0.order_service)
MODULE_PREFIX = 'user.c'

# the one fixed seed (JUDGE.md 6); _krt sets it when a submission begins
FIXED_SEED = 'katta-fixed-seed-1'

# JUDGE.md 4: the allowed imports. Everything else raises an ImportError naming the line.
ALLOWED = frozenset(['math', 'json', 're', 'datetime', 'dataclasses', 'typing', 'enum', 'collections', 'itertools', 'functools', 'heapq', 'bisect', 'decimal', 'uuid', 'random'])
# the submodule that may be imported on its own (JUDGE.md 4); it is a view like any module
SUBMODULES = frozenset(['collections.abc'])
HARNESS_MODULES = frozenset(['katta', 'contract'])
IMPORTABLE = ALLOWED | SUBMODULES | HARNESS_MODULES

# Why these are left out (JUDGE.md 5.1): each one evaluates a string the reader supplies as code, builds a function from
# parts the reader supplies, or is shared state that outlives a restart.
HIDDEN = {
    # call get_type_hints underneath, and evaluate string annotations as code
    'typing': frozenset(['get_type_hints', 'ForwardRef', 'evaluate_forward_ref', 'get_overloads', 'clear_overloads']),
    # singledispatch reads string annotations through get_type_hints; the two constants let update_wrapper copy any attribute by name
    'functools': frozenset(['singledispatch', 'singledispatchmethod', 'WRAPPER_ASSIGNMENTS', 'WRAPPER_UPDATES']),
    # the decimal context is shared state; the harness resets it at every load
    'decimal': frozenset(['getcontext', 'setcontext', 'localcontext', 'DefaultContext', 'BasicContext', 'ExtendedContext']),
    # the real clock and the real operating system
    'random': frozenset(['getstate', 'setstate']),
    'uuid': frozenset(['main']),
    # these write the members of an enum into the globals of the module the enum was defined in
    'enum': frozenset(['global_enum', 'global_enum_repr', 'global_flag_repr', 'global_str']),
}

_MODULE_SET = types.ModuleType.__setattr__
_INFO = weakref.WeakKeyDictionary()  # view -> (name, real module or None, ctx); kept here so no attribute of the view leads to the real module


# true for a class written in Python, which is the only kind patch_class may change
def _heap_type(cls):
    return bool(cls.__flags__ & (1 << 9))  # Py_TPFLAGS_HEAPTYPE: a class written in Python


class Ctx:
    # Why: one per loaded service copy; it owns that copy's views and random generator, and dies with the module.
    # The last four are for a part that is a folder (JUDGE.md 3.4): its entry file, and the helper files this copy has loaded (each copy loads its own,
    # so two copies never share a helper's state), the files being loaded right now (to find a circular import) and the stems of the folder's files
    __slots__ = ('part', 'copy', 'views', '_rng', 'entry', 'helpers', 'loading', 'siblings', '__weakref__')

    def __init__(self, part, copy, entry=None, siblings=frozenset()):
        self.part = part
        self.copy = copy
        self.views = {}
        self._rng = None
        self.entry = entry
        self.helpers = {}
        self.loading = []
        self.siblings = siblings

    @property
    def folder(self):
        # the folder of the entry file, or None for a flat file, which has no folder
        return self.part if self.entry is not None and '/' in self.entry else None

    def rng(self):
        # JUDGE.md 4: the functions a reader calls on the random module belong to a generator made for each service copy,
        # seeded from the fixed seed, the part and the copy's index, so two copies do not draw the same numbers
        if self._rng is None:
            self._rng = Random(FIXED_SEED + ':' + self.part + ':' + str(self.copy))
        return self._rng

    def view(self, name):
        v = self.views.get(name)
        if v is None:
            # Why a name that is not a module path: `from json import decoder` falls back to sys.modules[view.__name__ + '.decoder'],
            # the REAL submodule, when the view has no such attribute; with this prefix that key can never exist
            v = self.views[name] = _View(VIEW_NAME_PREFIX + name)
            real = None if name in HARNESS_MODULES else sys.modules[name]
            _INFO[v] = (name, real, self)
        return v


def _shown_name(view):
    # Why: messages name the module as the reader wrote it (json), not the internal __name__ ('view:json')
    info = _INFO.get(view)
    return info[0] if info else 'module'


class _View(types.ModuleType):
    # Why a module subclass: JUDGE.md 5.1 "a read-only view of the real one: it shows only public names, never a module,
    # and refuses attribute writes". Names are looked up on demand and cached in the view, so a reader pays only for what it imports.
    def __setattr__(self, name, value):
        raise AttributeError("module '" + _shown_name(self) + "' is read-only")

    def __delattr__(self, name):
        raise AttributeError("module '" + _shown_name(self) + "' is read-only")

    def __getattr__(self, name):
        info = _INFO.get(self)
        if info is None:
            raise AttributeError(name)
        qual, real, ctx = info
        if name == '__all__':
            return _public_names(qual, real)
        if name.startswith('_'):
            raise AttributeError("module '" + qual + "' has no attribute '" + name + "'")
        value = _resolve(qual, real, ctx, name)
        object.__setattr__(self, name, value)
        return value

    def __dir__(self):
        info = _INFO.get(self)
        return _public_names(info[0], info[1]) if info else []


class _HelperView(_View):
    # Why a view of its own: JUDGE.md 3.4 says a helper is handed to the file that imports it the way an allowed module is: public names only, never a module,
    # no attribute writes. The values are the helper's own, not copies: they belong to this copy of the part, which the importer is, and no other copy sees them.
    # The real module is held weakly, so a restart that drops the part's modules drops the helper too.
    def __getattr__(self, name):
        info = _INFO.get(self)
        if info is None:
            raise AttributeError(name)
        qual, ref, _ctx = info
        module = ref()
        # an underscore name or one that is not an identifier ($guard) is the harness's own: __builtins__, __dict__, the guard
        if module is None or name.startswith('_') or not name.isidentifier():
            raise AttributeError("module '" + qual + "' has no attribute '" + name + "'")
        value = module.__dict__.get(name, module)
        if value is module or isinstance(value, types.ModuleType):
            # a name the helper does not have, or a module it imported (json, katta): a view never shows a module
            raise AttributeError("module '" + qual + "' has no attribute '" + name + "'")
        return value

    def __dir__(self):
        info = _INFO.get(self)
        module = info[1]() if info else None
        if module is None:
            return []
        return sorted(k for k, v in module.__dict__.items() if not k.startswith('_') and k.isidentifier() and not isinstance(v, types.ModuleType))


def helper_view(ctx, name, module):
    # the view of a helper file that was just loaded, kept in the copy's own table so every later import of it is the same view
    v = _HelperView(VIEW_NAME_PREFIX + '.' + name)
    _INFO[v] = (name, weakref.ref(module), ctx)
    ctx.helpers[name] = v
    return v


# the names the harness supplies itself for a module (the clock, the seeded random, ids, the SDK), instead of the real ones
def _special_names(qual):
    return SPECIAL.get(qual, {})


# what dir() and `import *` show: public names that are not hidden, not modules, plus the harness's own
def _public_names(qual, real):
    special = _special_names(qual)
    names = set(special)
    if real is not None:
        hidden = HIDDEN.get(qual, ())
        for n in dir(real):
            if n.startswith('_') or n in hidden or n in special:
                continue
            if isinstance(getattr(real, n, None), types.ModuleType):
                continue
            names.add(n)
    return sorted(names)


# looks a name up for a view: the harness's own first, then the real module's, refusing hidden names and modules; a value is wrapped so no shared one can be changed
def _resolve(qual, real, ctx, name):
    special = SPECIAL.get(qual)
    if special is not None and name in special:
        return special[name](ctx)
    if real is None or name in HIDDEN.get(qual, ()):
        raise AttributeError("module '" + qual + "' has no attribute '" + name + "'")
    value = getattr(real, name)  # AttributeError passes through
    if isinstance(value, types.ModuleType):
        # JUDGE.md 5.1: a view never shows a module (dataclasses.sys, random._os)
        raise AttributeError("module '" + qual + "' has no attribute '" + name + "'")
    return _wrap(ctx, qual, name, value)


# ---- writes to shared objects (JUDGE.md 5.1: "writing to an imported class") ----
# Why: the compile rule only sees `Counter.store = {}` written with the imported name itself. The same write through an
# alias (`C = Counter; C.store = {}`), through `type(e)` of a caught library exception, or on a library function or
# singleton would change an object that every service copy, every restart and every later scenario shares, so state
# would survive where a restart must clear it. The compiler turns every attribute store and delete in reader code
# into `guard(target).name = value`, and guard refuses a target that is a library class or function or a shared
# singleton. Why the library classes stay the real ones (no per-copy subclass of them): with the guard in place a
# subclass would add nothing to safety, and `Counter('ab') + Counter('b')` (which builds the real Counter inside
# the library) would then fail `isinstance(c, Counter)` and `type(c) is Counter` for the reader.
_SHARED_IDS = set()  # ids of non-class values that views hand out as they are (re.IGNORECASE, dataclasses.MISSING, ...)
_IMMUTABLE = (int, float, complex, str, bytes, bool, type(None), tuple, frozenset, range)


# called as `$guard(x)` before every attribute write or delete in reader code (see _krt._StoreGuard): returns x if it is the reader's own, else refuses
def guard(obj):
    if isinstance(obj, (type, types.FunctionType)):
        # a class or function that a reader file defined has the module name of that file ("user.c0.svc")
        if obj.__module__.startswith(MODULE_PREFIX):
            return obj
        raise TypeError('cannot change ' + getattr(obj, '__qualname__', 'a library object') + ': it is shared by every copy and survives a restart')
    if id(obj) in _SHARED_IDS:
        raise TypeError('cannot change a shared library object')
    # Why an allow-list of types and not only the id list: a library object reached through a class attribute (an enum
    # member such as re.RegexFlag.IGNORECASE, which has a __dict__) never passes through _wrap, so its id is not in
    # _SHARED_IDS, and `m.note = 7` would persist across restart_services and across scenarios. A reader may therefore set
    # attributes only on instances of classes it owns: its own classes (a subclass of a library class included), the SDK's
    # records (their writes go into the record, not onto the object) and exceptions (raised anew each time, never held by a class).
    t = type(obj)
    if t.__module__.startswith(MODULE_PREFIX) or isinstance(obj, (_ksdk.Record, BaseException)):
        return obj
    # Why an object with no __dict__ passes: it has nowhere to keep a new attribute, so the write fails by itself with
    # the AttributeError the SDK objects (slots only, JUDGE.md 5.1) are tested for, and nothing is shared.
    if not hasattr(obj, '__dict__'):
        return obj
    raise TypeError('cannot change a ' + t.__name__ + ': it belongs to the library and is shared by every copy and scenario')


# what a view hands out: classes as they are (guard refuses writes to them), shared containers as copies, and any other shared object is remembered so guard can refuse it
def _wrap(ctx, qual, name, value):
    if isinstance(value, type):
        return value  # the real class: guard() refuses writes to it, see above
    if type(value) in (list, dict, set):
        # JUDGE.md 5.1: public module-level lists, dicts and sets are given as copies
        return _copy.copy(value)
    # exact types: re.IGNORECASE is an int by inheritance but has a __dict__ that every copy would share
    if type(value) not in _IMMUTABLE and not isinstance(value, (types.FunctionType, types.BuiltinFunctionType)):
        _SHARED_IDS.add(id(value))
    return value


# ---- determinism of default hash and repr (JUDGE.md 6) ----
# Why: object.__hash__ and object.__repr__ show a memory address, which differs between runs. A class written in a
# reader file that does not define its own gets a hash and a repr from a counter, so iterating a set of reader objects
# gives the same order in the browser and on the server. It is done when the class is created (see _build_class), so
# a class made inside a function at run time gets it as well as one made at import.

_ord_counter = 0
_ords = {}


def reset_ordinals():
    # Why: the numbers in a repr or a hash restart with every scenario and submission, so a set of objects iterates alike every time
    global _ord_counter
    _ords.clear()
    _ord_counter = 0


def _ordinal(obj):
    # Why a counter in first-use order: it is the same in every run, unlike an address, and it is numbered when first needed so
    # objects that are never hashed or printed cost nothing
    global _ord_counter
    k = id(obj)
    e = _ords.get(k)
    if e is not None and e[0]() is obj:
        return e[1]
    _ord_counter += 1
    try:
        ref = weakref.ref(obj)
    except TypeError:
        ref = (lambda o=obj: o)
    _ords[k] = (ref, _ord_counter)
    return _ord_counter


def _det_hash(self):
    # Why a multiplied counter: consecutive small ints would put objects in a set in creation order; spreading them keeps a set's order like a real hash's, but the same every run
    return (_ordinal(self) * 2654435761) & 0x7FFFFFFFFFFFFFFF


def _det_repr(self):
    # Why the counter and not the address: an address differs between the browser and the server
    return '<' + type(self).__qualname__ + ' object #' + str(_ordinal(self)) + '>'


def patch_class(cls):
    # Why only a class of a reader file: a metaclass can hand back any class, and a library class must never be changed.
    # Why only when the hash or repr is still object's: a class that defines its own, or an __eq__ (which makes its
    # __hash__ None), keeps what it defined.
    module = getattr(cls, '__module__', None)
    if not isinstance(cls, type) or not isinstance(module, str) or not module.startswith(MODULE_PREFIX) or not _heap_type(cls):
        return
    try:
        if cls.__hash__ is object.__hash__:
            type.__setattr__(cls, '__hash__', _det_hash)
        if cls.__repr__ is object.__repr__:
            type.__setattr__(cls, '__repr__', _det_repr)
    except (TypeError, AttributeError):
        pass


def _unpatch_class(cls):
    # Why: dataclass() looks in the class's own dict to see whether the reader wrote a __hash__ or __repr__; it must find
    # none of ours there, or an `eq=True` dataclass would keep an identity hash and no field repr
    for name, ours in (('__hash__', _det_hash), ('__repr__', _det_repr)):
        if cls.__dict__.get(name) is ours:
            type.__delattr__(cls, name)


_real_build_class = builtins.__build_class__


def _build_class(func, name, *bases, **kwargs):
    # Why wrapped: the compiler cannot see a `class` statement that runs later, inside a function, so the patch is done by
    # the one function every class statement of reader code goes through (its builtins are the restricted ones below)
    cls = _real_build_class(func, name, *bases, **kwargs)
    patch_class(cls)
    return cls


# ---- datetime: the virtual clock (JUDGE.md 4) ----
# Why every value a reader can get is the subclass: the real C classes' now(), today() and utcnow() read the host clock,
# and a classmethod is reachable from any instance (`datetime.min.now()`, `dt.date().today()`). So min, max, date(),
# arithmetic and the rest all return the subclass, and the only ways to name a base class are closed: `super(a, b)`
# with arguments and `.mro()` are Compile Errors (_kcheck), and `type(x)` of any value a reader can get is the subclass.

_EPOCH = _dt.datetime(1970, 1, 1)
_UTC = _dt.timezone.utc


# a datetime value of the virtual clock, from a timestamp or from now
def _clock_datetime(t=None):
    # Why UTC arithmetic: the browser and the server may have different local time zones, so nothing here reads one
    if t is None:
        t = _ksdk.now()
    return _EPOCH + _dt.timedelta(seconds=t)


# the date class of the virtual clock: today() is the harness's day, never the host's
class date(_dt.date):
    __slots__ = ()

    @classmethod
    def today(cls):
        b = _clock_datetime()
        return cls(b.year, b.month, b.day)

    @classmethod
    def fromtimestamp(cls, t):
        b = _clock_datetime(t)
        return cls(b.year, b.month, b.day)


# the datetime class of the virtual clock: every way to get "now" reads the engine's time
class datetime(_dt.datetime, date):
    __slots__ = ()

    @classmethod
    def now(cls, tz=None):
        return cls.fromtimestamp(_ksdk.now(), tz)

    @classmethod
    def utcnow(cls):
        return cls.fromtimestamp(_ksdk.now())

    @classmethod
    def today(cls):
        return cls.fromtimestamp(_ksdk.now())

    @classmethod
    def fromtimestamp(cls, t, tz=None):
        b = _clock_datetime(t)
        r = cls(b.year, b.month, b.day, b.hour, b.minute, b.second, b.microsecond)
        if tz is None:
            return r
        return r.replace(tzinfo=_UTC).astimezone(tz)

    @classmethod
    def utcfromtimestamp(cls, t):
        return cls.fromtimestamp(t)

    def date(self):
        # Why: the base method builds a base-class date, whose today() would be the real one
        return date(self.year, self.month, self.day)

    def timestamp(self):
        # Why: the base method turns a naive datetime into a timestamp with the host's local time zone, so the browser
        # and the server would disagree; here a naive datetime is UTC, like everything else in the clock
        if self.tzinfo is None:
            return (self - _EPOCH).total_seconds()
        return super().timestamp()

    def astimezone(self, tz=None):
        # Why: with no argument (or on a naive value) the base method converts to or from the host's local zone; UTC instead
        if tz is None:
            tz = _UTC
        if self.tzinfo is None:
            return self.replace(tzinfo=_UTC).astimezone(tz)
        return super().astimezone(tz)


# Why assigned after the classes: the base classes' min and max are instances of the base classes, and `date.min.today()`
# would be the real today(); these are instances of the subclasses
date.min = date(1, 1, 1)
date.max = date(9999, 12, 31)
datetime.min = datetime(1, 1, 1)
datetime.max = datetime(9999, 12, 31, 23, 59, 59, 999999)


# ---- random: seeded (JUDGE.md 4) ----

# the one random class: always seeded, never from the operating system
class Random(_random.Random):
    # Why seed is replaced: Random.__init__ calls self.seed(x), so every Random() made without a seed, and random.seed()
    # with no argument, use the fixed seed and never the operating system's randomness.
    def seed(self, a=None, version=2):
        if a is None:
            a = FIXED_SEED
        _random.Random.seed(self, a, version)

    def getstate(self):
        raise AttributeError("getstate is not available")

    def setstate(self, state):
        raise AttributeError("setstate is not available")


class SystemRandom(Random):
    # Why it raises: it reads the operating system's real randomness (JUDGE.md 4)
    def __init__(self, *args, **kwargs):
        raise RuntimeError("SystemRandom reads real randomness and is not available")


# the module-level functions of random, each bound to the calling copy's own generator
_RANDOM_FUNCTIONS = ('random', 'uniform', 'triangular', 'randint', 'choice', 'randrange', 'sample', 'shuffle', 'choices', 'normalvariate', 'lognormvariate', 'expovariate', 'vonmisesvariate', 'gammavariate', 'gauss', 'betavariate', 'paretovariate', 'weibullvariate', 'getrandbits', 'randbytes', 'binomialvariate')


# builds the replacements for the random module's names: functions of this copy's generator, and the two classes above
def _random_special():
    table = {n: (lambda ctx, n=n: getattr(ctx.rng(), n)) for n in _RANDOM_FUNCTIONS if hasattr(_random.Random, n)}
    table['seed'] = lambda ctx: ctx.rng().seed
    table['Random'] = lambda ctx: Random
    table['SystemRandom'] = lambda ctx: SystemRandom
    return table


# ---- uuid: ids come from new_id (JUDGE.md 4) ----

# a UUID made from the engine's id, so it is the same in every run
def _make_uuid(version):
    h = hashlib.sha256(_ksdk.new_id().encode()).digest()[:16]
    return _uuid.UUID(bytes=h, version=version)


def _uuid8(a=None, b=None, c=None):
    # Why: uuid8 fills the parts it is not given from os.urandom; the parts come from the id generator instead. Parts the
    # reader gives are used as given, and a call that gives all three is the real function (it is already deterministic).
    h = int.from_bytes(hashlib.sha256(_ksdk.new_id().encode()).digest()[:16], 'big')
    a = (h >> 80) & ((1 << 48) - 1) if a is None else a
    b = (h >> 68) & ((1 << 12) - 1) if b is None else b
    c = h & ((1 << 62) - 1) if c is None else c
    return _uuid.uuid8(a, b, c)


# ---- forward references: no string a reader supplies is ever evaluated as code ----
# Why: typing.get_args(typing.List["code"]) hands a reader the ForwardRef that typing built from its string, and
# ForwardRef.evaluate() runs that string with the real builtins.
# Hiding names cannot close this (the object comes out of an allowed function), so the evaluating methods themselves
# are replaced. The allowed modules never evaluate forward references (get_type_hints is hidden), so nothing else needs them.
# replaces ForwardRef.evaluate: a string a reader supplies is never run as code
def _no_forward_eval(self, *args, **kwargs):
    raise TypeError('evaluating a string annotation is not available')


import annotationlib as _annotationlib  # noqa: E402

for _name in ('evaluate', '_evaluate'):
    if hasattr(_annotationlib.ForwardRef, _name):
        setattr(_annotationlib.ForwardRef, _name, _no_forward_eval)


# ---- abstract base classes: register() ----
# Why: Mapping.register(int) would make isinstance(1, Mapping) true for every copy, after every restart and in every
# later scenario, because the abstract bases stay the real classes (isinstance has to work against the real registry).
# Only a class the reader's own file defined may be registered; the library registered its own classes at import.
import abc as _abc  # noqa: E402

# the library's register, kept for the one case that is allowed (the reader's own classes)
_real_register = _abc.ABCMeta.register


def _register(cls, subclass):
    if not (isinstance(subclass, type) and subclass.__module__.startswith(MODULE_PREFIX)):
        raise TypeError('only a class defined in your own files can be registered')
    return _real_register(cls, subclass)


_abc.ABCMeta.register = _register


# ---- caches inside the library ----
# Why: typing and re keep global caches keyed by what the reader passes in, and a key that compares equal but is a
# different object would bring back an earlier copy's value; they are emptied whenever a world or a service starts anew.
# called at every new scenario and restart (see _krt)
def reset_library_caches():
    for clear in list(getattr(typing, '_cleanups', ())):
        clear()
    re.purge()


# ---- functools: update_wrapper may not copy attributes by name ----

# functools.update_wrapper through the guard, so it cannot write to a library object
def _update_wrapper(wrapper, wrapped):
    return functools.update_wrapper(guard(wrapper), wrapped)


# the guarded form of functools.wraps
def _wraps(wrapped):
    # not functools.wraps(wrapped): its decorator would write to any callable it is given, a library class included
    return lambda wrapper: _update_wrapper(wrapper, wrapped)


# ---- decorators that write to the class they are given ----
# Why: `dataclasses.dataclass(Mapping)` or `typing.final(Mapping)` would set attributes on a shared library class
# through the library, past the store guard above, so each is given the guard on whatever it is asked to decorate.

# runs a library class decorator with the harness's hash and repr taken off the class for the call and put back after
def _run_decorator(fn, args, kwargs):
    # Why the classes lose our hash and repr for the call: dataclass() reads the class's own dict to decide whether the
    # reader wrote a __hash__ or __repr__ (see _unpatch_class). Why they get them back after, and the result too: with
    # slots=True the decorator returns a different class that is a copy of the first one's dict.
    targets = [a for a in args if isinstance(a, type)]
    for t in targets:
        _unpatch_class(t)
    try:
        result = fn(*args, **kwargs)
    finally:
        for t in targets:
            patch_class(t)
    if isinstance(result, type):
        patch_class(result)
    return result


# wraps a library decorator so every class or function it is given passes the guard first, whether it is given now or later
def _guarded(real):
    def apply(*args, **kwargs):
        # Why every argument and not only the first: `total_ordering(cls=Mapping)` names the class by keyword
        for a in args:
            guard(a)
        for v in kwargs.values():
            guard(v)
        # the class is given now (`@dataclass`, `dataclass(cls)`, `total_ordering(cls=C)`) or comes later (`@dataclass(eq=True)`,
        # `dataclass(None, eq=True)`): None as the first argument is how dataclass spells "later"
        now = (bool(args) and args[0] is not None) or any(isinstance(v, (type, types.FunctionType)) for v in kwargs.values())
        if now:
            return _run_decorator(real, args, kwargs)
        inner = real(*args, **kwargs)
        if not callable(inner):
            return inner
        # Why the returned decorator is wrapped whatever it is: it is the library's own, unguarded one, and the reader
        # can apply it to any class (`dataclass(None, eq=True)(json.JSONDecodeError)` would change a shared class)
        return lambda obj: _run_decorator(inner, (guard(obj),), {})
    apply.__name__ = getattr(real, '__name__', 'decorator')
    apply.__doc__ = getattr(real, '__doc__', None)
    return apply


# the library decorators that write to the class they are given, by module
_GUARDED_DECORATORS = {
    'dataclasses': ('dataclass',),
    'functools': ('total_ordering',),
    'typing': ('final', 'runtime_checkable', 'no_type_check'),
    'enum': ('unique',),
}


# the guarded form of each decorator above, as the names a view supplies
def _guarded_specials():
    out = {}
    for qual, names in _GUARDED_DECORATORS.items():
        mod = sys.modules[qual]
        out[qual] = {n: (lambda ctx, f=_guarded(getattr(mod, n)): f) for n in names}
    return out


# ---- the harness's own modules ----

# the names of the SDK a reader may import from katta
def _katta_special():
    names = ('call', 'db', 'cache', 'publish', 'on', 'external', 'new_id', 'now', 'log', 'UserError', 'HTTPException', 'app', 'Every', 'Cache', 'Topic', 'Table', 'key', 'index', 'unique', 'Record', 'RemoteError', 'DuplicateKeyError', 'ExternalError', 'ExternalTimeout', 'KattaError', 'Unavailable', 'Timeout')
    return {n: (lambda ctx, n=n: getattr(_ksdk, n)) for n in names}


CONTRACT_TYPES = {}  # name -> record class, filled by _krt when a submission begins


# the names each view supplies itself: the clock, the random generator, ids, guarded decorators, the SDK and the problem's record types
SPECIAL = {
    'datetime': {
        'datetime': lambda ctx: datetime, 'date': lambda ctx: date,
        'time': lambda ctx: _dt.time, 'timedelta': lambda ctx: _dt.timedelta, 'timezone': lambda ctx: _dt.timezone,
        'tzinfo': lambda ctx: _dt.tzinfo, 'MINYEAR': lambda ctx: _dt.MINYEAR, 'MAXYEAR': lambda ctx: _dt.MAXYEAR, 'UTC': lambda ctx: _dt.UTC,
    },
    'random': _random_special(),
    # Why every time- or random-based generator is replaced: uuid1 and uuid6 read the clock, uuid7 the clock and urandom,
    # uuid4 and uuid8 urandom (JUDGE.md 4: ids come from new_id). uuid3 and uuid5 hash a name, so they stay the real ones.
    'uuid': {'uuid1': lambda ctx: (lambda *a, **k: _make_uuid(1)), 'uuid4': lambda ctx: (lambda: _make_uuid(4)), 'getnode': lambda ctx: (lambda: 0x6b6174746100),
             'uuid6': lambda ctx: (lambda *a, **k: _make_uuid(6)), 'uuid7': lambda ctx: (lambda: _make_uuid(7)), 'uuid8': lambda ctx: _uuid8},
    'functools': {'update_wrapper': lambda ctx: _update_wrapper, 'wraps': lambda ctx: _wraps},
    'katta': _katta_special(),
}
for _qual, _names in _guarded_specials().items():
    SPECIAL.setdefault(_qual, {}).update(_names)


# x
class _ContractTable:
    # Why a lookup object, not a dict: the record types of the problem change with each submission; the view asks at
    # the moment of import
    def __contains__(self, name):
        return name in CONTRACT_TYPES

    def __getitem__(self, name):
        cls = CONTRACT_TYPES[name]
        return lambda ctx: cls

    def __iter__(self):
        return iter(CONTRACT_TYPES)

    def get(self, name, default=None):
        return self[name] if name in CONTRACT_TYPES else default


SPECIAL['contract'] = _ContractTable()


# ---- builtins ----

# JUDGE.md 5.1: these builtins do not exist for reader code. __import__ is replaced by the hook below, not removed.
# the builtins that reach the interpreter or the file system (JUDGE.md 5.1)
_BANNED_BUILTINS = frozenset(['getattr', 'setattr', 'delattr', 'vars', 'globals', 'locals', 'eval', 'exec', 'compile', '__import__', 'open', 'input', 'breakpoint', 'help', 'id', 'exit', 'quit', 'copyright', 'credits', 'license'])

# the kinds of object whose type() would let a reader rebuild a function or reach a frame
_FORBIDDEN_TYPES = (types.FunctionType, types.CodeType, types.FrameType, types.GeneratorType, types.CoroutineType, types.AsyncGeneratorType, types.MethodType, types.TracebackType, types.CellType)


# x
class _TypeMeta(type):
    # isinstance(x, type) and issubclass(C, type) must keep working although `type` is replaced
    def __instancecheck__(cls, inst):
        return isinstance(inst, type)

    def __subclasscheck__(cls, sub):
        return issubclass(sub, type)


class _SafeType(metaclass=_TypeMeta):
    # Why: JUDGE.md 5.1 "type takes one argument and refuses to return the type of a function, code object, frame,
    # generator, coroutine or method, so no function can be rebuilt from parts". The three-argument form (which builds
    # classes, and so metaclasses) is out too.
    def __new__(cls, *args):
        if len(args) != 1:
            raise TypeError("type() takes exactly one argument here")
        t = type(args[0])
        if t in _FORBIDDEN_TYPES:
            raise TypeError("type() of a " + t.__name__ + " is not available")
        # Why the wrapper again for `type` and every metaclass: type(int) is the real builtins.type, which would hand the
        # reader back the three-argument form (class creation) and type(f) for functions, both banned above. The wrapper
        # keeps `type(int) is type` and isinstance(C, type(C)) reading right (see _TypeMeta) without the escape.
        if issubclass(t, type):
            return _SafeType
        return t


def _print(*args, sep=' ', end='\n', file=None, flush=False):
    # Why print goes to log: there is no stdout for reader code; what it prints is shown in visible tests like log()
    _ksdk.log((sep or ' ').join(str(a) for a in args))


# the restricted builtins built once at import; each copy only adds its own __import__
_STATIC_BUILTINS = {k: v for k, v in builtins.__dict__.items() if k not in _BANNED_BUILTINS and not (k.startswith('__') and k != '__build_class__')}
_STATIC_BUILTINS['__build_class__'] = _build_class
_STATIC_BUILTINS['type'] = _SafeType
_STATIC_BUILTINS['print'] = _print


# the loader of a helper file, set by _krt (it owns the compiled files): (ctx, name) -> the helper's view; PART_NAMES: the names of the other parts
HELPER_LOADER = None
PART_NAMES = frozenset()


# the message of a refused import; a folder file is told what to write instead
def _refusal(ctx, name):
    # Why the part's name is told apart: a file in a folder that writes `import link_db` has reached for another part, and the way there is an arrow and a call (JUDGE.md 3.4)
    if ctx.folder is not None and isinstance(name, str):
        top = name.split('.')[0]
        if top in ctx.siblings:
            return "'" + top + "' is a file of this folder, so write it with one dot: from . import " + top
        if top in PART_NAMES:
            return _kcheck.import_refusal(ctx.part, top)
    return "import of '" + str(name) + "' is not allowed; the allowed modules are " + ', '.join(sorted(IMPORTABLE))


# the import rules of a folder (JUDGE.md 3.4): one dot names a file of the folder, nothing else is allowed
def _relative_import(ctx, name, fromlist, level):
    # JUDGE.md 3.4: one dot is this folder and nothing else. A flat file has no folder, so it gets the plain refusal; two dots reach another folder, so they are refused
    folder = ctx.folder
    if folder is None:
        raise ImportError("relative imports are not allowed")
    if level != 1 or not isinstance(name, str):
        target = (name or (fromlist[0] if fromlist else '')).split('.')[0] if isinstance(name, str) else ''
        raise ImportError(_kcheck.import_refusal(ctx.part, target) if target else ctx.part + " cannot import from outside its own folder. Draw an arrow and call it.")
    entries = [e for e in (fromlist or ()) if isinstance(e, str)]
    if '*' in entries:
        raise ImportError("import * is not allowed from a file of the folder: name what you import")
    if name:
        if '.' in name:
            raise ImportError("'" + name + "' is not the name of a file of this folder (folders inside folders are not allowed)")
        view = HELPER_LOADER(ctx, name)
        for entry in entries:
            try:
                getattr(view, entry)
            except AttributeError:
                raise ImportError("cannot import name '" + entry + "' from '." + name + "'") from None
        return view
    # `from . import codes, util`: the names are files, loaded now and set on a bare view of the folder, as an allowed submodule is
    if not entries:
        raise ImportError("write which file of the folder to import: from . import name")
    folder_view = ctx.helpers.get('.')
    if folder_view is None:
        folder_view = ctx.helpers['.'] = _View(VIEW_NAME_PREFIX + '.')
    for entry in entries:
        object.__setattr__(folder_view, entry, HELPER_LOADER(ctx, entry))
    return folder_view


# one import hook per copy, because the views it hands out belong to that copy's context
def _make_import(ctx):
    def hook(name, globals=None, locals=None, fromlist=(), level=0):
        # JUDGE.md 5.1 and 6.1: the import hook. Only the allowed modules, only as views, never relative.
        if level != 0:
            return _relative_import(ctx, name, fromlist, level)
        if not isinstance(name, str) or name not in IMPORTABLE:
            raise ImportError(_refusal(ctx, name))
        view = ctx.view(name)
        if fromlist:
            # Why every name is settled here: CPython's `from m import x` otherwise falls back to sys.modules for a name the
            # view refuses, and hands the reader the real submodule (`from json import decoder`, then decoder.re.enum.sys).
            # An allowed submodule (`from collections import abc`) is given as its view; any other name must be an
            # attribute the view shows, or the import fails.
            for entry in fromlist:
                if not isinstance(entry, str) or entry == '*':
                    continue
                sub = name + '.' + entry
                if sub in IMPORTABLE:
                    object.__setattr__(view, entry, ctx.view(sub))
                    continue
                try:
                    getattr(view, entry)
                except AttributeError:
                    raise ImportError("cannot import name '" + entry + "' from '" + name + "'") from None
            return view
        top, _, rest = name.partition('.')
        if not rest:
            return view
        topview = ctx.view(top)
        object.__setattr__(topview, rest, view)  # `import collections.abc` makes collections.abc reachable, and only then
        return topview
    return hook


# the builtins of one copy: the restricted set and its own import hook
def restricted_builtins(ctx):
    b = dict(_STATIC_BUILTINS)
    b['__import__'] = _make_import(ctx)
    return b


def reset_decimal_context():
    # JUDGE.md 5.1: the harness resets the shared decimal context at every load
    decimal.setcontext(decimal.Context())
