"""`from katta.azure import CosmosClient`: azure-cosmos' clients for the NoSQL API over the document part.

Why this shape: names, arguments, returned dicts and errors are the SDK's (4.17.2, read from the installed package;
service rules from learn.microsoft.com/azure/cosmos-db, 2026-12-23), so the docs' code runs with only its import lines
changed. A database is any name; a container is a collection declared in the part's file with a `partition_key`. Each
method is one call to the part (parts/docs_native.py).
"""

import json
import re
from collections.abc import Mapping

from ...errors import AutoReconnect, NetworkTimeout, ServerSelectionTimeoutError
from .common import ItemPaged, MatchConditions, epoch, management, match_headers, options
from .errors import (HttpResponse, HttpResponseError, ResourceExistsError, ResourceNotFoundError,
                     ServiceResponseTimeoutError)

# Why here: the text every management call of these clients ends with
_WHERE = ("containers are collections declared under `collections:` in {part}.yaml with their partition_key, "
          "unique_keys, default_ttl and composite_indexes; databases, throughput and users are settings of the part on "
          "the canvas")
_NO_JS = "is JavaScript and is not run here; write the logic in your code, for example with a transactional batch"
# Why: the ids the SDK refuses before sending (azure/cosmos/_base.py _validate_resource)
_SDK_ID = re.compile(r"[^/\\#?\t\r\n]*")
_TOKEN = re.compile(r"[bo]:\d+")
# Why: the whole key range: one physical partition holds everything here
_FULL_RANGE = {"Range": {"min": "", "max": "FF", "isMinInclusive": True, "isMaxInclusive": False}}


class CosmosHttpResponseError(HttpResponseError):
    """An HTTP request to the Azure Cosmos database service has failed."""

    # Why the SDK's signature and message: code reads e.status_code and e.message
    def __init__(self, status_code=None, message=None, response=None, **kwargs):
        status = status_code or (int(response.status_code) if response else 0)
        super().__init__(f"Status code: {status}\n{message}", response or HttpResponse(status))
        self.status_code = status
        self.sub_status = kwargs.get("sub_status")
        self.headers = self.response.headers
        self.http_error_message = message


class CosmosResourceNotFoundError(ResourceNotFoundError, CosmosHttpResponseError):
    """An HTTP error response with status code 404."""


class CosmosResourceExistsError(ResourceExistsError, CosmosHttpResponseError):
    """An HTTP error response with status code 409."""


class CosmosAccessConditionFailedError(CosmosHttpResponseError):
    """An HTTP error response with status code 412."""


class CosmosBatchOperationError(HttpResponseError):
    """A transactional batch request to the Azure Cosmos database service has failed."""

    # Why: `error_index` and `operation_responses` say which step failed
    def __init__(self, error_index=None, headers=None, status_code=None, message=None, operation_responses=None,
                 **kwargs):
        super().__init__(f"Status code: {status_code}\n{message}", HttpResponse(status_code))
        self.status_code = status_code
        self.error_index = error_index
        self.headers = headers
        self.sub_status = None
        self.http_error_message = message
        self.operation_responses = operation_responses


class CosmosClientTimeoutError(HttpResponseError):
    """An operation failed to complete within the specified timeout."""


class exceptions:
    """azure.cosmos.exceptions, as `from azure.cosmos import exceptions` gives it."""

    CosmosHttpResponseError = CosmosHttpResponseError
    CosmosResourceNotFoundError = CosmosResourceNotFoundError
    CosmosResourceExistsError = CosmosResourceExistsError
    CosmosAccessConditionFailedError = CosmosAccessConditionFailedError
    CosmosBatchOperationError = CosmosBatchOperationError
    CosmosClientTimeoutError = CosmosClientTimeoutError


_BY_STATUS = {404: CosmosResourceNotFoundError, 409: CosmosResourceExistsError, 412: CosmosAccessConditionFailedError}


# Why: the class of an error follows its status, as in the SDK
def _error(status, message):
    return _BY_STATUS.get(status, CosmosHttpResponseError)(status, message)


