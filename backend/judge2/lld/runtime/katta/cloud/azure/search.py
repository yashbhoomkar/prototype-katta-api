"""`from katta.azure import SearchClient`: azure-search-documents' clients over the search part.

Why this shape: names, arguments, result objects and errors are the SDK's (12.1.0, read from the installed package;
service rules from learn.microsoft.com/azure/search, 2026-12-23), so the docs' code runs with only its import lines
changed. An index is one declared under `indexes:` with its `key`. Each method is one call to the part
(parts/search_native.py).
"""

import base64
import datetime as _dt
import enum
import json
from collections.abc import Mapping

from ...errors import NotFoundError, RequestError, SearchConnectionError, SearchConnectionTimeout
from .common import management, options, refusal
from .errors import HttpResponseError, ServiceResponseTimeoutError, error

# Why here: the text every management call of these clients ends with
_WHERE = ("declare indexes under `indexes:` in {part}.yaml with their fields, key and suggesters; services, indexers "
          "and knowledge bases are settings of the part on the canvas")
# Why: the largest indexing request the service takes (search-limits-quotas-capacity)
_MAX_REQUEST = 16 * 1024 * 1024
_NO_VECTORS = "vector search is not simulated yet: the part has no vectors"
_NO_SEMANTIC = "the semantic ranker needs an AI model, which is not simulated"


class QueryType(str, enum.Enum):
    SIMPLE = "simple"
    FULL = "full"
    SEMANTIC = "semantic"


class SearchMode(str, enum.Enum):
    ANY = "any"
    ALL = "all"


class AutocompleteMode(str, enum.Enum):
    ONE_TERM = "oneTerm"
    TWO_TERMS = "twoTerms"
    ONE_TERM_WITH_CONTEXT = "oneTermWithContext"


class IndexActionType(str, enum.Enum):
    UPLOAD = "upload"
    MERGE = "merge"
    MERGE_OR_UPLOAD = "mergeOrUpload"
    DELETE = "delete"


class RequestEntityTooLargeError(HttpResponseError):
    """413: the indexing request is larger than the service takes."""


class VectorizedQuery(dict):
    """A vector query. Why it builds and the search refuses: the part has no vectors yet."""

    def __init__(self, **kwargs):
        super().__init__(kwargs)


class VectorizableTextQuery(VectorizedQuery):
    """A vector query from text."""


class _Model(dict):
    """A result model: read by attribute or by its wire key, as the SDK's models are."""

    _wire = {}

    # Why: the SDK's attribute names differ from the wire's
    def __getattr__(self, name):
        key = self._wire.get(name)
        if key is None:
            raise AttributeError(name)
        return self.get(key)


class IndexingResult(_Model):
    _wire = {"key": "key", "succeeded": "status", "status_code": "statusCode", "error_message": "errorMessage"}


class AutocompleteItem(_Model):
    _wire = {"text": "text", "query_plus_text": "queryPlusText"}


class SuggestResult(_Model):
    _wire = {"text": "@search.text"}


class LookupDocument(dict):
    """A document looked up by its key."""


class IndexAction(dict):
    """One indexing action: the document's fields and "@search.action"."""

    def __init__(self, document=None, *, action_type=None, **kwargs):
        super().__init__(document or {})
        if action_type is not None:
            self["@search.action"] = getattr(action_type, "value", action_type)

    @property
    def action_type(self):
        return self.get("@search.action")


# Why: add_upload_actions takes one list or several documents
def _documents(args):
    return list(args[0]) if len(args) == 1 and isinstance(args[0], (list, tuple)) else list(args)


class IndexDocumentsBatch:
    """Actions to send together."""

    __slots__ = ("actions",)

    def __init__(self, *, actions=None):
        self.actions = list(actions or [])

    # Why one maker: the four add methods differ only in the action
    def _extend(self, documents, action):
        added = [IndexAction(dict(d), action_type=action) for d in _documents(documents)]
        self.actions.extend(added)
        return added

    def add_upload_actions(self, *documents):
        return self._extend(documents, IndexActionType.UPLOAD)

    def add_delete_actions(self, *documents):
        return self._extend(documents, IndexActionType.DELETE)

    def add_merge_actions(self, *documents):
        return self._extend(documents, IndexActionType.MERGE)

    def add_merge_or_upload_actions(self, *documents):
        return self._extend(documents, IndexActionType.MERGE_OR_UPLOAD)

    def dequeue_actions(self):
        out, self.actions = self.actions, []
        return out

    def enqueue_actions(self, new_actions):
        self.actions.extend([new_actions] if isinstance(new_actions, IndexAction) else new_actions)


