"""`search(name)`: the reader's OpenSearch cluster, shaped like opensearch-py's `OpenSearch` client (24-FORMATS.md 7.3).

Why the client serializes the body itself: opensearch-py turns the body into JSON before sending (SerializationError
for a set or an object; datetimes, dates, Decimals and UUIDs become strings and numbers), so the reader's mistake
surfaces on the reader's own line and the part stores only plain JSON, which the reader can never change afterwards.
"""

import datetime as _dt
import decimal as _decimal
import json
import math
import uuid as _uuid

from ..errors import ImproperlyConfigured, RequestError, SerializationError

# Why named refusals: real client methods outside the first subset (24 section 7.2 "Refused first"); AttributeError
# would read as a typo.
_REFUSED_METHODS = {
    "msearch": "multi-search", "scroll": "scroll",
    "clear_scroll": "scroll", "update_by_query": "update_by_query", "reindex": "reindex",
    "termvectors": "term vectors", "explain": "explain", "sql": "the SQL plugin",
}
_REFUSED_INDICES = {"create": "creating indexes (declare them in the .yaml file)", "delete": "deleting indexes",
                    "put_mapping": "mapping changes (edit the .yaml file)", "get_mapping": "reading mappings",
                    "exists": "index exists checks", "put_settings": "settings changes (edit the .yaml file)",
                    "analyze": "the analyze API"}
# Why refused query parameters: real ones outside the subset (versioning, routing, pipelines, query strings in the URL).
_REFUSED_PARAMS = frozenset({"if_seq_no", "if_primary_term", "version", "version_type", "routing", "pipeline",
                             "timeout", "wait_for_active_shards", "q", "scroll", "search_type", "preference",
                             "request_cache", "realtime", "_source_includes", "_source_excludes", "stored_fields"})


def _refused(what):
    return RequestError(400, "illegal_argument_exception",
                        {"error": {"root_cause": [{"type": "illegal_argument_exception",
                                                   "reason": f"{what} is not available in the simulated search engine"}],
                                   "type": "illegal_argument_exception",
                                   "reason": f"{what} is not available in the simulated search engine"}, "status": 400})


def _jsonable(value):
    """A deep copy as plain JSON, converting what opensearch-py's JSONSerializer converts and refusing the rest."""
    t = type(value)
    if value is None or t in (str, bool, int):
        return value
    if t is float:
        # Why refused: JSON has no NaN or infinity, and OpenSearch refuses them in a document.
        if not math.isfinite(value):
            raise SerializationError(f"Unable to serialize {value!r} (type: {t})")
        return value
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            # Why keys become text: JSON object keys are strings, as json.dumps writes them.
            key = k if isinstance(k, str) else json.dumps(k) if isinstance(k, (bool, int, float)) or k is None else None
            if key is None:
                raise SerializationError(f"Unable to serialize key {k!r} (type: {type(k)})")
            out[key] = _jsonable(v)
        return out
    if isinstance(value, (list, tuple)):
        return [_jsonable(v) for v in value]
    if isinstance(value, (_dt.date, _dt.time)):
        return value.isoformat()   # Why: opensearch-py writes datetimes, dates and times as ISO text
    if isinstance(value, _decimal.Decimal):
        return float(value)
    if isinstance(value, _uuid.UUID):
        return str(value)
    if isinstance(value, str):
        return str(value)
    raise SerializationError(f"Unable to serialize {value!r} (type: {t})")


# Why both: opensearch-py accepts a dict or a ready JSON string as the body
def _body(body, what):
    """The body as a JSON object: a dict, or a JSON string, as opensearch-py sends either."""
    if isinstance(body, str):
        try:
            body = json.loads(body)
        except ValueError:
            raise RequestError(400, "parsing_exception", {"error": {"root_cause": [{"type": "parsing_exception",
                               "reason": f"{what} body is not valid JSON"}], "type": "parsing_exception",
                               "reason": f"{what} body is not valid JSON"}, "status": 400}) from None
    if not isinstance(body, dict):
        raise RequestError(400, "parsing_exception", {"error": {"root_cause": [{"type": "parsing_exception",
                           "reason": f"{what} body must be a JSON object"}], "type": "parsing_exception",
                           "reason": f"{what} body must be a JSON object"}, "status": 400})
    return _jsonable(body)