# Why the SDK's shape: "0:-1#<number>"; the number is the container's count of writes (parts/docs.py)
def _token(number):
    return None if number is None else f"0:-1#{number}"


# Why only when given: a call without a token sends what it always did
def _session(kw):
    return {"session": kw["session_token"]} if kw.get("session_token") else {}


class PartitionKey(dict):
    """How a container is partitioned (the SDK's class: a dict of paths, kind and version)."""

    # Why: copied set-up code builds one before the management call that refuses
    def __init__(self, path, kind=None, version=2):
        paths = [path] if isinstance(path, str) else list(path)
        super().__init__(paths=paths, kind=kind or ("Hash" if isinstance(path, str) else "MultiHash"), version=version)

    # Why: the SDK's property: one path, or all of them joined
    @property
    def path(self):
        return "".join(self["paths"])

    @property
    def kind(self):
        return self["kind"]

    @property
    def version(self):
        return self["version"]


class NonePartitionKeyValue:
    """The partition key of an item that has no value for it."""


class NullPartitionKeyValue:
    """A null partition key value."""


class _Headers(dict):
    """Response headers. Why a subclass: a request charge is not simulated, and reading it must say so, not KeyError."""

    def __missing__(self, key):
        if key.lower() == "x-ms-request-charge":
            raise HttpResponseError("request charges (RU) are not simulated; the capacity report shows what the "
                                    "design can carry")
        raise KeyError(key)


class CosmosDict(dict):
    """An item: a dict that also gives the response headers."""

    __slots__ = ("_headers",)

    # Why: the SDK's signature
    def __init__(self, original=None, *, response_headers=None):
        super().__init__(original or {})
        self._headers = _Headers(response_headers or {})

    def get_response_headers(self):
        return self._headers


class CosmosList(list):
    """A list result that also gives the response headers."""

    __slots__ = ("_headers",)

    def __init__(self, original=None, *, response_headers=None):
        super().__init__(original or [])
        self._headers = _Headers(response_headers or {})

    def get_response_headers(self):
        return self._headers


class CosmosItemPaged(ItemPaged):
    """A query's results: iterate items or `by_page()`."""

    __slots__ = ("_holder",)

    # Why the holder: the headers are those of the last page fetched
    def __init__(self, fetch, holder):
        super().__init__(fetch)
        self._holder = holder

    def get_response_headers(self):
        return self._holder.last_response_headers


class _Connection:
    """`container.client_connection`: the samples read the change feed's token and the ETag from its last headers."""

    __slots__ = ("last_response_headers",)

    def __init__(self):
        self.last_response_headers = _Headers()

    # Why one place: every response sets them
    def note(self, **headers):
        self.last_response_headers = _Headers({k.replace("_", "-"): v for k, v in headers.items() if v is not None})
        return self.last_response_headers


class _ChangeFeed:
    """The change feed's pages. Why not ItemPaged: the feed keeps its continuation token when it has caught up, so the
    reader can come back for what changes later."""

    __slots__ = ("_fetch", "_start")

    def __init__(self, fetch, start):
        self._fetch = fetch
        self._start = start

    def __iter__(self):
        for page in self.by_page():
            yield from page

    def by_page(self, continuation_token=None):
        return _FeedPages(self._fetch, continuation_token or self._start)


class _FeedPages:
    __slots__ = ("_fetch", "continuation_token", "_done")

    def __init__(self, fetch, token):
        self._fetch = fetch
        self.continuation_token = token
        self._done = False

    def __iter__(self):
        return self

    # Why an empty page ends it: the service answers 304 when nothing is new
    def __next__(self):
        if self._done:
            raise StopIteration
        items, self.continuation_token = self._fetch(self.continuation_token)
        if not items:
            self._done = True
            raise StopIteration
        return iter(items)


