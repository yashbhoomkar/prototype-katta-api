"""The builtins the reader's code sees: an allow-list, a custom import, guarded getattr and a captured print.

Why an allow-list (not "all builtins minus the dangerous ones"): a builtin nobody thought about (a new one in the
next Python version, or a Pyodide addition) is absent by default.
"""

import builtins as _real

from . import counted
from .astcheck import attr_refusal
from .errors import SandboxViolation
from .limits import Limits

# Why this list: everything an ordinary handler needs (types, iteration, math, sorting, errors), nothing that
# opens files, runs text as code, or inspects the interpreter.
_SAFE_NAMES = """
abs all any ascii bin bool bytearray bytes callable chr classmethod complex dict dir divmod enumerate filter float
format frozenset hash hex id int isinstance issubclass len list map max min next object oct ord pow property
range repr reversed round set slice sorted staticmethod str sum super tuple type zip
True False None Ellipsis NotImplemented
ArithmeticError AssertionError AttributeError BufferError EOFError Exception FloatingPointError ImportError
IndexError KeyError LookupError MemoryError ModuleNotFoundError NameError NotImplementedError OSError
OverflowError RecursionError ReferenceError RuntimeError StopIteration SyntaxError TypeError UnboundLocalError
UnicodeDecodeError UnicodeEncodeError UnicodeError ValueError ZeroDivisionError TimeoutError
ConnectionError ConnectionResetError ConnectionRefusedError ConnectionAbortedError BrokenPipeError
PermissionError FileNotFoundError
""".split()


def _guard_attribute_name(function_name, name):
    """Refuse a dunder or frame attribute asked for by string: `getattr(f, "__glo" + "bals__")` has no AST node."""
    if not isinstance(name, str):
        raise TypeError(f"{function_name}(): attribute name must be a string")
    reason = attr_refusal(name)
    if reason:
        raise SandboxViolation(f"{function_name}(obj, {name!r}) is not allowed: {reason}", rule="attribute")


def make_builtins(import_hook, log_sink):
    """The `__builtins__` dict for one world's modules."""
    table = {name: getattr(_real, name) for name in _SAFE_NAMES}

    # Why wrappers instead of the real ones: the static check cannot see the attribute name when it is built at
    # run time (`"__glo" + "bals__"`), so the guard must live in the function itself.
    def getattr_(obj, name, *default):
        _guard_attribute_name("getattr", name)
        return _real.getattr(obj, name, *default)

    def hasattr_(obj, name):
        _guard_attribute_name("hasattr", name)
        return _real.hasattr(obj, name)

    def setattr_(obj, name, value):
        _guard_attribute_name("setattr", name)
        return _real.setattr(obj, name, value)

    def delattr_(obj, name):
        _guard_attribute_name("delattr", name)
        return _real.delattr(obj, name)

    # Why a captured print: stdout is the host's, and unbounded output is a memory attack; lines go into the
    # request's trace, capped.
    def print_(*args, sep=" ", end="\n", file=None, flush=False):
        if file is not None:
            raise SandboxViolation("print(file=...) is not allowed: output goes to the request's log", rule="print")
        text = (sep.join(str(a) for a in args) + end).rstrip("\n")
        log_sink(text[:Limits.MAX_LOG_LINE_CHARS])

    table.update({
        "getattr": getattr_, "hasattr": hasattr_, "setattr": setattr_, "delattr": delattr_,
        "print": print_,
        # Why the counted `iter`: its two-argument form never ends on its own (see counted.py).
        "iter": counted.iter_,
        # Why these two dunder keys: the `import` and `class` statements look them up in the module's builtins.
        # The static check refuses the *names* `__import__` and `__build_class__` in source, so the reader cannot
        # call them by hand.
        "__import__": import_hook,
        "__build_class__": _real.__build_class__,
    })
    return table
