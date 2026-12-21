"""Endless iterators written in Python so the statement budget can see them.

Why this file exists: `sum(itertools.count())` or `list(iter(f, None))` is one statement that loops forever inside
C code; the line tracer sees no new line, so the time limit would never fire. These replacements are generators
written in Python, in a file the tracer counts (see guard.py), so every item they produce costs one statement.
Finite uses (`repeat(x, 3)`, `iter(obj)`) go to the fast built-in versions.
"""

import builtins as _real_builtins
import itertools as _itertools

_MISSING = object()


def count(start=0, step=1):
    # Why a generator: each resume runs a line the tracer counts.
    value = start
    while True:
        yield value
        value += step


def cycle(iterable):
    saved = []
    for item in iterable:
        saved.append(item)
        yield item
    while saved:
        for item in saved:
            yield item


def repeat(obj, times=None):
    if times is not None:
        return _itertools.repeat(obj, times)  # finite: C speed is fine
    return _repeat_forever(obj)


def _repeat_forever(obj):
    while True:
        yield obj


def _call_until(function, sentinel):
    while True:
        value = function()
        if value == sentinel:
            return
        yield value


def iter_(obj, sentinel=_MISSING):
    """The `iter` built-in; its two-argument form (call until a sentinel) never ends on its own."""
    if sentinel is _MISSING:
        return _real_builtins.iter(obj)
    if not callable(obj):
        raise TypeError("iter(v, w): v must be callable")
    return _call_until(obj, sentinel)