class AnalyzeTextOptions(dict):
    """The text and analyzer for analyze_text."""

    def __init__(self, *, text=None, analyzer_name=None, tokenizer_name=None, **kwargs):
        super().__init__(text=text, analyzer=analyzer_name, tokenizer=tokenizer_name)


class AnalyzedTokenInfo(_Model):
    _wire = {"token": "token", "start_offset": "startOffset", "end_offset": "endOffset", "position": "position"}


class AnalyzeResult:
    __slots__ = ("tokens",)

    def __init__(self, tokens):
        self.tokens = tokens


class _SearchPages:
    """The page iterator of a search. Why it keeps the first response: get_count() and the loop share one request."""

    __slots__ = ("_fetch", "continuation_token", "_first", "_waiting", "_done")

    def __init__(self, fetch, token):
        self._fetch = fetch
        self.continuation_token = token
        self._first = self._waiting = None
        self._done = False

    def __iter__(self):
        return self

    # Why: one request, kept until the loop takes its hits
    def _response(self):
        if self._waiting is None:
            self._waiting = self._fetch(self.continuation_token)
            self._first = self._first or self._waiting
        return self._waiting

    def __next__(self):
        if self._done:
            raise StopIteration
        response = self._response()
        self._waiting = None
        self.continuation_token = response["token"]
        self._done = self.continuation_token is None
        return iter(response["hits"])

    def _fact(self, name):
        if self._first is None:
            self._response()
        return self._first[name]

    def get_count(self):
        return self._fact("count")

    def get_facets(self):
        return self._fact("facets")

    def get_coverage(self):
        return self._fact("coverage")

    def get_answers(self):
        return None


class SearchItemPaged:
    """The results of a search: iterate the documents once, or `by_page()`."""

    __slots__ = ("_fetch", "_pages", "_items")

    def __init__(self, fetch):
        self._fetch = fetch
        self._pages = self._items = None

    def _first(self):
        if self._pages is None:
            self._pages = _SearchPages(self._fetch, None)
        return self._pages

    def __iter__(self):
        return self

    # Why one walk: the SDK's result is an iterator, so a second loop over it finds nothing more
    def __next__(self):
        if self._items is None:
            self._items = (hit for page in self._first() for hit in page)
        return next(self._items)

    def by_page(self, continuation_token=None):
        return self._first() if continuation_token is None else _SearchPages(self._fetch, continuation_token)

    def get_count(self):
        return self._first().get_count()

    def get_facets(self):
        return self._first().get_facets()

    def get_coverage(self):
        return self._first().get_coverage()

    def get_answers(self):
        return None


# Why: the values the SDK's encoder writes beyond JSON's own
def _encode(value):
    if isinstance(value, _dt.datetime):
        return value.isoformat() + ("" if value.tzinfo else "Z")
    if isinstance(value, _dt.date):
        return value.isoformat()
    raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")


def _json(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False, default=_encode)


# Why: `select`, `search_fields` and `order_by` are lists; one comma-separated string is read the same way
def _list(value):
    if value is None:
        return None
    return [v.strip() for v in value.split(",")] if isinstance(value, str) else [str(v) for v in value]


def _plain(value):
    return getattr(value, "value", value)


# Why checked on the client: the part parses these as text, and the reader's line is where the mistake is
def _text(value, name):
    if value is not None and not isinstance(value, str):
        raise TypeError(f"{name} must be a string")
    return value


class _Client:
    """What the clients share. Why `_io` on a per-world subclass: (find, parts, call), closures only."""

    __slots__ = ()

    def _request(self, index, op, params):
        """One call to the part that holds `index`, its errors as the SDK raises them."""
        part = self._io[0](index)
        if part is None:
            raise error(404, "ResourceNotFound", f"No index with the name '{index}' was found in the service.")
        try:
            return self._io[2](part, f"az.{op}", (), {"index": index, **params})
        except RequestError as err:
            raise error(400, "InvalidRequestParameter", err.info["error"]["reason"]) from None
        except NotFoundError:
            raise error(404, "ResourceNotFound", f"No index with the name '{index}' was found.") from None
        except SearchConnectionTimeout as err:
            raise ServiceResponseTimeoutError(f"Read timed out. ({err})") from None
        except SearchConnectionError:
            raise error(503, "ServiceUnavailable", "The search service is unavailable.") from None

    # Why: samples close their clients; nothing is held
    def close(self):
        return None

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return None

    def _refuse(self, method, where, args, kwargs):
        name = args[0] if args else kwargs.get("name") or kwargs.get("index_name")
        name = name if isinstance(name, str) else getattr(name, "name", None)
        part = self._io[0](name) if isinstance(name, str) else None
        return refusal(method, where, part, part is not None)


