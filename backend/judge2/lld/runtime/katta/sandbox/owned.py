"""Which classes and modules the reader made, and the guarded attribute stores that enforce "change only your own".

Why this exists: classes of the allowed modules are shared objects in one long-lived Pyodide. `uuid.UUID.version =
property(lambda self: 99)` in one world made `uuid.uuid4().version` return 99 in the NEXT world (code review of PR
124), and the same holds for any pure-Python class the reader can reach, including through `type(obj)`. Refusing
dunder stores is not enough (`version` is an ordinary name). The rule is therefore positive: the reader may change
attributes of its own classes and of any instance, and nothing else.
"""

import operator
import types
import weakref

from .astcheck import attr_refusal
from .errors import SandboxViolation

# Why weak sets: a class or module the reader made must not be kept alive by this registry after its world is gone.
_reader_classes = weakref.WeakSet()
_reader_modules = weakref.WeakSet()


def mark_class(cls):
    """Record `cls` as made by the reader (class statements, and what the facades build on the reader's behalf)."""
    _reader_classes.add(cls)
    return cls


def mark_module(module):
    _reader_modules.add(module)
    return module


def is_reader_class(cls):
    return cls in _reader_classes


def require_reader_class(obj, what):
    """Refuse `obj` when it is a class the reader did not make (used by decorators that rewrite their argument)."""
    if isinstance(obj, type) and obj not in _reader_classes:
        raise SandboxViolation(f"{what} can only change classes you define, not {obj.__name__!r}", rule="class-mutation")
    return obj


def _check_target(obj, name, verb):
    reason = attr_refusal(name) if isinstance(name, str) else "the attribute name must be a string"
    if reason:
        raise SandboxViolation(f"{verb} {name!r} is not allowed: {reason}", rule="attribute")
    # Why `isinstance(obj, type)`: this is trusted code, so it sees the real `type`; it covers classes and metaclasses.
    if isinstance(obj, type) and obj not in _reader_classes:
        raise SandboxViolation(
            f"{verb} {name!r} on class {obj.__name__!r} is not allowed: you can change only classes you defined "
            "(a class from a library is shared with every other request)", rule="class-mutation")
    if isinstance(obj, types.ModuleType) and obj not in _reader_modules:
        raise SandboxViolation(
            f"{verb} {name!r} on a library module is not allowed: modules from the standard library are shared",
            rule="class-mutation")


# Why a table of in-place operators: `a.b += v` must call `operator.iadd` (so `list += ` stays in place), exactly as
# Python does, and a fixed table cannot be steered to another function by the name in the rewritten code.
_AUG_OPERATORS = {name: getattr(operator, name) for name in (
    "iadd", "isub", "imul", "itruediv", "ifloordiv", "imod", "ipow", "ilshift", "irshift", "ior", "iand", "ixor", "imatmul")}


def guarded_setattr(obj, name, value):
    """What `obj.name = value` and `setattr(obj, name, value)` call in the reader's code."""
    _check_target(obj, name, "setting")
    setattr(obj, name, value)


def guarded_delattr(obj, name):
    """What `del obj.name` and `delattr(obj, name)` call in the reader's code."""
    _check_target(obj, name, "deleting")
    delattr(obj, name)


def guarded_augattr(obj, name, op, value):
    """What `obj.name += value` (and the other augmented forms) call; `obj` is evaluated once, as in Python."""
    _check_target(obj, name, "changing")
    setattr(obj, name, _AUG_OPERATORS[op](getattr(obj, name), value))
