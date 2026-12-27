"""`from katta.gcp import discoveryengine_v1`: google-cloud-discoveryengine 0.20 (Agent Search) over the search part
(23-LLD-JUDGE-PLAN.md section 13).

A data store (or an app/engine named after it) is an index of a search part, found by the id in the resource name, also
written with hyphens. Documents are structured data; the part's file says which fields are searched and filtered. One
client request is one call of the part.

What needs an AI model (answers, conversations, sessions, recommendations, summaries, extractive answers) is refused
with a message until models exist here. Not simulated either, each with a message: website and unstructured content,
boosting, ranking expressions, geo filters, importing from anything but inline_source.
"""

import json
import re
import types
from datetime import timezone

from ...errors import ConflictError, NotFoundError, SearchConnectionTimeout, TransportError
from .. import common as shared
from . import common, errors

_AI = ("this needs an AI model (answers, conversations, sessions, summaries and recommendations are written by one), and "
       "AI models are not simulated here yet: use SearchServiceClient.search and put the reply together in code")
# Why: the documented page sizes, default then maximum (SearchRequest and ListDocumentsRequest in the SDK)
_SEARCH_PAGE, _LIST_PAGE, _FACETS = (50, 100), (100, 1000), (20, 300)
# Why this list: the event types of the User events documentation
_EVENTS = frozenset("search view-item view-item-list view-home-page view-category-page add-to-cart purchase media-play "
                    "media-complete".split())
# Why 300: Agent Search's default "search requests per minute per project per location" quota; over it Google answers 429
_SEARCHES_PER_MINUTE = 300
_STORE = re.compile(r"(?:^|/)(?:dataStores|engines)/([^/]+)")
_DOCUMENT = re.compile(r"(?:^|/)dataStores/([^/]+)/branches/[^/]+/documents/([^/]+)$")
_CAMEL = re.compile(r"(?<!^)(?=[A-Z])")

_SEARCH_FIELDS = ("serving_config branch query page_categories image_query page_size page_token offset "
                  "one_box_page_size data_store_specs num_results_per_data_store filter canonical_filter order_by "
                  "user_info language_code facet_specs boost_spec params query_expansion_spec spell_correction_spec "
                  "user_pseudo_id content_search_spec ranking_expression ranking_expression_backend safe_search "
                  "user_labels natural_language_query_understanding_spec search_as_you_type_spec display_spec "
                  "crowding_specs session session_spec relevance_threshold relevance_filter_spec relevance_score_spec "
                  "search_addon_spec custom_ranking_params entity")
# Why refused: each would change which documents come back or in what order, or needs a model
_SEARCH_REFUSED = ("image_query data_store_specs boost_spec ranking_expression crowding_specs session session_spec "
                   "natural_language_query_understanding_spec relevance_threshold relevance_filter_spec "
                   "custom_ranking_params num_results_per_data_store").split()
_ADVANCED_FIELDS = ("completion_config query query_model user_pseudo_id user_info include_tail_suggestions boost_spec "
                    "suggestion_types suggestion_type_specs experiment_ids")

# Why each with its fields: code passes them by name, and must reach the message rather than a TypeError
_AI_CALLS = {
    "answer_query": "serving_config query session safety_spec related_questions_spec grounding_spec "
                    "answer_generation_spec search_spec query_understanding_spec asynchronous_mode "
                    "user_pseudo_id user_labels end_user_spec",
    "converse_conversation": "name query serving_config conversation safe_search user_labels summary_spec filter "
                             "boost_spec",
    "create_conversation": "parent conversation",
    "create_session": "parent session session_id",
    "delete_conversation": "name",
    "delete_session": "name",
    "get_answer": "name",
    "get_conversation": "name",
    "get_session": "name include_answer_details",
    "list_conversations": "parent page_size page_token filter order_by",
    "list_sessions": "parent page_size page_token filter order_by",
    "stream_answer_query": "serving_config query session safety_spec related_questions_spec grounding_spec "
                           "answer_generation_spec search_spec query_understanding_spec asynchronous_mode "
                           "user_pseudo_id user_labels end_user_spec",
    "update_conversation": "conversation update_mask",
    "update_session": "session update_mask",
    "recommend": "serving_config user_event page_size filter validate_only params user_labels",
}