class SearchClient(_Client):
    __slots__ = ("_index_name", "credential")

    # Why the SDK's argument order: (endpoint, index_name, credential)
    def __init__(self, endpoint=None, index_name=None, credential=None, **kwargs):
        if not index_name:
            raise ValueError("index_name is required")
        self._index_name = index_name
        self.credential = credential

    def _call(self, op, params):
        return self._request(self._index_name, op, params)

    # Why split when too large: the SDK halves a batch the service refuses with 413
    def _send(self, actions):
        text = _json(actions)
        if len(text.encode("utf-8")) > _MAX_REQUEST:
            if len(actions) == 1:
                raise RequestEntityTooLargeError("The request is too large: an indexing request is at most 16 MB.")
            half = round(len(actions) / 2)
            return self._send(actions[:half]) + self._send(actions[half:])
        return [IndexingResult(r) for r in self._call("index", {"actions": text})]

    @options()
    def index_documents(self, batch):
        actions = batch["value"] if isinstance(batch, Mapping) else batch.actions
        return self._send([dict(a) for a in actions]) if actions else []

    @options()
    def upload_documents(self, documents):
        return self._send([{**d, "@search.action": "upload"} for d in documents]) if documents else []

    @options()
    def delete_documents(self, documents):
        return self._send([{**d, "@search.action": "delete"} for d in documents]) if documents else []

    @options()
    def merge_documents(self, documents):
        return self._send([{**d, "@search.action": "merge"} for d in documents]) if documents else []

    @options()
    def merge_or_upload_documents(self, documents):
        return self._send([{**d, "@search.action": "mergeOrUpload"} for d in documents]) if documents else []

    @options("query_source_authorization enable_elevated_read selected_fields")
    def get_document(self, key, **kw):
        found = self._call("get", {"key": str(key), "select": _list(kw.get("selected_fields"))})
        if found is None:
            raise error(404, "ResourceNotFound", "Document not found.")
        return LookupDocument(found)

    @options()
    def get_document_count(self):
        return self._call("count", {})

    @options("include_total_count facets filter highlight_fields highlight_post_tag highlight_pre_tag minimum_coverage "
             "more_like_this order_by query_type scoring_parameters scoring_profile semantic_query search_fields "
             "search_mode query_answer query_answer_count query_answer_threshold query_caption "
             "query_caption_highlight_enabled semantic_configuration_name select skip top scoring_statistics "
             "session_id vector_queries vector_filter_mode semantic_error_mode semantic_max_wait_in_milliseconds "
             "debug query_source_authorization enable_elevated_read")
    def search(self, search_text=None, **kw):
        if kw.get("vector_queries"):
            raise HttpResponseError(_NO_VECTORS)
        query_type = _plain(kw.get("query_type")) or "simple"
        if query_type == "semantic" or any(kw.get(n) for n in (
                "semantic_query", "semantic_configuration_name", "query_answer", "query_caption")):
            raise HttpResponseError(_NO_SEMANTIC)
        for name in ("scoring_profile", "scoring_parameters", "more_like_this"):
            if kw.get(name):
                raise HttpResponseError(f"{name} is not simulated")
        highlight = kw.get("highlight_fields")
        request = {
            "text": _text(search_text, "search_text"), "full": query_type == "full", "mode": _plain(kw.get("search_mode")),
            "fields": _list(kw.get("search_fields")), "filter": _text(kw.get("filter"), "filter"),
            "order_by": _list(kw.get("order_by")), "select": _list(kw.get("select")),
            "facets": None if kw.get("facets") is None else [str(f) for f in kw["facets"]],
            "top": kw.get("top"), "skip": kw.get("skip"), "count": bool(kw.get("include_total_count")),
            # Why "field-3" keeps only the name: the number limits fragments, which are few here anyway
            "highlight": None if not highlight else [h.rsplit("-", 1)[0] if h.rsplit("-", 1)[-1].isdigit() else h
                                                     for h in _list(highlight)],
            "pre": kw.get("highlight_pre_tag"), "post": kw.get("highlight_post_tag")}
        coverage = None if kw.get("minimum_coverage") is None else 100.0

        def fetch(token):
            page = request
            if token is not None:
                try:
                    page = {**request, **json.loads(base64.b64decode(token))["nextPageParameters"]}
                except (ValueError, KeyError, TypeError):
                    raise error(400, "InvalidRequestParameter", "Invalid continuation token") from None
            reply = self._call("search", page)
            for hit in reply["hits"]:
                hit.update({"@search.reranker_score": None, "@search.captions": None,
                            "@search.document_debug_info": None, "@search.reranker_boosted_score": None})
            following = None if reply["more"] is None else base64.b64encode(
                json.dumps({"nextPageParameters": reply["more"]}).encode("utf-8"))
            return {"hits": reply["hits"], "count": reply["count"], "facets": reply["facets"], "coverage": coverage,
                    "token": following}

        return SearchItemPaged(fetch)

    @options("filter use_fuzzy_matching highlight_post_tag highlight_pre_tag minimum_coverage order_by search_fields "
             "select top")
    def suggest(self, search_text, suggester_name, **kw):
        found = self._call("suggest", {
            "text": _text(search_text, "search_text"), "suggester": suggester_name,
            "filter": _text(kw.get("filter"), "filter"), "top": kw.get("top"),
            "fuzzy": kw.get("use_fuzzy_matching"), "fields": _list(kw.get("search_fields")),
            "select": _list(kw.get("select")), "order_by": _list(kw.get("order_by")),
            "pre": kw.get("highlight_pre_tag"), "post": kw.get("highlight_post_tag")})
        return [SuggestResult(r) for r in found]

    @options("mode filter use_fuzzy_matching highlight_post_tag highlight_pre_tag minimum_coverage search_fields top")
    def autocomplete(self, search_text, suggester_name, **kw):
        found = self._call("autocomplete", {
            "text": _text(search_text, "search_text"), "suggester": suggester_name,
            "filter": _text(kw.get("filter"), "filter"), "top": kw.get("top"),
            "mode": _plain(kw.get("mode")), "fuzzy": kw.get("use_fuzzy_matching"),
            "fields": _list(kw.get("search_fields")), "pre": kw.get("highlight_pre_tag"),
            "post": kw.get("highlight_post_tag")})
        return [AutocompleteItem(r) for r in found]