# Why: what a client sends is JSON; a value JSON has no spelling for fails here, as in the SDK
def _json(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


# Why: an item or a resource may be given as its id or as what was read
def _id_of(value, what="item"):
    if isinstance(value, str):
        return value
    if isinstance(value, Mapping):
        if what == "item":
            value["_self"]  # Why: the SDK reads the item's link; a dict without one is a KeyError there too
        return value["id"]
    identifier = getattr(value, "id", None)
    if isinstance(identifier, str):
        return identifier
    raise TypeError(f"{what} must be an id, a dict read from the service or a proxy")


def _level(value):
    return {} if value is NonePartitionKeyValue else None if value is NullPartitionKeyValue else value


# Why a list always: a hierarchical key has one value per level
def _key(partition_key):
    if isinstance(partition_key, (list, tuple)):
        return [_level(v) for v in partition_key]
    return [_level(partition_key)]


def _conditions(etag, match_condition):
    """(if_match, if_none_match) as azure-cosmos builds them. Why Unconditionally refused: the SDK does."""
    if match_condition == MatchConditions.Unconditionally:
        raise TypeError(f"Invalid match condition: {match_condition}")
    return match_headers(etag, match_condition)


def _body(body, check_id=False):
    """An item as the JSON text sent. Why the id check only on create and upsert: that is where the SDK makes it."""
    if not isinstance(body, Mapping):
        raise TypeError("body must be a dict")
    if check_id and body.get("id"):
        item_id = body["id"]
        if not isinstance(item_id, str):
            raise TypeError("Id type must be a string.")
        if not _SDK_ID.fullmatch(item_id):
            raise ValueError("Id contains illegal chars.")
        if item_id[-1] in (" ", "\n"):
            raise ValueError("Id ends with a space or newline.")
    return _json(body)


def _parameters(parameters):
    """[{"name": "@x", "value": 1}] as {"@x": 1}, copied."""
    out = {}
    for one in parameters or ():
        if not isinstance(one, Mapping) or not str(one.get("name", "")).startswith("@") or "value" not in one:
            raise _error(400, "Each query parameter is {\"name\": \"@name\", \"value\": ...}.")
        out[one["name"]] = json.loads(_json(one["value"]))
    return out


# Why: the query may be given as text or as {"query", "parameters"}
def _query_text(query, parameters):
    if isinstance(query, Mapping):
        query, parameters = query.get("query"), query.get("parameters", parameters)
    if not isinstance(query, str):
        raise TypeError("query must be a string")
    return query, _parameters(parameters)


def _no_triggers(kw):
    if kw.get("pre_trigger_include") or kw.get("post_trigger_include"):
        raise _error(400, f"A trigger {_NO_JS}.")


class _Proxy:
    """What the proxies share. Why `_io` on a per-world subclass: (find, parts, call), closures only."""

    __slots__ = ()

    def _request(self, part, op, container, params):
        """One call to the part, its errors as the SDK raises them."""
        try:
            return self._io[2](part, f"az.{op}", (), {"collection": container, **params})
        except HttpResponseError as err:
            if err.status_code is None:
                raise
            raise _error(err.status_code, err.message.split("\nErrorCode:")[0]) from None
        except (ServerSelectionTimeoutError, AutoReconnect):
            raise CosmosHttpResponseError(503, "Service Unavailable") from None
        except NetworkTimeout as err:
            raise ServiceResponseTimeoutError(f"Read timed out. ({err})") from None

    # Why: samples close their clients; nothing is held
    def close(self):
        return None

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return None

    # Why: a management call must say where the same thing is set; creating what is declared "already exists", which is
    #   what `except exceptions.CosmosResourceExistsError` around copied set-up code expects
    def _refuse(self, method, where, args, kwargs):
        name = args[0] if args else kwargs.get("id") or kwargs.get("container")
        name = name if isinstance(name, str) else getattr(self, "id", None)
        part = self._io[0](name) if isinstance(name, str) else None
        message = f"{method} is a management operation and is not run from code: {where.format(part=part or '<part>')}"
        if method.startswith("create") and (part is not None or "database" in method):
            return CosmosResourceExistsError(409, message)
        return CosmosHttpResponseError(400, message)

    # Why one empty answer: conflicts, users and scripts never exist here, and asking is still one request
    def _nothing(self):
        def fetch(token):
            self._request(self._io[1]()[0], "containers", getattr(self, "id", ""), {"nothing": True})
            return [], None
        return ItemPaged(fetch)

    def _absent(self, what):
        self._request(self._io[1]()[0], "containers", getattr(self, "id", ""), {"nothing": True})
        raise _error(404, f"There is no {what}: it does not exist in the system.")


class ContainerProxy(_Proxy):
    __slots__ = ("id", "client_connection")

    # Why: made by get_container_client; no request until a method is called
    def __init__(self, id):
        self.id = id
        self.client_connection = _Connection()

    # Why: resolved at each call, as the SDK; a name no part declares is the service's 404
    def _call(self, op, params):
        part = self._io[0](self.id)
        if part is None:
            raise _error(404, "Owner resource does not exist")
        return self._request(part, op, self.id, params)

    # Why one shape for every item response: CosmosDict, headers and the response hook
    def _item(self, item, kw):
        if item is None or kw.get("no_response"):
            item_, etag = {}, None if item is None else item["_etag"]
        else:
            item_, etag = item, item["_etag"]
        headers = self.client_connection.note(
            etag=etag, x_ms_session_token=_token(None if etag is None else int(etag[1:9], 16)))
        out = CosmosDict(item_, response_headers=headers)
        if kw.get("response_hook"):
            kw["response_hook"](headers, out)
        return out

    @options("populate_query_metrics post_trigger_include session_token initial_headers "
             "max_integrated_cache_staleness_in_ms priority throughput_bucket availability_strategy response_hook "
             "excluded_locations etag match_condition")
    def read_item(self, item, partition_key, **kw):
        _no_triggers(kw)
        unless = _conditions(kw.get("etag"), kw.get("match_condition"))[1]
        return self._item(self._call("read", {"pk": _key(partition_key), "id": _id_of(item), "unless": unless,
                                            **_session(kw)}), kw)

    @options("populate_query_metrics pre_trigger_include post_trigger_include indexing_directive "
             "enable_automatic_id_generation session_token initial_headers priority no_response retry_write "
             "throughput_bucket availability_strategy response_hook excluded_locations")
    def create_item(self, body, **kw):
        _no_triggers(kw)
        if kw.get("enable_automatic_id_generation") and isinstance(body, Mapping) and not body.get("id"):
            body = {**body, "id": str(self._new_id())}
        return self._item(self._call("create", {"body": _body(body, True)}), kw)

    @options("populate_query_metrics pre_trigger_include post_trigger_include session_token initial_headers etag "
             "match_condition priority no_response retry_write throughput_bucket availability_strategy response_hook "
             "excluded_locations")
    def upsert_item(self, body, **kw):
        _no_triggers(kw)
        cond = _conditions(kw.get("etag"), kw.get("match_condition"))
        return self._item(self._call("upsert", {"body": _body(body, True), "cond": cond}), kw)

    @options("populate_query_metrics pre_trigger_include post_trigger_include session_token initial_headers etag "
             "match_condition priority no_response retry_write throughput_bucket availability_strategy response_hook "
             "excluded_locations")
    def replace_item(self, item, body, **kw):
        _no_triggers(kw)
        cond = _conditions(kw.get("etag"), kw.get("match_condition"))
        return self._item(self._call("replace", {"id": _id_of(item), "body": _body(body), "cond": cond}), kw)

    @options("populate_query_metrics pre_trigger_include post_trigger_include session_token initial_headers etag "
             "match_condition priority retry_write throughput_bucket availability_strategy response_hook "
             "excluded_locations")
    def delete_item(self, item, partition_key, **kw):
        _no_triggers(kw)
        cond = _conditions(kw.get("etag"), kw.get("match_condition"))
        number = self._call("delete", {"pk": _key(partition_key), "id": _id_of(item), "cond": cond})
        headers = self.client_connection.note(x_ms_session_token=_token(number))
        if kw.get("response_hook"):
            kw["response_hook"](headers, None)

    @options("filter_predicate pre_trigger_include post_trigger_include session_token etag match_condition priority "
             "no_response retry_write throughput_bucket availability_strategy response_hook excluded_locations")
    def patch_item(self, item, partition_key, patch_operations, **kw):
        _no_triggers(kw)
        cond = _conditions(kw.get("etag"), kw.get("match_condition"))
        return self._item(self._call("patch", {
            "pk": _key(partition_key), "id": _id_of(item), "operations": _json(patch_operations), "cond": cond,
            "filter": kw.get("filter_predicate")}), kw)

    @options("pre_trigger_include post_trigger_include session_token priority retry_write throughput_bucket "
             "availability_strategy response_hook excluded_locations")
    def execute_item_batch(self, batch_operations, partition_key, **kw):
        _no_triggers(kw)
        operations = [_operation(i, o) for i, o in enumerate(batch_operations)]
        try:
            results = self._call("batch", {"pk": _key(partition_key), "operations": operations})
        except CosmosHttpResponseError as err:
            index, _, message = err.http_error_message.partition(":")
            if not index.isdigit():
                raise
            index = int(index)
            responses = [{"statusCode": err.status_code if i == index else 424} for i in range(len(operations))]
            raise CosmosBatchOperationError(
                error_index=index, headers=_Headers(), status_code=err.status_code, operation_responses=responses,
                message=f"There was an error in the transactional batch on index {index}. Error message: {message}"
            ) from None
        # Why the highest ETag: the batch's writes are numbered in turn, and its token names the last one
        numbers = [int(r["eTag"][1:9], 16) for r in results if r.get("eTag")]
        headers = self.client_connection.note(x_ms_session_token=_token(max(numbers, default=None)))
        out = CosmosList(results, response_headers=headers)
        if kw.get("response_hook"):
            kw["response_hook"](headers, out)
        return out

    # Why one maker: query_items and read_all_items page the same way
    def _paged(self, text, parameters, partition_key, cross, size, hook, session):
        if size is not None and (type(size) is not int or size < -1 or not size):
            raise _error(400, "max_item_count is a positive number, or -1 for the service's choice.")
        holder = self.client_connection

        def fetch(token):
            if token is not None and not _TOKEN.fullmatch(str(token)):
                raise _error(400, "Invalid Continuation Token")
            reply = self._call("query", {"query": text, "parameters": parameters, "pk": partition_key,
                                         "cross": cross, "limit": None if size == -1 else size, "token": token,
                                         **session})
            headers = holder.note(x_ms_continuation=reply["next"], x_ms_item_count=str(len(reply["items"])))
            items = [CosmosDict(v) if type(v) is dict else v for v in reply["items"]]
            if hook:
                hook(headers, items)
            return items, reply["next"]

        return CosmosItemPaged(fetch, holder)

    @options("continuation_token_limit enable_scan_in_query excluded_locations feed_range initial_headers "
             "max_integrated_cache_staleness_in_ms full_text_score_scope populate_index_metrics "
             "populate_query_metrics populate_query_advice priority availability_strategy response_hook session_token "
             "throughput_bucket")
    def query_items(self, query, parameters=None, partition_key=None, enable_cross_partition_query=None,
                    max_item_count=None, **kw):
        text, values = _query_text(query, parameters)
        key = None if partition_key is None else _key(partition_key)
        # Why on unless switched off: since 4.x the SDK asks every partition when no key is given
        cross = enable_cross_partition_query is not False
        if kw.get("feed_range") is not None:
            if key is not None:
                raise ValueError("'partition_key' and 'feed_range' are exclusive parameters, please only set one of "
                                 "them.")
            key, cross = _range_key(kw["feed_range"]), True
        return self._paged(text, values, key, cross, max_item_count, kw.get("response_hook"), _session(kw))

    @options("populate_query_metrics session_token initial_headers max_integrated_cache_staleness_in_ms priority "
             "throughput_bucket availability_strategy response_hook excluded_locations")
    def read_all_items(self, max_item_count=None, **kw):
        return self._paged("SELECT * FROM c", {}, None, True, max_item_count, kw.get("response_hook"), _session(kw))

    @options("continuation feed_range partition_key max_item_count start_time priority mode excluded_locations "
             "availability_strategy response_hook is_start_from_beginning")
    def query_items_change_feed(self, **kw):
        mode = kw.get("mode") or "LatestVersion"
        if mode not in ("LatestVersion", "Incremental"):
            raise _error(400, "Only the latest version change feed is simulated: all versions and deletes mode needs "
                              "continuous backup, which is not.")
        start = kw.get("start_time") or ("Beginning" if kw.get("is_start_from_beginning") else "Now")
        not_before = None
        if not isinstance(start, str):
            not_before = int(epoch(start) * 1000)
        elif start not in ("Now", "Beginning"):
            raise ValueError("start_time is 'Now', 'Beginning' or a datetime")
        key = None
        if kw.get("feed_range") is not None:
            key = _range_key(kw["feed_range"])
        elif "partition_key" in kw:
            key = _key(kw["partition_key"])
        size, hook, holder = kw.get("max_item_count"), kw.get("response_hook"), self.client_connection

        # Why the partition inside the token: a later call passes the token alone
        def fetch(token):
            params = {"limit": size, "pk": key, "since": None, "from_now": start == "Now", "not_before": not_before}
            if token is not None:
                try:
                    held = json.loads(token)
                    params.update(since=int(held["r"]), pk=held["pk"], not_before=None)
                    if held["c"] != self.id:
                        raise ValueError
                except (ValueError, KeyError, TypeError):
                    raise _error(400, "Invalid Continuation Token") from None
            reply = self._call("changes", params)
            following = _json({"c": self.id, "r": reply["upto"], "pk": params["pk"]})
            headers = holder.note(etag=following, x_ms_continuation=following)
            items = [CosmosDict(v) for v in reply["items"]]
            if hook:
                hook(headers, items)
            return items, following

        return _ChangeFeed(fetch, kw.get("continuation"))

    @options("executor max_concurrency consistency_level session_token initial_headers excluded_locations priority "
             "throughput_bucket availability_strategy response_hook")
    def read_items(self, items, **kw):
        wanted = [(str(item_id), _key(pk)) for item_id, pk in items]
        out = self._call("read_many", {"items": wanted, **_session(kw)}) if wanted else []
        headers = self.client_connection.note()
        out = CosmosList([CosmosDict(v) for v in out], response_headers=headers)
        if kw.get("response_hook"):
            kw["response_hook"](headers, out)
        return out

    @options("pre_trigger_include post_trigger_include session_token throughput_bucket response_hook "
             "excluded_locations")
    def delete_all_items_by_partition_key(self, partition_key, **kw):
        _no_triggers(kw)
        number = self._call("delete_partition", {"pk": _key(partition_key)})
        headers = self.client_connection.note(x_ms_session_token=_token(number))
        if kw.get("response_hook"):
            kw["response_hook"](headers, None)

    # Why fixed answers: there is one physical partition here, so a feed range is all of it or one key
    @options("force_refresh")
    def read_feed_ranges(self, **kw):
        return ItemPaged(lambda token: ([json.loads(_json(_FULL_RANGE))], None))

    @options()
    def feed_range_from_partition_key(self, partition_key):
        value = "pk:" + _json(_key(partition_key))
        return {"Range": {"min": value, "max": value, "isMinInclusive": True, "isMaxInclusive": True}}

    @options()
    def is_feed_range_subset(self, parent_feed_range, child_feed_range):
        return _range_key(parent_feed_range) in (None, _range_key(child_feed_range))

    @options()
    def get_latest_session_token(self, feed_ranges_to_session_tokens, target_feed_range):
        target = _range_key(target_feed_range)
        tokens = [token for held, token in feed_ranges_to_session_tokens
                  if None in (target, _range_key(held)) or target == _range_key(held)]
        if not tokens:
            raise ValueError("There were no overlapping feed ranges with the target.")
        return max(tokens, key=lambda t: int(t.rsplit("#", 1)[-1]) if t.rsplit("#", 1)[-1].isdigit() else 0)

    # Why nothing to list: one write region never has conflicts
    @options("max_item_count response_hook")
    def list_conflicts(self, **kw):
        return self._nothing()

    @options("parameters enable_cross_partition_query partition_key max_item_count response_hook")
    def query_conflicts(self, query, **kw):
        return self._nothing()

    @options("response_hook")
    def get_conflict(self, conflict, partition_key, **kw):
        self._absent("conflict")

    @options()
    def semantic_rerank(self, *, context, documents, options=None):
        raise _error(400, "semantic_rerank needs an AI model, which is not simulated.")

    @property
    def scripts(self):
        return self._scripts(self.id)


def _range_key(feed_range):
    """The partition key of a feed range, or None for the whole container."""
    try:
        low = feed_range["Range"]["min"]
        return json.loads(low[3:]) if low.startswith("pk:") else None
    except (KeyError, TypeError, ValueError):
        raise ValueError("Invalid feed range") from None


def _operation(index, operation):
    """One (operation, args[, kwargs]) of a batch, checked as the SDK's _format_batch_operations does."""
    try:
        verb, args = str(operation[0]).lower(), operation[1]
    except IndexError:
        raise IndexError(f"Operation {index} in batch is missing a field.") from None
    kw = dict(operation[2]) if len(operation) > 2 else {}
    out = {"verb": verb, "cond": (kw.get("if_match_etag"), kw.get("if_none_match_etag"))}
    if verb in ("create", "upsert") and len(args) == 1:
        out.update(body=_body(args[0]), id=args[0].get("id"))
    elif verb in ("read", "delete") and len(args) == 1:
        out["id"] = args[0]
    elif verb == "replace" and len(args) == 2:
        out.update(id=_id_of(args[0]), body=_body(args[1]))
    elif verb == "patch" and len(args) == 2:
        out.update(id=_id_of(args[0]), operations=_json(args[1]), filter=kw.get("filter_predicate"))
    else:
        raise AttributeError(f"Operation type or args passed in not recognized for operation with index {index}.")
    return out


class ScriptsProxy(_Proxy):
    """Stored procedures, triggers and UDFs: none exist, since JavaScript is not run."""

    __slots__ = ("id",)

    # Why the container's id: refusals name the part that holds it
    def __init__(self, id):
        self.id = id

    @options("params enable_script_logging")
    def execute_stored_procedure(self, sproc, partition_key=None, **kw):
        raise _error(400, f"A stored procedure {_NO_JS}.")

    @options()
    def get_stored_procedure(self, sproc):
        self._absent(f"stored procedure: a stored procedure {_NO_JS}")

    @options()
    def get_user_defined_function(self, udf):
        self._absent(f"user-defined function: a function {_NO_JS}")

    @options("max_item_count")
    def list_stored_procedures(self, **kw):
        return self._nothing()

    @options("max_item_count")
    def list_user_defined_functions(self, **kw):
        return self._nothing()

    @options("parameters max_item_count")
    def query_stored_procedures(self, query, **kw):
        return self._nothing()

    @options("parameters max_item_count")
    def query_triggers(self, query, **kw):
        return self._nothing()

    @options("parameters max_item_count")
    def query_user_defined_functions(self, query, **kw):
        return self._nothing()


class UserProxy(_Proxy):
    __slots__ = ("id",)

    def __init__(self, id):
        self.id = id

    @options("response_hook")
    def read(self, **kw):
        self._absent("user: users are not created here")

    @options("parameters max_item_count response_hook")
    def query_permissions(self, query, **kw):
        return self._nothing()


class DatabaseProxy(_Proxy):
    __slots__ = ("id",)

    # Why any name: a database is not declared; containers are found by their own names
    def __init__(self, id):
        self.id = id

    @options()
    def get_container_client(self, container):
        return self._container(_id_of(container, "container"))

    @options()
    def get_user_client(self, user):
        return self._user(_id_of(user, "user"))

    @options("max_item_count response_hook")
    def list_users(self, **kw):
        return self._nothing()

    @options("parameters max_item_count response_hook")
    def query_users(self, query, **kw):
        return self._nothing()

    @options("max_item_count populate_query_metrics initial_headers response_hook")
    def query_containers(self, query=None, parameters=None, **kw):
        text, values = _query_text(query, parameters) if query is not None else (None, {})

        def fetch(token):
            rows = [row for part in self._io[1]()
                    for row in self._request(part, "containers", self.id, {"query": text, "parameters": values})]
            return rows, None

        return ItemPaged(fetch)


class CosmosClient(_Proxy):
    __slots__ = ("credential",)

    # Why any url and credential: nothing connects
    def __init__(self, url=None, credential=None, consistency_level=None, **kwargs):
        self.credential = credential

    # Why: the quickstart's other way in; the string is ignored
    @classmethod
    def from_connection_string(cls, conn_str, credential=None, consistency_level=None, **kwargs):
        return cls()

    @options()
    def get_database_client(self, database):
        return self._database(_id_of(database, "database"))

    @options("parameters enable_cross_partition_query max_item_count populate_query_metrics initial_headers "
             "response_hook throughput_bucket")
    def query_databases(self, query=None, **kw):
        text, values = _query_text(query, kw.get("parameters")) if query is not None else (None, {})

        def fetch(token):
            rows = [row for part in self._io[1]() for row in self._request(
                part, "containers", "", {"query": text, "parameters": values, "databases": True})]
            return rows, None

        return ItemPaged(fetch)


management(CosmosClient, "create_database create_database_if_not_exists delete_database get_database_account "
                         "list_databases", _WHERE)
management(DatabaseProxy, "create_container create_container_if_not_exists create_user delete_container delete_user "
                          "get_throughput list_containers read read_offer replace_container replace_throughput "
                          "replace_user upsert_user", _WHERE)
management(ContainerProxy, "delete_conflict get_throughput read read_offer replace_throughput", _WHERE)
management(ScriptsProxy, "create_stored_procedure create_trigger create_user_defined_function delete_stored_procedure "
                         "delete_trigger delete_user_defined_function get_trigger list_triggers "
                         "replace_stored_procedure replace_trigger replace_user_defined_function", _WHERE)
management(UserProxy, "create_permission delete_permission get_permission list_permissions replace_permission "
                      "upsert_permission", _WHERE)


def build(find, parts, call, new_id):
    """The clients of one world."""
    bound = {"__slots__": (), "_io": (find, parts, call)}
    scripts = type("ScriptsProxy", (ScriptsProxy,), dict(bound))
    user = type("UserProxy", (UserProxy,), dict(bound))
    container = type("ContainerProxy", (ContainerProxy,),
                     {**bound, "_new_id": staticmethod(new_id), "_scripts": scripts})
    database = type("DatabaseProxy", (DatabaseProxy,), {**bound, "_container": container, "_user": user})
    client = type("CosmosClient", (CosmosClient,), {**bound, "_database": database})
    return {"CosmosClient": client, "DatabaseProxy": database, "ContainerProxy": container, "ScriptsProxy": scripts,
            "UserProxy": user}


# Why one list: these need no world
PLAIN = (PartitionKey, NonePartitionKeyValue, NullPartitionKeyValue, CosmosDict, CosmosList, CosmosItemPaged,
         exceptions, CosmosHttpResponseError, CosmosResourceNotFoundError, CosmosResourceExistsError,
         CosmosAccessConditionFailedError, CosmosBatchOperationError, CosmosClientTimeoutError)