def translate(err):
    """The search part's error (opensearch-py's) as the Google client raises it."""
    if isinstance(err, SearchConnectionTimeout):
        return errors.DeadlineExceeded("Deadline Exceeded")
    if isinstance(err, NotFoundError):
        cls = errors.NotFound
    elif isinstance(err, ConflictError):
        cls = errors.AlreadyExists
    elif err.status_code == "N/A":
        return errors.ServiceUnavailable(str(err))
    else:
        cls = errors.InvalidArgument
    info = err.info if isinstance(err.info, dict) else {}
    return cls(info.get("error", {}).get("reason") or str(err.error))


class _Proto(common.Message):
    """A message of the API: named fields, nothing else."""


def _proto(name, fields, types_=None, /, **nested):
    """A message class: its fields (lists and maps start empty), the messages of its fields, its nested classes."""
    defaults = {}
    for field in fields.split():
        key = field.rstrip("*")
        defaults[key] = list if field.endswith("*") else None
    return type(name, (_Proto,), {"_fields": defaults, "_types": types_ or {}, **nested})


def _enum(name, values):
    return common.Enum(name, values.split(), start=0)


def _messages():
    """The request and resource messages the samples build."""
    search_info = _proto("SearchInfo", "search_query order_by offset")
    document_info = _proto("DocumentInfo", "id name uri quantity promotion_ids* joined conversion_value")
    page_info = _proto("PageInfo", "pageview_id page_category uri referrer_uri")
    completion_info = _proto("CompletionInfo", "selected_suggestion selected_position")
    transaction_info = _proto("TransactionInfo", "value currency transaction_id tax cost discount_value")
    user_info = _proto("UserInfo", "user_id user_agent time_zone precise_location")
    event = _proto("UserEvent", "event_type conversion_type user_pseudo_id engine data_store event_time user_info "
                   "direct_user_request session_id page_info attribution_token filter documents* panel search_info "
                   "completion_info transaction_info tag_ids* promotion_ids* attributes media_info panels* feedback "
                   "entity", {"search_info": search_info, "documents": document_info, "page_info": page_info,
                              "completion_info": completion_info, "transaction_info": transaction_info,
                              "user_info": user_info})
    content = _proto("Content", "raw_bytes uri mime_type")
    document = _proto("Document", "name id schema_id struct_data json_data content parent_document_id "
                      "derived_struct_data acl_info index_time index_status", {"content": content}, Content=content)
    facet_key = _proto("FacetKey", "key intervals* restricted_values* prefixes* contains* case_insensitive order_by")
    facet_spec = _proto("FacetSpec", "facet_key limit excluded_filter_keys* enable_dynamic_position",
                        {"facet_key": facet_key}, FacetKey=facet_key)
    snippet = _proto("SnippetSpec", "max_snippet_count reference_only return_snippet")
    summary = _proto("SummarySpec", "summary_result_count include_citations model_prompt_spec model_spec language_code")
    extractive = _proto("ExtractiveContentSpec", "max_extractive_answer_count max_extractive_segment_count")
    contents = _proto("ContentSearchSpec", "snippet_spec summary_spec extractive_content_spec search_result_mode "
                      "chunk_spec", {"snippet_spec": snippet, "summary_spec": summary,
                                     "extractive_content_spec": extractive},
                      SnippetSpec=snippet, SummarySpec=summary, ExtractiveContentSpec=extractive)
    expansion = _proto("QueryExpansionSpec", "condition pin_unexpanded_results",
                       Condition=_enum("Condition", "CONDITION_UNSPECIFIED DISABLED AUTO"))
    spelling = _proto("SpellCorrectionSpec", "mode", Mode=_enum("Mode", "MODE_UNSPECIFIED SUGGESTION_ONLY AUTO"))
    boost = _proto("BoostSpec", "condition_boost_specs*")
    search = _proto("SearchRequest", _SEARCH_FIELDS.replace("facet_specs", "facet_specs*"),
                    {"facet_specs": facet_spec, "content_search_spec": contents,
                     "query_expansion_spec": expansion, "spell_correction_spec": spelling},
                    FacetSpec=facet_spec, ContentSearchSpec=contents, QueryExpansionSpec=expansion,
                    SpellCorrectionSpec=spelling, BoostSpec=boost)
    inline_documents = _proto("InlineSource", "documents*", {"documents": document})
    imports = _proto("ImportDocumentsRequest", "parent inline_source gcs_source bigquery_source fhir_store_source "
                     "spanner_source cloud_sql_source firestore_source alloy_db_source bigtable_source error_config "
                     "reconciliation_mode update_mask auto_generate_ids id_field force_refresh_content",
                     {"inline_source": inline_documents}, InlineSource=inline_documents,
                     ReconciliationMode=_enum("ReconciliationMode",
                                              "RECONCILIATION_MODE_UNSPECIFIED INCREMENTAL FULL"))
    inline_events = _proto("InlineSource", "user_events*", {"user_events": event})
    event_imports = _proto("ImportUserEventsRequest", "parent inline_source gcs_source bigquery_source error_config",
                           {"inline_source": inline_events}, InlineSource=inline_events)
    plain = {
        "PurgeDocumentsRequest": "parent filter gcs_source inline_source error_config force",
        "PurgeUserEventsRequest": "parent filter force",
        "CompleteQueryRequest": "data_store query query_model user_pseudo_id include_tail_suggestions",
        "AdvancedCompleteQueryRequest": _ADVANCED_FIELDS,
        "GetDocumentRequest": "name", "DeleteDocumentRequest": "name",
        "ListDocumentsRequest": "parent page_size page_token",
        "CreateDocumentRequest": "parent document document_id",
        "UpdateDocumentRequest": "document allow_missing update_mask",
        "WriteUserEventRequest": "parent user_event write_async",
        "CollectUserEventRequest": "parent user_event uri ets",
    }
    return {"SearchRequest": search, "Document": document, "UserEvent": event, "SearchInfo": search_info,
            "DocumentInfo": document_info, "PageInfo": page_info, "CompletionInfo": completion_info,
            "TransactionInfo": transaction_info, "UserInfo": user_info, "ImportDocumentsRequest": imports,
            "ImportUserEventsRequest": event_imports,
            **{name: _proto(name, fields) for name, fields in plain.items()}}