class SearchIndexClient(_Client):
    __slots__ = ("credential",)

    def __init__(self, endpoint=None, credential=None, **kwargs):
        self.credential = credential

    # Why the one run-time operation here: it shows how a text is split into tokens
    @options()
    def analyze_text(self, index_name, analyze_request):
        if not isinstance(analyze_request, Mapping):
            raise TypeError("analyze_request is an AnalyzeTextOptions")
        found = self._request(index_name, "analyze", {
            "text": analyze_request.get("text"),
            "analyzer": _plain(analyze_request.get("analyzer") or analyze_request.get("tokenizer"))})
        return AnalyzeResult([AnalyzedTokenInfo(t) for t in found])


class SearchIndexerClient(_Client):
    __slots__ = ("credential",)

    def __init__(self, endpoint=None, credential=None, **kwargs):
        self.credential = credential


management(SearchIndexClient, "create_alias create_index create_knowledge_base create_knowledge_source "
                              "create_or_update_alias create_or_update_index create_or_update_knowledge_base "
                              "create_or_update_knowledge_source create_or_update_synonym_map create_synonym_map "
                              "delete_alias delete_index delete_knowledge_base delete_knowledge_source "
                              "delete_knowledge_source_file delete_synonym_map get_alias get_index "
                              "get_index_statistics get_knowledge_base get_knowledge_source "
                              "get_knowledge_source_status get_search_client get_service_statistics get_synonym_map "
                              "get_synonym_map_names get_synonym_maps list_alias_names list_aliases list_index_names "
                              "list_index_stats_summary list_indexes list_knowledge_bases list_knowledge_source_files "
                              "list_knowledge_sources list_synonym_maps update_knowledge_source_file "
                              "upload_knowledge_source_file_multipart", _WHERE)
management(SearchIndexerClient, "create_data_source_connection create_indexer "
                                "create_or_update_data_source_connection create_or_update_indexer "
                                "create_or_update_skillset create_skillset delete_data_source_connection "
                                "delete_indexer delete_skillset get_data_source_connection "
                                "get_data_source_connection_names get_data_source_connections get_indexer "
                                "get_indexer_names get_indexer_status get_indexers get_skillset get_skillset_names "
                                "get_skillsets list_data_source_connections list_indexers list_skillsets reset_indexer "
                                "resync run_indexer", _WHERE)


def build(find, parts, call):
    """The clients of one world."""
    bound = {"__slots__": (), "_io": (find, parts, call)}
    return {cls.__name__: type(cls.__name__, (cls,), dict(bound))
            for cls in (SearchClient, SearchIndexClient, SearchIndexerClient)}


# Why one list: these need no world
PLAIN = (QueryType, SearchMode, AutocompleteMode, IndexActionType, RequestEntityTooLargeError, VectorizedQuery,
         VectorizableTextQuery, IndexingResult, AutocompleteItem, SuggestResult, LookupDocument, IndexAction,
         IndexDocumentsBatch, AnalyzeTextOptions, AnalyzedTokenInfo, AnalyzeResult, SearchItemPaged)
