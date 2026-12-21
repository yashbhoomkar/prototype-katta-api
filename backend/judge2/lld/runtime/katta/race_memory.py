"""A snapshot of the reader's process memory that can be put back in place (race runner, plan phase L5).

Why it exists: the race runner (race.py) pauses a request by stopping it and later runs it again from the start. The
first, stopped attempt may already have changed memory the reader keeps between requests (a module-level dict, a
class attribute, a counter in a closure); the second attempt would then change it twice. So before every attempt the
runner takes a snapshot, and if the attempt is paused it puts every object back exactly as it was.

Why "in place": the reader's functions, default arguments and closures hold the very same list and dict objects, so
a snapshot that rebinds names to copies would leave those holders pointing at the changed originals. Each object
reached is therefore recorded with a shallow copy of its own contents and restored by refilling the same object.

What is reached, from each loaded reader module: plain containers (dict, list, set, deque, bytearray; tuples and
frozensets are walked through), instances and classes the reader made, the reader's functions (default arguments,
closure cells, function attributes), bound methods, and `random.Random` objects the reader made. Everything else is
left alone on purpose: the facades' modules, the katta clients and the world's own random streams belong to the
runtime, and walking into a client would walk into the world (every part's data). Known gap: other stateful library
objects (an iterator, a generator held in a global) are not rewound; the race runner then sees the replay make
different part calls and reports the schedule as diverged rather than guessing.

All of this is trusted code that runs outside the request guard, so it never calls a method a reader class could
override: every read and write goes through the built-in type's own function (`dict.items(d)`, `list.copy(l)`).
"""

import collections
import random
import types

from .sandbox import owned

_MISSING = object()

# Why a set of types that hold no references: most values are numbers and strings, and skipping them first keeps the
# walk proportional to the reader's containers, not to every value in them.
_ATOMIC = frozenset({int, float, complex, str, bytes, bool, type(None), range, type(Ellipsis), type(NotImplemented)})
# Why `__dict__` and `__weakref__` are skipped among slots: they are the instance dict and the weak-reference slot, not
# values the reader stored.
_SPECIAL_SLOTS = frozenset({"__dict__", "__weakref__"})


# ---- restorers: each puts one object's own contents back, through the built-in type's functions ------------------

# Why: dicts (module globals and instance dicts among them) are refilled, not replaced, so holders keep them.
def _restore_dict(obj, saved):
    dict.clear(obj)
    dict.update(obj, saved)


# Why OrderedDict apart: it keeps its own order beside the dict, and only its own functions keep the two in step.
def _restore_ordered(obj, saved):
    collections.OrderedDict.clear(obj)
    for key, value in saved:
        collections.OrderedDict.__setitem__(obj, key, value)


# Why slice assignment: it refills the same list in one step.
def _restore_list(obj, saved):
    list.__setitem__(obj, slice(None), saved)


# Why: sets are refilled in place, like dicts.
def _restore_set(obj, saved):
    set.clear(obj)
    set.update(obj, saved)


# Why: a deque keeps its maxlen; only its items come back.
def _restore_deque(obj, saved):
    collections.deque.clear(obj)
    collections.deque.extend(obj, saved)


# Why: a bytearray is the one mutable bytes type the reader can hold.
def _restore_bytearray(obj, saved):
    bytearray.__setitem__(obj, slice(None), saved)


# Why: a `random.Random(seed)` the reader made is memory too; its draws must not be used up by a paused attempt.
def _restore_random(obj, saved):
    random.Random.setstate(obj, saved)


# Why: a `nonlocal` counter lives in a closure cell, not in any dict.
def _restore_cell(cell, saved):
    if saved is _MISSING:
        try:
            del cell.cell_contents
        except ValueError:
            pass  # already empty
    else:
        cell.cell_contents = saved


# Why type.__setattr__ / __delattr__: a reader metaclass could override setattr on its classes.
def _restore_class(cls, saved):
    current = cls.__dict__
    for key in [k for k in current if k not in saved]:
        type.__delattr__(cls, key)
    for key, value in saved.items():
        if current.get(key, _MISSING) is not value:
            type.__setattr__(cls, key, value)


# Why: instances of a class with __slots__ keep their attributes in slots, not in an instance dict.
def _restore_slots(obj, saved):
    for descriptor, value in saved:
        if value is _MISSING:
            try:
                descriptor.__delete__(obj)
            except AttributeError:
                pass  # was unset and still is
        else:
            descriptor.__set__(obj, value)


def _slot_descriptors(cls):
    """(descriptor) for each named slot of `cls` and its bases. Why the descriptors: they read and write a slot
    without going through the class's own __getattribute__ or __setattr__."""
    out = []
    for klass in cls.__mro__:
        slots = klass.__dict__.get("__slots__")
        if slots is None:
            continue
        for name in ([slots] if isinstance(slots, str) else slots):
            if name in _SPECIAL_SLOTS:
                continue
            # Why the mangling: `__x` in a class body is stored as `_Class__x`.
            if name.startswith("__") and not name.endswith("__"):
                name = f"_{klass.__name__.lstrip('_')}{name}"
            descriptor = klass.__dict__.get(name)
            if descriptor is not None and hasattr(descriptor, "__set__"):
                out.append(descriptor)
    return out