# Why normalized here: the part then sees one of three values
def _refresh(value):
    """opensearch-py's refresh parameter: True/"true"/"" publish now, "wait_for" waits, False/"false"/None do not."""
    if value is True or value in ("true", ""):
        return True
    if value is None or value is False or value == "false":
        return False
    if value == "wait_for":
        return "wait_for"
    raise RequestError(400, "illegal_argument_exception", {"error": {"root_cause": [{"type": "illegal_argument_exception",
                       "reason": f"Unknown value for refresh: [{value}]."}], "type": "illegal_argument_exception",
                       "reason": f"Unknown value for refresh: [{value}]."}, "status": 400})


def _required(name, value):
    # Why ValueError: opensearch-py checks required arguments before sending with exactly this message.
    if value in (None, "", b"", [], ()):
        raise ValueError(f"Empty value passed for a required argument '{name}'.")


def _params(method, params, allowed):
    """Query parameters: refused ones by name, unknown ones as Python's TypeError (the real method has no such name)."""
    for k in params:
        if k in _REFUSED_PARAMS:
            raise _refused(f"the {k} parameter")
        if k not in allowed:
            raise TypeError(f"{method}() got an unexpected keyword argument '{k}'")


class _Indices:
    """`es.indices`: the index-level API; only refresh is in the subset."""

    __slots__ = ("_send", "_default")

    # Why the same send: refresh goes to the same part as the documents
    def __init__(self, send, default):
        self._send = send
        self._default = default

    # Why: opensearch-py's indices.refresh(index=None) publishes pending writes now (all indexes when none is named)
    def refresh(self, index=None, **params):
        _params("refresh", params, ())
        return self._send("indices.refresh", {"index": index})


def _refused_method(name, what):
    """A method that answers 400 naming what to do instead. Why a factory: one closure per refused name."""
    # Why: keeps the real method's name for the reader's traceback
    def refused(self, *args, **kwargs):
        raise _refused(what)
    refused.__name__ = name
    return refused


for _n, _w in _REFUSED_INDICES.items():
    setattr(_Indices, _n, _refused_method(_n, _w))


