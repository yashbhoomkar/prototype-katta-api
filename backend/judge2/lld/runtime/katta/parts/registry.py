"""Registry of part simulators: kind -> class (23-LLD-JUDGE-PLAN.md section 10, "O").

Why a registry: adding a kind (queue, key-value store, ...) means adding a file that registers itself; the world and
the request path never change and never test for a kind.
"""

_KINDS = {}


def register(kind, replaces=None):
    """Class decorator: make `cls` the simulator of `kind` (a capacity.yaml kind such as "sql-database").
    `replaces`: the registered class that `cls` extends and takes the place of."""
    # Why returns the class: the decorator must leave the class usable as written.
    def decorate(cls):
        # Why refuse a second class for a kind: two simulators for one kind would make the choice depend on import
        # order, which differs between the browser bundle and the server.
        # Why `replaces` must be what is registered now: a second replacement, or one imported before its base, is that
        # same dependence on import order
        if _KINDS.get(kind, cls) is not (replaces or cls) and _KINDS[kind] is not cls:
            raise ValueError(f"part kind {kind!r} is already registered")
        cls.kind = kind
        _KINDS[kind] = cls
        return cls
    return decorate


def part_class(kind):
    """The simulator class of `kind`; the error lists what exists, because a typo in a problem file is common."""
    try:
        return _KINDS[kind]
    except KeyError:
        raise ValueError(f"no simulator for part kind {kind!r}; known kinds: {', '.join(sorted(_KINDS))}") from None


# Why exposed: error messages and tests list what exists.
def kinds():
    return sorted(_KINDS)
