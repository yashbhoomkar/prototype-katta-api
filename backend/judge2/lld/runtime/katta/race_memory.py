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
override: every read and write goes through the built-in type's own function (`dict.items(d)`, `list.copy(l)`), types
are tested with `issubclass(type(obj), ...)` (an `isinstance` falls back to reading `obj.__class__`, which a reader
property can answer), an instance dict is read through the real `__dict__` slot, and slots through their member
descriptors. The one thing that cannot be done without the reader's code is putting a dict key or an OrderedDict key
back when its type is the reader's (or a subclass of a built-in): that needs its `__hash__` and maybe `__eq__`. Those
operations run under the request guard's budget (`guard`, from the race runner) and any error they raise, a limit
included, becomes a RaceMemoryError, so reader code can neither escape the limits there nor crash the runner (code
review of PR 155). Built-in keys (`str`, `int`, tuples of them, ...) need no guard: their hash and equality are C.
"""

import collections
import random
import types

from .sandbox import owned
from .sandbox.errors import RaceSignal, SandboxLimitError

_MISSING = object()

# Memory that does not lie in Python (a compiled program, katta/foreign/bridge.py): type -> (save(obj), restore(obj, saved)).
# Why a table others fill in: a world of Python code then never loads anything of theirs.
FOREIGN = {}

# Why a set of types that hold no references: most values are numbers and strings, and skipping them first keeps the
# walk proportional to the reader's containers, not to every value in them.
_ATOMIC = frozenset({int, float, complex, str, bytes, bool, type(None), range, type(Ellipsis), type(NotImplemented)})
# Why these key types: their `__hash__` and `__eq__` are C code nobody can override (a reader subclass of `str` is a
# different type and is not in the set), so putting such keys back into a dict runs no reader code at all.
_SAFE_KEY_TYPES = frozenset({int, float, complex, str, bytes, bool, type(None), range, type, types.FunctionType,
                             types.BuiltinFunctionType, types.ModuleType})
# Why the C base of random.Random: the Python-level getstate/setstate read `self.VERSION` and `self.gauss_next`,
# attribute lookups a reader subclass can answer; the C base reads the generator's state directly.
_C_RANDOM = random.Random.__bases__[0]


class RaceMemoryError(Exception):
    """The reader's own code failed (or hit a limit) while its memory was being saved or put back.

    Why an error of its own: run_race turns it into {ok: false, error}, so a key whose `__hash__` raises or loops ends
    the race with a message instead of escaping run_race or hanging it.
    """


def _safe_key(key):
    """True when hashing and comparing `key` runs no reader code. Why recursive: a tuple key hashes its items."""
    kind = type(key)
    if kind in _SAFE_KEY_TYPES:
        return True
    if kind is tuple or kind is frozenset:
        return all(_safe_key(k) for k in (tuple.__iter__(key) if kind is tuple else frozenset.__iter__(key)))
    return False


def instance_dict(obj):
    """`obj`'s attribute dict, or None. Why through the `__dict__` getset descriptor found in the class dicts: plain
    `obj.__dict__` or `object.__getattribute__(obj, "__dict__")` would run a reader `__dict__` property or
    `__getattribute__`; a descriptor of another kind under that name is skipped, never called."""
    for klass in type(obj).__mro__:
        found = klass.__dict__.get("__dict__")
        if type(found) is types.GetSetDescriptorType:
            try:
                return found.__get__(obj, type(obj))
            except (AttributeError, TypeError):
                return None
    return None


def slot_descriptors(cls):
    """The member descriptor of every slot of `cls` and its bases. Why the descriptors, found by their type in the
    class dicts: they read and write a slot without the class's own __getattribute__ or __setattr__, and looking at
    `__slots__` itself would iterate a value the reader chose (and could make iterate its own code)."""
    out = []
    for klass in cls.__mro__:
        for value in klass.__dict__.values():
            # Why `__objclass__ is klass`: a member descriptor copied from another class into this one's body
            # describes the other class's layout, and using it here would fail or read the wrong memory.
            if type(value) is types.MemberDescriptorType and value.__objclass__ is klass:
                out.append(value)
    return out


# ---- restorers: each puts one object's own contents back, through the built-in type's functions ------------------

def _unchanged(obj, saved):
    """True when the dict holds exactly the saved (key, value) pairs, same objects, same order.

    Why check first: most dicts a paused attempt reaches are not changed, and a skipped refill also runs no reader
    `__hash__` for a dict whose keys are the reader's. Reading the pairs through `dict.items` hashes nothing."""
    return dict.__len__(obj) == len(saved) and all(
        k is sk and v is sv for (k, v), (sk, sv) in zip(dict.items(obj), saved))


# Why a pair list and not a dict copy: building a dict hashes every key again (and compares keys whose hashes match),
# which runs a reader key's `__hash__` and `__eq__`; a list of the stored pairs is read straight from the dict's table.
def _save_dict(obj):
    items = list(dict.items(obj))
    return items, all(_safe_key(k) for k, _ in items)