class OpenSearch:
    """opensearch-py's `OpenSearch` client for one cluster. Signatures follow opensearch-py (index, body, id first)."""

    __slots__ = ("_send", "_default", "indices")

    # Why one closure: nothing reachable from the object leads to the part or the world.
    def __init__(self, send, default_index):
        self._send = send
        self._default = default_index
        self.indices = _Indices(send, default_index)

    # Why: opensearch-py's index(); op_type="create" refuses an existing id with ConflictError
    def index(self, index, body, id=None, **params):
        _params("index", params, ("refresh", "op_type"))
        _required("index", index)
        _required("body", body)
        op_type = params.get("op_type")
        if op_type not in (None, "index", "create"):
            raise _refused(f"op_type {op_type!r}")
        return self._send("index", {"index": index, "id": None if id is None else str(id), "body": _body(body, "index"),
                                    "op_type": op_type, "refresh": _refresh(params.get("refresh"))})

    # Why: opensearch-py's create() is index() with op_type="create" and a required id
    def create(self, index, id, body, **params):
        _params("create", params, ("refresh",))
        _required("id", id)
        return self.index(index, body, id=id, op_type="create", **params)

    # Why: opensearch-py's get(); a missing document raises NotFoundError
    def get(self, index, id, **params):
        _params("get", params, ())
        _required("index", index)
        _required("id", id)
        return self._send("get", {"index": index, "id": str(id)})

    # Why: opensearch-py's delete(); a missing document raises NotFoundError
    def delete(self, index, id, **params):
        _params("delete", params, ("refresh",))
        _required("index", index)
        _required("id", id)
        return self._send("delete", {"index": index, "id": str(id), "refresh": _refresh(params.get("refresh"))})

    def count(self, body=None, index=None, **params):
        _params("count", params, ())
        index = index if index is not None else self._default
        _required("index", index)
        return self._send("count", {"index": index, "body": _body(body, "count") if body is not None else {}})

    def exists(self, index, id, **params):
        _params("exists", params, ())
        _required("index", index)
        _required("id", id)
        return self._send("exists", {"index": index, "id": str(id)})

    def mget(self, body, index=None, **params):
        _params("mget", params, ())
        _required("body", body)
        return self._send("mget", {"index": index if index is not None else self._default, "body": _body(body, "mget")})

    def update(self, index, id, body, **params):
        _params("update", params, ("refresh",))
        _required("index", index)
        _required("id", id)
        _required("body", body)
        return self._send("update", {"index": index, "id": str(id), "body": _body(body, "update"),
                                     "refresh": _refresh(params.get("refresh"))})

    # Why both forms: opensearch-py takes a list of action and document dicts, or the newline-delimited text
    def bulk(self, body, index=None, **params):
        _params("bulk", params, ("refresh",))
        _required("body", body)
        if isinstance(body, str):
            body = [_body(line, "bulk") for line in body.splitlines() if line.strip()]
        else:
            body = [_body(line, "bulk") for line in body]
        return self._send("bulk", {"index": index if index is not None else self._default, "body": body,
                                   "refresh": _refresh(params.get("refresh"))})

    def delete_by_query(self, index, body, **params):
        _params("delete_by_query", params, ("refresh",))
        _required("index", index)
        _required("body", body)
        return self._send("delete_by_query", {"index": index, "body": _body(body, "delete_by_query"),
                                              "refresh": _refresh(params.get("refresh"))})

    # Why: opensearch-py's search(body=None, index=None); size and from_ may also come as parameters
    def search(self, body=None, index=None, **params):
        _params("search", params, ("size", "from_", "_source"))
        body = _body(body, "search") if body is not None else {}
        # Why the parameters win: opensearch-py sends them in the URL, and OpenSearch reads the URL's size and from
        # over the body's.
        if "size" in params:
            body["size"] = params["size"]
        if "from_" in params:
            body["from"] = params["from_"]
        if "_source" in params:
            body["_source"] = params["_source"]
        index = index if index is not None else self._default
        if not isinstance(index, str):
            raise _refused("searching several indexes at once (name one index)" if index is not None else
                           "searching every index (name one index with index=...)")
        return self._send("search", {"index": index, "body": body})


for _n, _w in _REFUSED_METHODS.items():
    setattr(OpenSearch, _n, _refused_method(_n, _w))


def make_search_client(world):
    """The `search` function of one world: `search("restaurants")` names a search part, or an index in one."""
    parts = world.parts_of_kind("search-engine")
    # Why built once: the parts never change during a world, so a name resolves with one lookup.
    by_index = {}
    for part_name, part in parts:
        for iname in part.indexes:
            by_index.setdefault(iname, []).append(part_name)

    # Why: one client per call, its part fixed in the closure, so it can only reach its own cluster
    def client_of(part_name, default_index):
        # Why every call goes through world.call_part: the clock, the trace and faults apply in one place
        def send(op, kw):
            return world.call_part(part_name, op, (), kw)
        return OpenSearch(send, default_index)

    # Why eager (ImproperlyConfigured at once): a client with no cluster behind it is a wiring mistake on the canvas,
    #   best shown on the reader's own line rather than as a connection error later
    def search(name):
        if not isinstance(name, str) or not name:
            raise ImproperlyConfigured("search() takes the name of a search engine or an index on the canvas")
        for part_name, part in parts:
            if part_name == name:
                only = next(iter(part.indexes)) if len(part.indexes) == 1 else None
                return client_of(part_name, only)
        found = by_index.get(name, [])
        if len(found) == 1:
            return client_of(found[0], name)
        if found:
            raise ImproperlyConfigured(f"index {name!r} is declared in two search engines ({', '.join(found)}); "
                                       "use search(<engine name>)")
        raise ImproperlyConfigured(f"there is no search engine or index called {name!r} on the canvas")

    return search
