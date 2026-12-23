"""What the clouds' libraries share: keyword checking, management refusals, the one road to a part and reader
datetimes. Why its own file and not in __init__.py: the build check imports __init__.py for its messages and must load
no library code.
"""

import datetime as _dt
import inspect

from ..errors import ClientError, ReadTimeoutError
from . import CLOUD_NAMES, wrong_provider

_UTC_ZERO = _dt.datetime(1970, 1, 1, tzinfo=_dt.timezone.utc)


def options(names, transport):
    """Why a decorator with a list per method: an SDK that takes options as `**kwargs` would swallow a typo; here each
    method names the ones it has. `transport`: the names every method of that SDK accepts and nothing here reads."""
    keywords = names.split()
    allowed = frozenset(keywords) | frozenset(transport.split())

    # Why wrapped once at import: the signature is built one time, the call only checks names
    def wrap(fn):
        declared = [p for p in inspect.signature(fn).parameters.values() if p.kind != p.VAR_KEYWORD]
        seen = {p.name for p in declared}
        known = allowed | seen

        # Why: refuses a keyword the SDK does not have, which **kwargs would swallow
        def method(*args, **kwargs):
            for name in kwargs:
                if name not in known:
                    raise TypeError(f"{fn.__name__}() got an unexpected keyword argument {name!r}")
            return fn(*args, **kwargs)

        extra = [inspect.Parameter(n, inspect.Parameter.KEYWORD_ONLY, default=None) for n in keywords if n not in seen]
        method.__signature__ = inspect.Signature(declared + extra)
        method.__name__ = method.__qualname__ = fn.__name__
        return method

    return wrap


def management(cls, names, where):
    """Why every management operation exists and refuses: AttributeError would read as a typo, and the reader must
    learn where the same thing is set here."""
    for name in names.split():
        # Why: bound per name, so the traceback shows the method the reader called
        def refused(self, *args, _name=name, **kwargs):
            raise self._refuse(_name, where, args, kwargs)
        refused.__name__ = refused.__qualname__ = name
        setattr(cls, name, refused)


def epoch(moment):
    """A reader's datetime as seconds since 1970. Why naive means UTC: the SDKs send it so."""
    if moment is None:
        return None
    if not isinstance(moment, _dt.datetime):
        raise TypeError(f"expected a datetime, got {type(moment).__name__}")
    return ((moment if moment.tzinfo else moment.replace(tzinfo=_dt.timezone.utc)) - _UTC_ZERO).total_seconds()


def holding(attr):
    """Who holds `name` among a part's `attr` (buckets, tables, topics). Why one maker: clouds and services differ in
    the attribute only."""
    return lambda parts, name: [(n, name) for n, part in parts if name in getattr(part, attr)]


def road(world, provider, kind, noun, generic, holders, fail, translate, catch=(ClientError, ReadTimeoutError),
         check=None, nothing=None):
    """(find, parts, call), the one road from a cloud client to a part of `kind`: find which part holds a name, refuse
    another cloud's part, call it, and turn its errors into the SDK's.

    `holders(every part, name)` gives [(part, the name it holds)]; `fail(why, message)` makes the SDK's error for
    "duplicate", "provider", "nothing" or "other"; `translate(part's error)` the SDK's error for a failed call.

    Why closures returned instead of an object: nothing reachable from a client may lead to the world or a part.
    """
    every = world.parts_of_kind(kind)
    mine = [n for n, _ in every if world.provider_of(n) in (None, provider)]
    article, cloud = CLOUD_NAMES[provider].split(" ", 1)

    # Why the same rules as the generic clients, plus the provider: one name means one part
    def find(name):
        held = holders(every, name) if isinstance(name, str) else []
        found = [h for h in held if h[0] in mine]
        if len(found) > 1:
            raise fail("duplicate", f"{noun} {name!r} is declared in two parts "
                                    f"({', '.join(p for p, _ in found)}); rename one")
        if found:
            if check is not None:
                check(found[0], name)
            return found[0]
        if held:
            raise fail("provider", wrong_provider(provider, f"{noun} {name!r}", held[0][0],
                                                  world.provider_of(held[0][0]), generic))
        return None

    # Why for calls that name nothing (account facts, a search by tags): they go to the account
    def parts():
        if not mine:
            raise fail("nothing", nothing or f"there is no {cloud} part for {noun}s on the canvas")
        return tuple(mine)

    # Why args or kwargs as each part takes them from its generic client: the same bytes are metered
    def call(part, op, args=(), kwargs=None):
        # Why checked again here: the closure sits on the client, so the reader can call it with any part's name
        if part not in mine:
            raise fail("other", f"{part!r} is not {article} {cloud} {noun} part")
        try:
            return world.call_part(part, op, args, kwargs)
        except catch as err:
            raise translate(err) from None

    return find, parts, call