# Why: dicts (module globals and instance dicts among them) are refilled, not replaced, so holders keep them.
def _refill_dict(obj, items):
    dict.clear(obj)
    dict.update(obj, items)


# Why OrderedDict apart: it keeps its own order beside the dict, and only its own functions keep the two in step
# (they hash every key, which is why an OrderedDict with reader keys is saved and refilled under the guard).
def _refill_ordered(obj, saved):
    collections.OrderedDict.clear(obj)
    for key, value in saved:
        collections.OrderedDict.__setitem__(obj, key, value)


# Why slice assignment: it refills the same list in one step.
def _restore_list(obj, saved):
    list.__setitem__(obj, slice(None), saved)


# Why: sets are refilled in place, like dicts. No reader code runs: refilling an empty set from a set reuses the
# stored hashes and never compares two members.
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


# Why: a `random.Random(seed)` the reader made is memory too; its draws must not be used up by a paused attempt. (The
# C state only: `gauss_next` lives in the instance dict, which is saved like any other.)
def _restore_random(obj, saved):
    _C_RANDOM.setstate(obj, saved)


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


class MemorySnapshot:
    """The reader's memory as it is now; `restore()` puts it back.

    Why `exclude`: the world's own random streams are reachable from a reader global (`from random import random`
    binds a method of one); their state is the race runner's business (it saves and sets it per call), not memory.
    Why `guard`: `guard(fn)` runs `fn()` under the request guard's limits with part calls refused (the race runner
    passes one); the few steps that need the reader's `__hash__`/`__eq__` (see the module text) run through it.
    """

    def __init__(self, sandbox, exclude=(), guard=None):
        self._sandbox = sandbox
        self._guard = guard or sandbox.run_guarded
        self._modules = sandbox.loaded_modules()
        self._reader_files = sandbox.reader_files()
        self._module_ids = {id(m) for m in self._modules.values()}
        # Why one `seen` for the snapshot's life: add_loaded walks again later, and an object already saved must
        # keep its first record (taken before the attempt changed it).
        self._seen = {id(o) for o in exclude}
        self._saved = []
        # Why keep every visited object: ids are only unique while the objects live, and the walk keys on ids.
        self._kept = []
        # Why: an error add_loaded met inside an import (see there); None while all is well.
        self.failed = None
        self._walk(list(self._modules.values()))

    def add_table(self, modules):
        """Save one copy's modules, unless this snapshot already has them (their first record is the one kept)."""
        modules = [m for m in modules if id(m) not in self._module_ids]
        if not modules:
            return
        self._module_ids.update(id(m) for m in modules)
        try:
            self._walk(modules)
        except RaceMemoryError as err:
            # Why kept, not raised: the copy is being entered from inside the racing request (as add_loaded)
            self.failed = err

    def add_loaded(self):
        """Save the modules imported since the snapshot was taken, as they are now, and keep them on restore.

        Why (code review of PR 155): a module first imported by an attempt that is then paused stays imported. Its
        import-time code (which may call parts; the world sends those calls past the race hook) must run once, as in
        a real process, not again in the replay. Its memory is saved as it is right after the import, so a restore
        puts it back to that, as if it had been imported before the attempt began. Known gap: changes the import made
        to modules saved earlier are undone with the rest of the attempt.
        """
        new = {n: m for n, m in self._sandbox.loaded_modules().items() if n not in self._modules}
        if not new:
            return
        self._modules.update(new)
        self._module_ids.update(id(m) for m in new.values())
        try:
            self._walk(list(new.values()))
        except RaceMemoryError as err:
            # Why kept, not raised: this runs inside the reader's import, where the error would become the
            # request's own error; the race runner reads `failed` after the attempt and ends the race with it.
            self.failed = err

    def restore(self):
        """Refill every recorded object with its recorded contents, and forget modules imported since."""
        for restorer, obj, saved in self._saved:
            restorer(obj, saved)
        self._sandbox.unload_except(self._modules)

    # Why one wrapper: reader code may raise anything, hit a limit or try a part call (refused by the race runner
    # with a RaceSignal); all of it ends the race with one clear error, never a crash or a hang of run_race.
    def _guarded(self, what, fn):
        try:
            return self._guard(fn)
        except (KeyboardInterrupt, SystemExit, GeneratorExit):
            raise
        except BaseException as err:  # noqa: BLE001 - see above; the reader's error is described, not re-raised
            # Why only the class name of a reader error: str() of it would run the reader's __str__ outside every
            # limit. The runtime's own limits and signals (the reader cannot subclass them) keep their message.
            trusted = issubclass(type(err), (RaceSignal, SandboxLimitError))
            detail = f"{type(err).__name__}: {err}" if trusted else type(err).__name__
            raise RaceMemoryError(f"the race runner could not {what}: your code raised {detail} there "
                                  "(a __hash__ or __eq__ of a dict key)") from None

    # Why a method (not a plain restorer): a dict with reader keys is refilled through the guard.
    def _restore_dict(self, obj, saved):
        items, safe = saved
        if _unchanged(obj, items):
            return
        if safe:
            _refill_dict(obj, items)
        else:
            self._guarded("put back a dict whose keys are your objects", lambda: _refill_dict(obj, items))

    # Why read the keys from the base dict first: the OrderedDict's own iteration hashes every key, so only keys
    # of built-in types are read without the guard.
    def _save_ordered(self, obj):
        safe = all(_safe_key(k) for k in dict.keys(obj))
        read = lambda: list(collections.OrderedDict.items(obj))  # noqa: E731
        return (read() if safe else self._guarded("save an OrderedDict whose keys are your objects", read)), safe

    # Why the guard again for reader keys: refilling an OrderedDict hashes every key.
    def _restore_ordered(self, obj, saved):
        items, safe = saved
        if safe:
            _refill_ordered(obj, items)
        else:
            self._guarded("put back an OrderedDict whose keys are your objects", lambda: _refill_ordered(obj, items))

    # Why an explicit stack: reader data can nest deeper than Python's recursion limit allows a recursive walk.
    def _walk(self, roots):
        seen = self._seen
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
        # Why `issubclass(type(obj), ...)` everywhere below: see the module text (no `__class__` lookups).
        kind = type(obj)
        if kind in FOREIGN:
            save, restore = FOREIGN[kind]
            self._save(restore, obj, save(obj))
            return children
        if issubclass(kind, types.ModuleType):
            if id(obj) in self._module_ids:
                module_dict = obj.__dict__
                saved = _save_dict(module_dict)
                self._save(self._restore_dict, module_dict, saved)
                children.extend(v for k, v in saved[0] if k != "__builtins__")
            return children
        if issubclass(kind, type):
            # Why `obj.__dict__` is safe here: the reader cannot make a metaclass (the guarded `type` refuses it), so
            # the lookup is type's own descriptor.
            if owned.is_reader_class(obj):
                saved = dict(obj.__dict__)
                self._save(_restore_class, obj, saved)
                children.extend(saved.values())
            return children
        if kind is types.FunctionType:
            if obj.__code__.co_filename in self._reader_files:
                children.extend(obj.__defaults__ or ())
                children.append(obj.__kwdefaults__)
                children.extend(obj.__closure__ or ())
                children.append(obj.__dict__)
            return children
        if kind is types.MethodType or kind is types.BuiltinMethodType:
            # Why a bound method's object: `append = ITEMS.append` keeps the list alive through the method alone.
            children.append(getattr(obj, "__self__", None))
            children.append(getattr(obj, "__func__", None))
            return children
        if kind is types.CellType:
            try:
                value = obj.cell_contents
            except ValueError:
                value = _MISSING
            self._save(_restore_cell, obj, value)
            if value is not _MISSING:
                children.append(value)
            return children
        # Containers: their contents are recorded whatever class they are (a reader subclass of dict is still a dict).
        if issubclass(kind, collections.OrderedDict):
            saved = self._save_ordered(obj)
            self._save(self._restore_ordered, obj, saved)
            children.extend(x for kv in saved[0] for x in kv)
        elif issubclass(kind, dict):
            saved = _save_dict(obj)
            self._save(self._restore_dict, obj, saved)
            children.extend(x for kv in saved[0] for x in kv)
        elif issubclass(kind, list):
            saved = list.copy(obj)
            self._save(_restore_list, obj, saved)
            children.extend(saved)
        elif issubclass(kind, set):
            saved = set.copy(obj)
            self._save(_restore_set, obj, saved)
            children.extend(saved)
        elif issubclass(kind, collections.deque):
            saved = list(collections.deque.__iter__(obj))
            self._save(_restore_deque, obj, saved)
            children.extend(saved)
        elif issubclass(kind, bytearray):
            # Why bytearray.copy first: bytes(obj) would call a reader subclass's __bytes__.
            self._save(_restore_bytearray, obj, bytes(bytearray.copy(obj)))
        elif issubclass(kind, tuple):
            children.extend(tuple.__iter__(obj))
        elif issubclass(kind, frozenset):
            children.extend(frozenset.__iter__(obj))
        elif issubclass(kind, random.Random):
            self._save(_restore_random, obj, _C_RANDOM.getstate(obj))
            # Why the instance dict too: `gauss_next` (and a subclass's own attributes) live there.
            children.append(instance_dict(obj))
        # Instances of the reader's own classes: their attributes, in the instance dict and in slots.
        if any(owned.is_reader_class(k) for k in kind.__mro__):
            attrs = instance_dict(obj)
            if attrs is not None:
                children.append(attrs)
            descriptors = slot_descriptors(kind)
            if descriptors:
                saved = []
                for descriptor in descriptors:
                    try:
                        value = descriptor.__get__(obj, kind)
                    except AttributeError:
                        value = _MISSING
                    saved.append((descriptor, value))
                    if value is not _MISSING:
                        children.append(value)
                self._save(_restore_slots, obj, saved)
        return children
