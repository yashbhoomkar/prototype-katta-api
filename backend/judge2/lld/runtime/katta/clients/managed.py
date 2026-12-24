"""What the clients of the managed services share: finding the part by its name and copying what the reader hands in."""

from ..parts.managed import refusal


def plain(value, op, what):
    """A copy of JSON data. Why: the part keeps it, and the reader may change theirs after the call."""
    if value is None or type(value) in (str, int, float, bool):
        return value
    if isinstance(value, dict) and all(isinstance(k, str) for k in value):
        return {k: plain(v, op, what) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [plain(v, op, what) for v in value]
    raise refusal("InvalidParameterValue", f"{what} must be text or JSON data, not {type(value).__name__}", op)


def text(value, op, what):
    if not isinstance(value, str) or not value:
        raise refusal("InvalidParameterValue", f"{what} must be a non-empty string", op)
    return value


def factory(world, kind, client_name, make):
    """`client_name("x")`: the client of the part of `kind` called x. Why eager: a name with no part is a wiring
    mistake, best shown on the reader's own line. `make(call)` builds the client; call(op, *args) reaches the part."""
    names = frozenset(n for n, _ in world.parts_of_kind(kind))

    def open_client(name):
        if name not in names:
            raise refusal("ResourceNotFoundException", f"there is no {kind.replace('-', ' ')} called {name!r} on "
                                                       "the canvas", client_name)
        return make(lambda op, *args: world.call_part(name, op, args))

    return open_client


class Reply(dict):
    """A reply read as `r["matches"]` or `r.matches`. Why: libraries with their own reply objects allow both."""

    def __getattr__(self, key):
        try:
            return self[key]
        except KeyError:
            raise AttributeError(key) from None