def _get(message, name, default=None):
    """A field of a message given as a message or a dict."""
    if message is None:
        return default
    value = message.get(name) if isinstance(message, dict) else getattr(message, name, None)
    return default if value is None else value


def _plain(value):
    """A message as plain dicts and lists, only the fields that were set."""
    if isinstance(value, common.Message):
        value = value.as_dict()
    if isinstance(value, dict):
        return {k: _plain(v) for k, v in value.items() if v is not None and v != []}
    if isinstance(value, (list, tuple)):
        return [_plain(v) for v in value]
    return value


class _Operation:
    """A long-running operation that is done: the part did the work in the request."""

    # Why the SDK's methods: code calls result(), then reads metadata
    def __init__(self, name, response, metadata):
        self.operation = types.SimpleNamespace(name=name)
        self.metadata, self._response = metadata, response

    def result(self, timeout=None, retry=None):
        return self._response

    def done(self, retry=None):
        return True

    def running(self):
        return False

    def add_done_callback(self, fn):
        fn(self)


def _refused(cls, name, fields):
    """A method that exists and says an AI model is needed."""

    def refused(self, request=None, **kwargs):
        raise errors.MethodNotImplemented(f"{name}: {_AI}")

    refused.__name__ = name
    setattr(cls, name, _with_fields(fields)(refused))


