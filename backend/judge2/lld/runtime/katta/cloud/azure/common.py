"""What Blob and Table share: match conditions, credentials, keyword checking, paging, refusals and the one road to
a part. Why its own file: both clients must treat these the same way, as the two real SDKs do (both sit on azure-core).
"""

import enum

from .. import common as shared
from .errors import HttpResponseError, ResourceExistsError, error, translate

# Why accepted by every method: transport, retry and logging options of azure-core; nothing here they could change.
_TRANSPORT = ("timeout connection_timeout read_timeout retry_total retry_connect retry_read retry_status headers "
              "logging_enable logger raw_request_hook raw_response_hook client_request_id user_agent")
# Why re-exported: the Azure clients take these from here, whatever cloud else shares them
epoch, management = shared.epoch, shared.management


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
    """The shared keyword check with azure-core's transport keywords."""
    return shared.options(names, _TRANSPORT)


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
    """The shared road (cloud/common.py) with azure-core's errors; find(name) gives the part's name or None."""

    # Why: a name held twice is the service's 400, the rest the SDK's base error
    def fail(why, message):
        return error(400, "InvalidInput", message) if why == "duplicate" else HttpResponseError(message)

    find, parts, call = shared.road(world, provider, kind, noun, generic, shared.holding(holds), fail, translate,
                                    nothing="there is no Azure part for this call on the canvas")

    # Why only the part: these clients keep the name they were made with
    def part_of(name):
        found = find(name)
        return None if found is None else found[0]

    return part_of, parts, call
