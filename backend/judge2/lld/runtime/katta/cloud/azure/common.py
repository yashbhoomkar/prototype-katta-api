"""What Blob and Table share: match conditions, credentials, keyword checking, paging, refusals and the one road to
a part. Why its own file: both clients must treat these the same way, as the two real SDKs do (both sit on azure-core).
"""

import datetime as _dt
import enum
import inspect

from ...errors import ClientError, ReadTimeoutError
from .. import wrong_provider
from .errors import HttpResponseError, ResourceExistsError, error, translate

# Why accepted by every method: transport, retry and logging options of azure-core; nothing here they could change.
_TRANSPORT = ("timeout connection_timeout read_timeout retry_total retry_connect retry_read retry_status headers "
              "logging_enable logger raw_request_hook raw_response_hook client_request_id user_agent")
_UTC_ZERO = _dt.datetime(1970, 1, 1, tzinfo=_dt.timezone.utc)


class MatchConditions(enum.Enum):
    """azure.core.MatchConditions: how `etag` is meant."""

    Unconditionally = 1
    IfNotModified = 2
    IfModified = 3
    IfPresent = 4
    IfMissing = 5


class _Credential:
    """Why it takes anything and checks nothing: the sandbox has no secrets, and code from the docs must still build
    its client. `account_name` and `account_key` exist because the SAS samples read them from the credential."""

    __slots__ = ("account_name", "account_key", "signature")

    # Why any arguments: each real credential class has its own
    def __init__(self, *args, **kwargs):
        self.account_name = args[0] if args and isinstance(args[0], str) else "katta"
        self.account_key = args[1] if len(args) > 1 else "katta-simulated-key"
        self.signature = args[0] if args else ""


class DefaultAzureCredential(_Credential):
    """azure.identity's, the one the quickstarts use."""


class AzureNamedKeyCredential(_Credential):
    """azure.core.credentials'."""


class AzureSasCredential(_Credential):
    """azure.core.credentials'."""


# Why: the Event Grid samples build one
class AzureKeyCredential(_Credential):
    """azure.core.credentials', the one the Event Grid samples use."""


def options(names=""):
    """Why a decorator with a list per method: the SDK takes most options as `**kwargs`; here each method names the
    ones it has, so a typo is a TypeError on the reader's line and the signature shows what there is."""
    keywords = names.split()
    allowed = frozenset(keywords) | frozenset(_TRANSPORT.split())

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


def refusal(method, where, part, exists):
    """The error of a management call. Why ResourceExistsError for creating what the file declares: it does exist, and
    `create_container` inside `try ... except ResourceExistsError` is the commonest first line of copied code."""
    message = f"{method} is a management operation and is not run from code: {where.format(part=part or '<part>')}"
    if exists and method.startswith("create"):
        return error(409, "ResourceAlreadyExists", message, ResourceExistsError)
    return HttpResponseError(message)


def match_headers(etag, match_condition, names=("match_condition", "etag")):
    """(if_match, if_none_match) exactly as azure-storage-blob's _get_match_headers builds them, its ValueErrors
    included (a forgotten `etag` or `match_condition` must fail here as at work)."""
    condition, tag = names
    if match_condition in (MatchConditions.IfNotModified, MatchConditions.IfModified):
        if not etag:
            raise ValueError(f"'{condition}' specified without '{tag}'.")
        return (etag, None) if match_condition == MatchConditions.IfNotModified else (None, etag)
    if match_condition == MatchConditions.IfPresent:
        return "*", None
    if match_condition == MatchConditions.IfMissing:
        return None, "*"
    if match_condition is None:
        if etag:
            raise ValueError(f"'{tag}' specified without '{condition}'.")
    elif match_condition != MatchConditions.Unconditionally:
        raise TypeError(f"Invalid match condition: {match_condition}")
    return None, None


def epoch(moment):
    """A reader's datetime as seconds since 1970. Why naive means UTC: the SDK sends it so."""
    if moment is None:
        return None
    if not isinstance(moment, _dt.datetime):
        raise TypeError(f"expected a datetime, got {type(moment).__name__}")
    return ((moment if moment.tzinfo else moment.replace(tzinfo=_dt.timezone.utc)) - _UTC_ZERO).total_seconds()


class ItemPaged:
    """azure.core.paging.ItemPaged: iterate items, or `by_page()`. Why lazy: a page is one call to the service, made
    only when the reader reaches it, so what the loop costs is what it costs at work."""

    __slots__ = ("_fetch", "_items")

    # Why a function of the token: every list operation differs only in how one page is fetched
    def __init__(self, fetch):
        self._fetch = fetch
        self._items = None

    # Why a fresh walk each time: iterating a paged result twice lists twice, as the SDK does
    def __iter__(self):
        for page in self.by_page():
            yield from page

    # Why `next(paged)`: the SDK's ItemPaged is its own iterator too
    def __next__(self):
        if self._items is None:
            self._items = iter(self)
        return next(self._items)

    # Why a token to start from: how a web handler hands "the next page" to its caller
    def by_page(self, continuation_token=None):
        return _Pages(self._fetch, continuation_token)


class _Pages:
    """The page iterator of `by_page()`; `continuation_token` is where the next page starts, None at the end."""

    __slots__ = ("_fetch", "continuation_token", "_done")

    # Why the token is public: the reader stores it between requests
    def __init__(self, fetch, token):
        self._fetch = fetch
        self.continuation_token = token
        self._done = False

    # Why: by_page() is iterated with for and next()
    def __iter__(self):
        return self

    # Why one fetch per page: each is a billed request
    def __next__(self):
        if self._done:
            raise StopIteration
        items, self.continuation_token = self._fetch(self.continuation_token)
        self._done = self.continuation_token is None
        return iter(items)


def gateway(world, provider, kind, holds, noun, generic):
    """The one road from an Azure client to a part of `kind`: find which part holds `name`, refuse another cloud's
    part, call it, and turn its errors into the SDK's.

    Why closures returned instead of an object: nothing reachable from a client may lead to the world or a part.
    """
    owners = {}
    for part_name, part in world.parts_of_kind(kind):
        for held in getattr(part, holds):
            owners.setdefault(held, []).append(part_name)
    mine = [n for n, _ in world.parts_of_kind(kind) if world.provider_of(n) in (None, provider)]

    # Why the same rules as the generic clients, plus the provider: one name means one part
    def find(name):
        held = owners.get(name, [])
        found = [p for p in held if p in mine]
        if len(found) == 1:
            return found[0]
        if found:
            raise error(400, "InvalidInput", f"{noun} {name!r} is declared in two parts ({', '.join(found)}); rename one")
        if held:
            raise HttpResponseError(wrong_provider(provider, f"{noun} {name!r}", held[0], world.provider_of(held[0]),
                                                   generic))
        return None

    # Why for calls that name no container or table (account facts, a search by tags): they go to the account
    def parts():
        if not mine:
            raise HttpResponseError("there is no Azure part for this call on the canvas")
        return tuple(mine)

    # Why args or kwargs as each part takes them from its generic client: the same bytes are metered
    def call(part, op, args=(), kwargs=None):
        # Why checked again here: the closure sits on the client, so the reader can call it with any part's name
        if part not in mine:
            raise HttpResponseError(f"{part!r} is not an Azure {noun} part")
        try:
            return world.call_part(part, op, args, kwargs)
        except (ClientError, ReadTimeoutError) as err:
            raise translate(err) from None

    return find, parts, call