def _with_fields(fields):
    """The signature of a method that takes `request=` or these fields."""
    return shared.options(fields, "retry timeout metadata")


def build(world, new_datetime, now_ms):
    """{name: module} of `discoveryengine_v1` for one world."""

    def stores(parts, name):
        found = []
        for n, part in parts:
            found.extend((n, index) for index in (name, name.replace("-", "_")) if index in part.indexes)
        return list(dict.fromkeys(found))

    def fail(why, message):
        cls = {"duplicate": errors.InvalidArgument, "nothing": errors.NotFound}.get(why, errors.GoogleAPICallError)
        return cls(message)

    find, parts, call = shared.road(world, "gcp", "search-engine", "data store", "search", stores, fail, translate,
                                    catch=(TransportError,))
    message = _messages()
    # Why one counter for the world: the quota is per project and location, shared by every data store
    quota = [None, 0]

    # Why only the drawn service: a basic search part has no Google quota
    def spend_search(resource):
        found = find(store_of(resource))
        if found is None or world.component_of(found[0]) != "gcp.agent-search":
            return
        minute = now_ms() // 60_000
        if minute != quota[0]:
            quota[:] = minute, 0
        if quota[1] >= _SEARCHES_PER_MINUTE:
            raise errors.ResourceExhausted("Quota exceeded for search requests per minute per project")
        quota[1] += 1

    def clock():
        return new_datetime.fromtimestamp(now_ms() / 1000, tz=timezone.utc)

    def store_of(resource):
        found = _STORE.search(str(resource or ""))
        if found is None:
            raise errors.InvalidArgument(f"Invalid resource name {resource!r}: it holds no data store or engine")
        return found[1]

    # Why one road: every operation names its data store, and the store says which part and index
    def send(resource, op, **kwargs):
        name = store_of(resource)
        found = find(name)
        if found is None:
            raise errors.NotFound(f"DataStore {name!r} not found: declare the index {name!r} in a search part's file")
        return call(found[0], f"gcp.{op}", (), {"index": found[1], **kwargs})

    def given(request, fields, flat):
        flat = {k: v for k, v in flat.items() if k not in ("retry", "timeout", "metadata")}
        return common.request(request, fields, **flat)

    def page_size_of(value, limits):
        default, most = limits
        if value is not None and value < 0:
            raise errors.InvalidArgument("page_size must not be negative")
        return min(value or default, most)

    def offset_of(token, offset=None):
        try:
            return int(token) if token else offset or 0
        except ValueError:
            raise errors.InvalidArgument("Invalid page_token") from None

    # ---- documents --------------------------------------------------------------------------------------------------
    def data_of(document):
        """(struct data as JSON text) of a document a request carries."""
        if _get(document, "content") is not None:
            raise errors.MethodNotImplemented("only structured data is simulated: give struct_data or json_data, not "
                                              "content")
        struct, text = _get(document, "struct_data"), _get(document, "json_data")
        if text:
            try:
                struct = json.loads(text)
            except ValueError:
                raise errors.InvalidArgument("json_data is not valid JSON") from None
        if not isinstance(struct, dict):
            raise errors.InvalidArgument("a document needs struct_data or json_data holding an object")
        try:
            return json.dumps(struct)
        except (TypeError, ValueError):
            raise errors.InvalidArgument("struct_data holds a value that is not JSON") from None

    def document_of(parent, doc_id, text):
        data = json.loads(text)
        return message["Document"](name=f"{parent}/documents/{doc_id}", id=doc_id, struct_data=data,
                                   json_data=json.dumps(data), derived_struct_data={})

    def valid_id(doc_id):
        if not isinstance(doc_id, str) or not re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_-]{0,127}", doc_id):
            raise errors.InvalidArgument(f"Invalid document id {doc_id!r}: up to 128 letters, digits, '-' and '_'")
        return doc_id

    def named(name):
        found = _DOCUMENT.search(str(name or ""))
        if found is None:
            raise errors.InvalidArgument(f"Invalid document name {name!r}")
        return found[2], str(name).rsplit("/documents/", 1)[0]

    # ---- user events ------------------------------------------------------------------------------------------------
    def event_of(event):
        data = _plain(event)
        kind, user = data.get("event_type"), data.get("user_pseudo_id")
        if kind not in _EVENTS:
            raise errors.InvalidArgument(f"Invalid event_type {kind!r}: one of {', '.join(sorted(_EVENTS))}")
        if not user:
            raise errors.InvalidArgument("user_pseudo_id is required")
        data.setdefault("event_time", clock())
        data["event_time"] = str(data["event_time"])
        return data

    def put_events(parent, events):
        try:
            text = json.dumps(events)
        except (TypeError, ValueError):
            raise errors.InvalidArgument("the user event holds a value that is not JSON") from None
        send(parent, "event", events=text)

    class _Client:
        """Why any arguments: no credential, project or endpoint changes anything here."""

        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

        # Why these: the SDK builds resource names with them
        @staticmethod
        def common_location_path(project, location):
            return f"projects/{project}/locations/{location}"

        @staticmethod
        def data_store_path(project, location, data_store):
            return f"projects/{project}/locations/{location}/dataStores/{data_store}"

        @staticmethod
        def engine_path(project, location, collection, engine):
            return f"projects/{project}/locations/{location}/collections/{collection}/engines/{engine}"

        @staticmethod
        def branch_path(project, location, data_store, branch):
            return f"projects/{project}/locations/{location}/dataStores/{data_store}/branches/{branch}"

        @staticmethod
        def document_path(project, location, data_store, branch, document):
            return (f"projects/{project}/locations/{location}/dataStores/{data_store}/branches/{branch}"
                    f"/documents/{document}")

        @staticmethod
        def serving_config_path(project, location, data_store, serving_config):
            return (f"projects/{project}/locations/{location}/dataStores/{data_store}/servingConfigs/"
                    f"{serving_config}")

        def _refuse(self, method, where, args, kwargs):
            every = parts()
            return common.refusal(method, where, every[0] if every else None, False)

    # ---- search -----------------------------------------------------------------------------------------------------
    def searched(q, token):
        """One page of a search."""
        for name in _SEARCH_REFUSED:
            if q.get(name):
                raise errors.MethodNotImplemented(f"{name} is not simulated" + (
                    ": " + _AI if name in ("session", "session_spec", "natural_language_query_understanding_spec")
                    else ""))
        content = q.get("content_search_spec")
        for name in ("summary_spec", "extractive_content_spec", "chunk_spec"):
            if _get(content, name) is not None:
                raise errors.MethodNotImplemented(f"content_search_spec.{name}: {_AI}")
        facets = []
        for spec in q.get("facet_specs") or ():
            key = _get(spec, "facet_key")
            if _get(key, "intervals") or _get(key, "restricted_values") or _get(key, "prefixes"):
                raise errors.MethodNotImplemented("facet intervals, restricted_values and prefixes are not simulated")
            if not _get(key, "key"):
                raise errors.InvalidArgument("facet_specs needs facet_key.key")
            facets.append((_get(key, "key"), min(_get(spec, "limit") or _FACETS[0], _FACETS[1])))
        size = page_size_of(q.get("page_size"), _SEARCH_PAGE)
        # Why: the API documents INVALID_ARGUMENT for a negative offset
        if (q.get("offset") or 0) < 0:
            raise errors.InvalidArgument("offset must not be negative")
        spend_search(q.get("serving_config"))
        start = offset_of(token, q.get("offset"))
        order = [o.strip() for o in (q.get("order_by") or "").split(",") if o.strip()]
        reply = send(q.get("serving_config"), "search", query=q.get("query") or "", filter=q.get("filter") or "",
                     order_by=order, facets=facets, offset=start, size=size, user=q.get("user_pseudo_id"))
        # Why the data store's name also for an engine: a document belongs to a data store
        config = q.get("serving_config")
        branch = (f"{re.split('/(?:collections|dataStores|engines)/', config)[0]}/dataStores/{store_of(config)}"
                  "/branches/0")
        results = [types.SimpleNamespace(id=doc_id, document=document_of(branch, doc_id, text))
                   for doc_id, text in reply["hits"]]
        found = [types.SimpleNamespace(key=key, values=[
            types.SimpleNamespace(value=str(v["value"]).lower() if type(v["value"]) is bool else str(v["value"]),
                                  count=v["count"]) for v in values]) for key, values in reply["facets"]]
        end = start + len(results)
        return common.Page(results=results, facets=found, total_size=reply["total"], corrected_query="",
                           attribution_token="katta", redirect_uri="", summary=None,
                           next_page_token=str(end) if results and end < reply["total"] else "")

    class SearchServiceClient(_Client):
        @_with_fields(_SEARCH_FIELDS)
        def search(self, request=None, **kwargs):
            q = given(request, _SEARCH_FIELDS, kwargs)
            return common.Pager(lambda token: searched(q, token), "results", q.get("page_token"))

        @_with_fields(_SEARCH_FIELDS)
        def search_lite(self, request=None, **kwargs):
            q = given(request, _SEARCH_FIELDS, kwargs)
            return common.Pager(lambda token: searched(q, token), "results", q.get("page_token"))

    class DocumentServiceClient(_Client):
        def create_document(self, request=None, *, parent=None, document=None, document_id=None, retry=None,
                            timeout=None, metadata=()):
            q = common.request(request, "parent document document_id", parent=parent, document=document,
                               document_id=document_id)
            doc_id = valid_id(q.get("document_id"))
            text = data_of(q.get("document"))
            send(q.get("parent"), "write", mode="create", docs=[(doc_id, text)])
            return document_of(q["parent"], doc_id, text)

        def get_document(self, request=None, *, name=None, retry=None, timeout=None, metadata=()):
            q = common.request(request, "name", name=name)
            doc_id, parent = named(q.get("name"))
            return document_of(parent, doc_id, send(q["name"], "get", id=doc_id))

        def update_document(self, request=None, *, document=None, update_mask=None, retry=None,
                            timeout=None, metadata=()):
            q = common.request(request, "document allow_missing update_mask", document=document,
                               update_mask=update_mask)
            paths = _get(q.get("update_mask"), "paths") or []
            if any(p not in ("struct_data", "json_data") for p in paths):
                raise errors.MethodNotImplemented("update_mask paths inside the data are not simulated: send the whole "
                                                  "document")
            doc_id, parent = named(_get(q.get("document"), "name"))
            text = data_of(q.get("document"))
            send(parent, "write", mode="update", docs=[(doc_id, text)], allow_missing=bool(q.get("allow_missing")))
            return document_of(parent, doc_id, text)

        def delete_document(self, request=None, *, name=None, retry=None, timeout=None, metadata=()):
            q = common.request(request, "name", name=name)
            doc_id, parent = named(q.get("name"))
            send(parent, "write", mode="delete", docs=[(doc_id, None)])

        def list_documents(self, request=None, *, parent=None, retry=None,
                           timeout=None, metadata=()):
            q = common.request(request, "parent page_size page_token", parent=parent)
            size = page_size_of(q.get("page_size"), _LIST_PAGE)

            def fetch(token):
                start = offset_of(token)
                reply = send(q.get("parent"), "list", offset=start, size=size)
                return common.Page(documents=[document_of(q["parent"], i, text) for i, text in reply["docs"]],
                                   next_page_token=str(start + size) if reply["more"] else "")

            return common.Pager(fetch, "documents", q.get("page_token"))

        @_with_fields("parent inline_source gcs_source bigquery_source fhir_store_source spanner_source "
                      "cloud_sql_source firestore_source alloy_db_source bigtable_source error_config "
                      "reconciliation_mode update_mask auto_generate_ids id_field force_refresh_content")
        def import_documents(self, request=None, **kwargs):
            q = given(request, " ".join(message["ImportDocumentsRequest"]._fields), kwargs)
            source = q.get("inline_source")
            if source is None:
                raise errors.MethodNotImplemented("only inline_source is simulated: read the data in code and pass the "
                                                  "documents")
            if q.get("update_mask") or q.get("auto_generate_ids"):
                raise errors.MethodNotImplemented("update_mask and auto_generate_ids are not simulated")
            docs = [(valid_id(_get(d, "id") or str(_get(d, "name", "")).rsplit("/", 1)[-1]), data_of(d))
                    for d in _get(source, "documents", ())]
            mode = q.get("reconciliation_mode")
            full = mode in (2, "FULL")
            reply = send(q.get("parent"), "write", mode="full" if full else "import", docs=docs)
            failed = [types.SimpleNamespace(code=3, message=text) for text in reply["errors"]]
            counts = types.SimpleNamespace(success_count=len(docs) - len(failed), failure_count=len(failed),
                                           total_count=len(docs), create_time=clock(), update_time=clock())
            return _Operation(f"{q['parent']}/operations/import-documents",
                              types.SimpleNamespace(error_samples=failed, error_config=None), counts)

        @_with_fields("parent filter gcs_source inline_source error_config force")
        def purge_documents(self, request=None, **kwargs):
            q = given(request, "parent filter gcs_source inline_source error_config force", kwargs)
            if q.get("filter") != "*":
                raise errors.MethodNotImplemented("only filter=\"*\" is simulated: delete the others by name")
            ids = send(q.get("parent"), "write", mode="purge", force=bool(q.get("force")))["ids"]
            sample = [f"{q['parent']}/documents/{i}" for i in ids[:100]]
            return _Operation(f"{q['parent']}/operations/purge-documents",
                              types.SimpleNamespace(purge_count=len(ids), purge_sample=sample), None)

        def batch_get_documents_metadata(self, request=None, *, parent=None, retry=None, timeout=None,
                                         metadata=()):
            raise errors.FailedPrecondition("batch_get_documents_metadata matches web pages and FHIR resources, and "
                                            "only structured data is simulated: use get_document")

    def complete(store, query, model):
        model = model or "document"
        if model not in ("document", "search-history", "user-event"):
            raise errors.MethodNotImplemented(f"query_model {model!r} is not simulated: document, search-history or "
                                              "user-event")
        if not query:
            raise errors.InvalidArgument("query is required")
        return send(store, "complete", query=query, model=model)

    class CompletionServiceClient(_Client):
        def complete_query(self, request=None, *, retry=None, timeout=None, metadata=()):
            q = common.request(request, "data_store query query_model user_pseudo_id include_tail_suggestions")
            found = complete(q.get("data_store"), q.get("query"), q.get("query_model"))
            return types.SimpleNamespace(tail_match_triggered=False, query_suggestions=[
                types.SimpleNamespace(suggestion=s, completable_field_paths=[]) for s in found])

        @_with_fields(_ADVANCED_FIELDS)
        def advanced_complete_query(self, request=None, **kwargs):
            q = given(request, _ADVANCED_FIELDS, kwargs)
            if q.get("boost_spec") or q.get("suggestion_type_specs") or q.get("suggestion_types"):
                raise errors.MethodNotImplemented("only query suggestions without boosting are simulated")
            found = complete(q.get("completion_config"), q.get("query"), q.get("query_model"))
            return types.SimpleNamespace(tail_match_triggered=False, people_suggestions=[], content_suggestions=[],
                                         recent_search_suggestions=[], query_suggestions=[
                                             types.SimpleNamespace(suggestion=s, completable_field_paths=[])
                                             for s in found])

    class UserEventServiceClient(_Client):
        def write_user_event(self, request=None, *, retry=None,
                             timeout=None, metadata=()):
            q = common.request(request, "parent user_event write_async")
            data = event_of(q.get("user_event"))
            put_events(q.get("parent"), [data])
            return message["UserEvent"](**{k: v for k, v in data.items()})

        def collect_user_event(self, request=None, *, retry=None,
                               timeout=None, metadata=()):
            q = common.request(request, "parent user_event uri ets")
            # Why renamed: this method takes the event as the browser's JSON, whose names are camelCase
            def snake(value):
                if isinstance(value, dict):
                    return {_CAMEL.sub("_", k).lower(): snake(v) for k, v in value.items()}
                return [snake(v) for v in value] if isinstance(value, list) else value

            try:
                data = snake(json.loads(q.get("user_event") or ""))
                assert isinstance(data, dict)
            except (ValueError, AssertionError):
                raise errors.InvalidArgument("user_event must be the event as a JSON object in a str") from None
            put_events(q.get("parent"), [event_of(data)])
            return types.SimpleNamespace(content_type="application/json", data=b"", extensions=[])

        @_with_fields("parent inline_source gcs_source bigquery_source error_config")
        def import_user_events(self, request=None, **kwargs):
            q = given(request, "parent inline_source gcs_source bigquery_source error_config", kwargs)
            if q.get("inline_source") is None:
                raise errors.MethodNotImplemented("only inline_source is simulated")
            events = [event_of(e) for e in _get(q["inline_source"], "user_events", ())]
            put_events(q.get("parent"), events)
            counts = types.SimpleNamespace(success_count=len(events), failure_count=0, create_time=clock(),
                                           update_time=clock())
            done = types.SimpleNamespace(error_samples=[], error_config=None, joined_events_count=len(events),
                                         unjoined_events_count=0)
            return _Operation(f"{q['parent']}/operations/import-user-events", done, counts)

        def purge_user_events(self, request=None, *, retry=None, timeout=None,
                              metadata=()):
            q = common.request(request, "parent filter force")
            if q.get("filter") != "*":
                raise errors.MethodNotImplemented("only filter=\"*\" is simulated")
            count = send(q.get("parent"), "purge_events", force=bool(q.get("force")))
            return _Operation(f"{q['parent']}/operations/purge-user-events",
                              types.SimpleNamespace(purge_count=count), None)

    class ConversationalSearchServiceClient(_Client):
        pass

    class RecommendationServiceClient(_Client):
        pass

    class DataStoreServiceClient(_Client):
        pass

    class EngineServiceClient(_Client):
        pass

    for name, fields in _AI_CALLS.items():
        _refused(RecommendationServiceClient if name == "recommend" else ConversationalSearchServiceClient, name,
                 fields)
    where = "data stores and apps are on the canvas, and their fields in the search part's file, {part}.yaml"
    operations = "cancel_operation get_operation list_operations"
    for cls, names in ((SearchServiceClient, operations), (DocumentServiceClient, operations),
                       (UserEventServiceClient, operations), (RecommendationServiceClient, operations),
                       (ConversationalSearchServiceClient, operations),
                       (CompletionServiceClient, operations + " import_completion_suggestions "
                        "import_suggestion_deny_list_entries purge_completion_suggestions "
                        "purge_suggestion_deny_list_entries"),
                       (DataStoreServiceClient, operations + " create_data_store delete_data_store get_data_store "
                        "get_iam_policy list_data_stores set_iam_policy update_data_store"),
                       (EngineServiceClient, operations + " create_engine delete_engine get_engine get_iam_policy "
                        "list_engines set_iam_policy update_engine")):
        shared.management(cls, names, where)
    public = {cls.__name__: cls for cls in (
        SearchServiceClient, DocumentServiceClient, CompletionServiceClient, UserEventServiceClient,
        ConversationalSearchServiceClient, RecommendationServiceClient, DataStoreServiceClient, EngineServiceClient)}
    return {"discoveryengine_v1": common.namespace("discoveryengine_v1", {**public, **message})}