class MemorySnapshot:
    """The reader's memory as it is now; `restore()` puts it back.

    Why `exclude`: the world's own random streams are reachable from a reader global (`from random import random`
    binds a method of one); their state is the race runner's business (it saves and sets it per call), not memory.
    """

    def __init__(self, sandbox, exclude=()):
        self._sandbox = sandbox
        self._modules = sandbox.loaded_modules()
        self._reader_files = sandbox.reader_files()
        self._module_ids = {id(m) for m in self._modules.values()}
        self._excluded = {id(o) for o in exclude}
        self._saved = []
        # Why keep every visited object: ids are only unique while the objects live, and the walk keys on ids.
        self._kept = []
        self._walk(list(self._modules.values()))

    def restore(self):
        """Refill every recorded object with its recorded contents, and forget modules imported since."""
        for restorer, obj, saved in self._saved:
            restorer(obj, saved)
        self._sandbox.unload_except(self._modules)

    # Why an explicit stack: reader data can nest deeper than Python's recursion limit allows a recursive walk.
    def _walk(self, roots):
        seen = self._excluded | set()
        stack = list(roots)
        while stack:
            obj = stack.pop()
            if type(obj) in _ATOMIC or id(obj) in seen:
                continue
            seen.add(id(obj))
            self._kept.append(obj)
            stack.extend(self._record(obj))

    def _save(self, restorer, obj, saved):
        self._saved.append((restorer, obj, saved))

    def _record(self, obj):
        """Record `obj`'s own contents when it is the reader's mutable memory; return what it refers to."""
        children = []
        if isinstance(obj, types.ModuleType):
            if id(obj) in self._module_ids:
                self._save(_restore_dict, obj.__dict__, dict(dict.items(obj.__dict__)))
                children.extend(v for k, v in dict.items(obj.__dict__) if k != "__builtins__")
            return children
        if isinstance(obj, type):
            if owned.is_reader_class(obj):
                saved = dict(obj.__dict__)
                self._save(_restore_class, obj, saved)
                children.extend(saved.values())
            return children
        if isinstance(obj, types.FunctionType):
            if obj.__code__.co_filename in self._reader_files:
                children.extend(obj.__defaults__ or ())
                children.append(obj.__kwdefaults__)
                children.extend(obj.__closure__ or ())
                children.append(obj.__dict__)
            return children
        if isinstance(obj, (types.MethodType, types.BuiltinMethodType)):
            # Why a bound method's object: `append = ITEMS.append` keeps the list alive through the method alone.
            children.append(getattr(obj, "__self__", None))
            children.append(getattr(obj, "__func__", None))
            return children
        if isinstance(obj, types.CellType):
            try:
                value = obj.cell_contents
            except ValueError:
                value = _MISSING
            self._save(_restore_cell, obj, value)
            if value is not _MISSING:
                children.append(value)
            return children
        # Containers: their contents are recorded whatever class they are (a reader subclass of dict is still a dict).
        if isinstance(obj, collections.OrderedDict):
            items = list(collections.OrderedDict.items(obj))
            self._save(_restore_ordered, obj, items)
            children.extend(x for kv in items for x in kv)
        elif isinstance(obj, dict):
            items = dict(dict.items(obj))
            self._save(_restore_dict, obj, items)
            children.extend(items.keys())
            children.extend(items.values())
        elif isinstance(obj, list):
            saved = list.copy(obj)
            self._save(_restore_list, obj, saved)
            children.extend(saved)
        elif isinstance(obj, set):
            saved = set.copy(obj)
            self._save(_restore_set, obj, saved)
            children.extend(saved)
        elif isinstance(obj, collections.deque):
            saved = list(collections.deque.__iter__(obj))
            self._save(_restore_deque, obj, saved)
            children.extend(saved)
        elif isinstance(obj, bytearray):
            self._save(_restore_bytearray, obj, bytes(obj))
        elif isinstance(obj, (tuple, frozenset)):
            children.extend(tuple.__iter__(obj) if isinstance(obj, tuple) else frozenset.__iter__(obj))
        elif isinstance(obj, random.Random):
            self._save(_restore_random, obj, random.Random.getstate(obj))
        # Instances of the reader's own classes: their attributes, in the instance dict and in slots.
        cls = type(obj)
        if any(owned.is_reader_class(k) for k in cls.__mro__):
            try:
                instance_dict = object.__getattribute__(obj, "__dict__")
            except AttributeError:
                instance_dict = None
            if instance_dict is not None:
                children.append(instance_dict)
            descriptors = _slot_descriptors(cls)
            if descriptors:
                saved = []
                for descriptor in descriptors:
                    try:
                        value = descriptor.__get__(obj, cls)
                    except AttributeError:
                        value = _MISSING
                    saved.append((descriptor, value))
                    if value is not _MISSING:
                        children.append(value)
                self._save(_restore_slots, obj, saved)
        return children
