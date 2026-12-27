"""The search engine simulator: OpenSearch's document and search APIs (24-FORMATS.md section 7, Decision 2).

Replies have opensearch-py's shapes (`_index`, `_id`, `_version`, `result`, `hits.total.value`) and errors are its
TransportError classes with OpenSearch's error types. Near real time is kept (24 section 7.2): a write is visible to
get at once and to search only after a refresh, which runs every `refresh_interval` on the simulated clock, or at
once with `refresh=True`, or at the next tick with `refresh="wait_for"`.

The file is `<name>.yaml` (24 section 7.5):
    indexes:
      restaurants:
        fields:
          name:     {type: text}
          cuisine:  {type: keyword}
          rating:   {type: float}
        refresh_interval: 1s          # default from capacity.yaml (index_to_searchable_s)
"""

import base64
import json

from ..cloud import part_provider
from ..errors import (ConflictError, NotFoundError, RequestError, SearchConnectionError, SearchConnectionTimeout,
                      TransportError)
from .base import Failable, Part, Stateful, ms_to_us
from .registry import register
from .search_index import MappingFailure, SearchIndex
from .search_more import aggregate, highlight
from .search_query import Evaluator, QueryError, filtered, parse_sort, source_filter, sort_value, top
from .search_schema import parse_indexes

# Why OpenSearch's default max_result_window: from + size past it is refused, which teaches "use search_after".
_MAX_WINDOW = 10_000
# Why: OpenSearch counts hits exactly up to 10,000 by default, then reports "gte"
_TRACK_TOTAL_DEFAULT = 10_000
# Why one shard and one copy: replicas and shards are the engine's concern (L10); the reply keeps their real shape.
_SHARDS = {"total": 1, "successful": 1, "failed": 0}
# Why fixed: the primary term only changes when a primary fails over, which the simulator never does.
_PRIMARY_TERM = 1
# Why only these keys: the search body of the subset (24 section 7.2); others are refused by name or as unknown.
_BODY_KEYS = frozenset({"query", "size", "from", "sort", "_source", "track_total_hits", "aggs", "aggregations",
                        "highlight", "search_after"})
_REFUSED_BODY = {"suggest": "suggesters", "collapse": "field collapsing",
                 "post_filter": "post_filter", "script_fields": "script fields", "knn": "vector search",
                 "min_score": "min_score", "rescore": "rescoring"}


def _copy(v):
    """A deep copy of plain JSON. Why: the reader may change what it got back; the stored source must not change."""
    t = type(v)
    if t is dict:
        return {k: _copy(x) for k, x in v.items()}
    if t is list:
        return [_copy(x) for x in v]
    return v


def _merge(base, partial):
    """A partial document over the stored one: objects are merged key by key, everything else is replaced."""
    out = dict(base)
    for k, v in partial.items():
        out[k] = _merge(out[k], v) if isinstance(v, dict) and isinstance(out.get(k), dict) else v
    return out


def _info(status, etype, reason, **extra):
    """OpenSearch's error body: {"error": {root_cause, type, reason}, "status"}."""
    cause = {"type": etype, "reason": reason, **extra}
    return {"error": {"root_cause": [cause], **cause}, "status": status}


# Why: most refusals are 400s; one constructor keeps their body shape identical
def _request_error(etype, reason, **extra):
    return RequestError(400, etype, _info(400, etype, reason, **extra))


# Why: one simulated OpenSearch cluster holding the indexes of its file; Failable (kill, restart, slow) and Stateful
#   (flush, snapshot) are the fault and test hooks
@register("search-engine")
class SearchPart(Part, Failable, Stateful):
    # Why everything is checked here: a broken file stops the world with its line before any request runs.
    def __init__(self, name, spec, env):
        self.name = name
        self._clock = env.clock
        self._ids = env.rand.stream(f"search:{name}:ids")
        lat = env.latency
        self._read_us = ms_to_us(lat["read_ms"], "read_ms")
        self._write_us = ms_to_us(lat["write_ms"], "write_ms")
        self._timeout_ms = lat["timeout_ms"]
        self._refused_us = ms_to_us(lat["refused_ms"], "refused_ms")
        default_refresh = lat["refresh_ms"]
        if type(default_refresh) not in (int, float) or default_refresh <= 0:
            raise ValueError("latency refresh_ms must be a positive number of milliseconds")
        specs = parse_indexes(spec.get("config"), spec.get("lines"), int(default_refresh),
                              part_provider(spec) in (None, "azure"))
        # Why: an OpenSearch cluster maps unknown fields by itself; an Azure or Google index does not
        dynamic = part_provider(spec) in (None, "aws")
        self.indexes = {n: SearchIndex(s, dynamic) for n, s in specs.items()}
        self._stats = {"requests": 0, "searches": 0, "gets": 0, "writes": 0, "refreshes": 0, "docs_matched": 0,
                       "hits_returned": 0, "conflicts": 0, "errors": 0}
        # Why built once: the request path is one dict lookup; (handler, is_write) decides the latency.
        self._ops = {"index": (self._index, True), "get": (self._get, False), "delete": (self._delete, True),
                     "search": (self._search, False), "indices.refresh": (self._refresh, True),
                     "count": (self._count, False), "exists": (self._exists, False), "mget": (self._mget, False),
                     "update": (self._update, True), "bulk": (self._bulk, True),
                     "delete_by_query": (self._delete_by_query, True)}
        # Why None until a cloud library calls: what only Azure AI Search does lives in parts/search_native.py
        self._native = None

    # ---- the Part contract ------------------------------------------------------------------------------------
    def handle(self, request, ctx):
        op = request.op
        ctx.operation = op
        found = self._ops.get(op)
        if found is None and op.startswith("az."):
            # Why here and once: a design without a cloud library never loads it
            from .search_native import SearchNative
            self._native = SearchNative(self)
            self._ops.update(self._native.table())
            found = self._ops.get(op)
        elif found is None and op.startswith("gcp."):
            from .search_gcp import SearchGcp
            self._native = SearchGcp(self)
            self._ops.update(self._native.table())
            found = self._ops.get(op)
        if found is None:
            raise ValueError(f"the search part has no operation {op!r}")
        if self.down:
            # Why a refused connection at once: a stopped node refuses the socket; opensearch-py raises its
            # ConnectionError (its own retries are not simulated, the reader sees the final error).
            ctx.latency_us = self._refused_us
            self._stats["errors"] += 1
            raise SearchConnectionError("N/A", "[Errno 111] Connection refused",
                                        f"NewConnectionError(Failed to establish a new connection to {self.name}:9200)")
        handler, is_write = found
        total_us = (self._write_us if is_write else self._read_us) + self.extra_latency_ms * 1000
        if total_us > self._timeout_ms * 1000:
            # Why not applied: the deterministic rule of every part (a request the client gave up on did not happen).
            ctx.latency_us = self._timeout_ms * 1000
            self._stats["errors"] += 1
            raise self._timeout()
        ctx.latency_us = total_us
        kw = request.kwargs
        now = self._clock.now_ms
        ix = None
        # Why: each line of a bulk may name its own index
        if op == "bulk" or (op == "mget" and kw.get("index") is None):
            for each in self.indexes.values():
                each.catch_up(now)
                each.now_ms = now
        elif op != "indices.refresh" or kw.get("index") is not None:
            ix = self.indexes.get(kw["index"])
            if ix is None:
                self._stats["errors"] += 1
                raise NotFoundError(404, "index_not_found_exception",
                                    _info(404, "index_not_found_exception", f"no such index [{kw['index']}]",
                                          index=kw["index"]))
            # Why before the operation: a refresh whose tick has passed happened before this call, on the clock.
            ix.catch_up(now)
            ix.now_ms = now
        self._stats["requests"] += 1
        try:
            return handler(ix, kw, ctx, now)
        except (RequestError, NotFoundError, ConflictError):
            self._stats["errors"] += 1
            raise

    # Why counts by index: the result screen shows how many documents each holds and how many are searchable.
    def stats(self):
        return {**self._stats, "docs": {n: len(ix.live) for n, ix in self.indexes.items()},
                "searchable": {n: len(ix.docs) for n, ix in self.indexes.items()}}

    # Why opensearch-py's wording with the configured seconds: readers log str(e) and match on it
    def _timeout(self):
        secs = self._timeout_ms / 1000
        secs = int(secs) if secs == int(secs) else secs
        return SearchConnectionTimeout("TIMEOUT", f"Read timed out. (read timeout={secs})",
                                       f"ReadTimeoutError(HTTPConnectionPool(host='{self.name}', port=9200): "
                                       f"Read timed out. (read timeout={secs}))")

    # ---- refresh parameter ------------------------------------------------------------------------------------
    def _after_write(self, ix, refresh, ctx, now):
        """Apply `refresh` after a write: True publishes now, "wait_for" holds the reply until the next scheduled
        refresh (its time is the call's latency), anything false leaves it to the schedule."""
        if refresh is True:
            ix.refresh()
            self._stats["refreshes"] += 1
            return {"forced_refresh": True}
        if refresh == "wait_for":
            tick = ix.next_tick_ms(now)
            if tick is None:
                # Why a client timeout: with refresh disabled, wait_for waits for an explicit refresh that never
                # comes; opensearch-py gives up after its timeout. The write itself was already applied.
                ctx.latency_us = self._timeout_ms * 1000
                raise self._timeout()
            done_us = now * 1000 + ctx.latency_us
            # Why the first tick after the write completes: the change must exist before the refresh that publishes it.
            while tick * 1000 < done_us:
                tick += ix.refresh_ms
            ctx.latency_us = tick * 1000 - now * 1000
            if ctx.latency_us > self._timeout_ms * 1000:
                # Why the same client timeout as the disabled case: a tick past the client's timeout is a wait the
                #   client gives up on at its timeout; the write stays applied and becomes visible at that tick.
                ctx.latency_us = self._timeout_ms * 1000
                raise self._timeout()
        return {}

    # ---- operations -------------------------------------------------------------------------------------------
    def _new_id(self):
        """A 20-character id as OpenSearch generates them (URL-safe base64 of 15 bytes), from the seeded stream."""
        return base64.urlsafe_b64encode(self._ids.getrandbits(120).to_bytes(15, "big")).decode("ascii")

    # Why: index (and create via op_type): conflict check, mapping check, then the write and its refresh mode
    def _index(self, ix, kw, ctx, now):
        doc_id = kw.get("id")
        if doc_id is None:
            doc_id = self._new_id()
        exists = doc_id in ix.live
        ctx.detail = {"index": ix.name, "id": doc_id}
        if kw.get("op_type") == "create" and exists:
            # Why 409: op_type=create refuses an id that exists (24 section 7.2), the search engine's create-once.
            self._stats["conflicts"] += 1
            reason = f"[{doc_id}]: version conflict, document already exists (current version [{ix.live[doc_id].version}])"
            raise ConflictError(409, "version_conflict_engine_exception",
                                _info(409, "version_conflict_engine_exception", reason, index=ix.name, shard="0"))
        try:
            doc = ix.make_doc(doc_id, kw["body"])
        except MappingFailure as err:
            field, ftype, value = err.args
            raise _request_error("mapper_parsing_exception",
                                 f"failed to parse field [{field}] of type [{ftype}] in document with id '{doc_id}'. "
                                 f"Preview of field's value: '{value}'") from None
        ix.note_window(now)
        ix.put(doc)
        self._stats["writes"] += 1
        extra = self._after_write(ix, kw.get("refresh"), ctx, now)
        return {"_index": ix.name, "_id": doc_id, "_version": doc.version, "result": "updated" if exists else "created",
                **extra, "_shards": dict(_SHARDS), "_seq_no": doc.seq_no, "_primary_term": _PRIMARY_TERM}

    # Why real time (the latest write, refreshed or not): OpenSearch's GET reads the translog by default.
    def _get(self, ix, kw, ctx, now):
        doc = ix.live.get(kw["id"])
        ctx.detail = {"index": ix.name, "id": kw["id"], "found": doc is not None}
        self._stats["gets"] += 1
        if doc is None:
            body = {"_index": ix.name, "_id": kw["id"], "found": False}
            # Why the raw body as `error`: the reply has no "error" key, so opensearch-py keeps the body text there.
            raise NotFoundError(404, json.dumps(body, separators=(",", ":")), body)
        return {"_index": ix.name, "_id": doc.id, "_version": doc.version, "_seq_no": doc.seq_no,
                "_primary_term": _PRIMARY_TERM, "found": True, "_source": _copy(doc.source)}

    # Why: delete is a write too (a new version and seq_no), invisible to search until the next refresh
    def _delete(self, ix, kw, ctx, now):
        doc_id = kw["id"]
        existed = doc_id in ix.live
        ctx.detail = {"index": ix.name, "id": doc_id, "existed": existed}
        if existed:
            ix.note_window(now)
        # Why removed even when absent: OpenSearch gives that delete a version too, so the next write counts on from it
        version, seq_no = ix.remove(doc_id)
        body = {"_index": ix.name, "_id": doc_id, "_version": version, "result": "deleted" if existed else "not_found",
                "_shards": dict(_SHARDS), "_seq_no": seq_no, "_primary_term": _PRIMARY_TERM}
        if not existed:
            # Why NotFoundError with the whole reply: OpenSearch answers 404 with result not_found, and opensearch-py
            # raises for any 404.
            raise NotFoundError(404, json.dumps(body, separators=(",", ":")), body)
        self._stats["writes"] += 1
        return {**body, **self._after_write(ix, kw.get("refresh"), ctx, now)}

    # Why: indices.refresh publishes pending writes now, for one index or (index=None) all of them
    def _refresh(self, ix, kw, ctx, now):
        targets = [ix] if ix is not None else list(self.indexes.values())
        for t in targets:
            t.refresh()
        self._stats["refreshes"] += 1
        ctx.detail = {"indexes": [t.name for t in targets]}
        n = len(targets)
        return {"_shards": {"total": n, "successful": n, "failed": 0}}

    @staticmethod
    def _window(body):
        """(size, from) checked as OpenSearch checks them."""
        size, start = body.get("size", 10), body.get("from", 0)
        for name, v in (("size", size), ("from", start)):
            if type(v) is not int:
                raise _request_error("parsing_exception", f"[{name}] must be a whole number")
            if v < 0:
                raise _request_error("illegal_argument_exception", f"[{name}] parameter cannot be negative, found [{v}]")
        if size + start > _MAX_WINDOW:
            raise _request_error("illegal_argument_exception",
                                 f"Result window is too large, from + size must be less than or equal to: [{_MAX_WINDOW}] "
                                 f"but was [{size + start}]. See the scroll api for a more efficient way to request large "
                                 "data sets. This limit can be set by changing the [index.max_result_window] index level "
                                 "setting.")
        return size, start

    # Why: search over the last refresh only; matching, then a heap for the page, then the reply shape
    def _search(self, ix, kw, ctx, now):
        body = kw.get("body") or {}
        for key in body:
            if key in _REFUSED_BODY:
                raise _request_error("parsing_exception", f"[{key}] ({_REFUSED_BODY[key]}) is not available in the "
                                     "simulated search engine")
            if key not in _BODY_KEYS:
                raise _request_error("parsing_exception", f"Unknown key for a {type(body[key]).__name__} in [{key}].")
        size, start = self._window(body)
        try:
            specs = parse_sort(ix, body["sort"]) if body.get("sort") is not None else None
            src = source_filter(body.get("_source"))
            matches = Evaluator(ix).run(body.get("query", {"match_all": {}}))
        except QueryError as err:
            raise _request_error(err.etype, err.reason) from None
        track = body.get("track_total_hits", _TRACK_TOTAL_DEFAULT)
        after = body.get("search_after")
        if after is None:
            page = top(ix, matches, specs, start + size)[start:]
        else:
            page = self._after(ix, matches, specs, after, start, size)
        scored = specs is None or any(f == "_score" for f, _ in specs)
        hits = []
        for dn, score in page:
            doc = ix.docs[dn]
            hit = {"_index": ix.name, "_id": doc.id, "_score": score if scored else None}
            if src is not None:
                hit["_source"] = filtered(doc.source, src[0], src[1], _copy)
            if specs is not None:
                # Why the sort values in each hit: OpenSearch returns them (dates as epoch ms, booleans as 0/1), and
                # they are what search_after would take later. Why None for a missing value: OpenSearch shows a
                # sentinel number there, which means nothing to a reader.
                hit["sort"] = self._sort_values(ix, doc, dn, score, specs)
            if "highlight" in body:
                try:
                    marked = highlight(ix, doc, body.get("query"), body["highlight"])
                except QueryError as err:
                    raise _request_error(err.etype, err.reason) from None
                if marked:
                    hit["highlight"] = marked
            hits.append(hit)
        total = len(matches)
        out_hits = {}
        if track is not False:
            cap = None if track is True else (track if type(track) is int else _TRACK_TOTAL_DEFAULT)
            out_hits["total"] = ({"value": cap, "relation": "gte"} if cap is not None and total > cap
                                 else {"value": total, "relation": "eq"})
        out_hits["max_score"] = (max(matches.values()) if matches else None) if scored else None
        out_hits["hits"] = hits
        self._stats["searches"] += 1
        self._stats["docs_matched"] += total
        self._stats["hits_returned"] += len(hits)
        ctx.detail = {"index": ix.name, "matched": total, "returned": len(hits)}
        aggs = body.get("aggs", body.get("aggregations"))
        try:
            extra = {} if aggs is None else {"aggregations": aggregate(ix, matches, aggs)}
        except QueryError as err:
            raise _request_error(err.etype, err.reason) from None
        # Why took is the hop's own latency: a real `took` is server time; the simulated one is the typical search time.
        return {"took": ctx.latency_us // 1000, "timed_out": False,
                "_shards": {**_SHARDS, "skipped": 0}, "hits": out_hits, **extra}

    # Why the large numbers: OpenSearch shows them as the sort value of a document that has no value, so that it
    # sorts last in either direction
    @staticmethod
    def _sort_values(ix, doc, dn, score, specs):
        out = []
        for field, desc in specs:
            v = sort_value(doc, dn, score, field, desc)
            if v is None and field in ix.fields:
                ftype = ix.fields[field][0]
                if ftype in ("integer", "long", "date", "boolean"):
                    bits = 31 if ftype == "integer" else 63
                    v = -2**bits if desc else 2**bits - 1
                elif ftype in ("float", "double"):
                    v = "-Infinity" if desc else "Infinity"
            out.append(int(v) if type(v) is bool else v)
        return out

    def _after(self, ix, matches, specs, after, start, size):
        """The page after the sort values of the last hit. Why it filters the sorted matches: the same order rules then
        apply to the cursor as to the hits."""
        if specs is None:
            raise _request_error("search_phase_execution_exception", "Sort must contain at least one field to use "
                                 "search_after")
        if start:
            # Why 500: OpenSearch answers this one as a server error, not a 400
            reason = "`from` parameter must be set to 0 when `search_after` is used"
            raise TransportError(500, "search_phase_execution_exception",
                                 _info(500, "search_phase_execution_exception", reason))
        if not isinstance(after, list) or len(after) != len(specs):
            raise _request_error("search_phase_execution_exception", "search_after has a different number of values "
                                 "than sort")

        def behind(pair):
            dn, score = pair
            for value, mine, (_, desc) in zip(after, self._sort_values(ix, ix.docs[dn], dn, score, specs), specs):
                # Why as floats: a missing float field sorts as the text "Infinity", which does not compare with numbers
                if isinstance(mine, (int, float)) or isinstance(value, (int, float)):
                    mine, value = (float(x) if x in ("Infinity", "-Infinity") else x for x in (mine, value))
                if mine == value:
                    continue
                if mine is None or value is None:
                    return mine is None
                return mine < value if desc else mine > value
            return False

        return [p for p in top(ix, matches, specs, len(matches)) if behind(p)][:size]

    def _matching(self, ix, query):
        try:
            return Evaluator(ix).run(query if query is not None else {"match_all": {}}, False)
        except QueryError as err:
            raise _request_error(err.etype, err.reason) from None

    def _count(self, ix, kw, ctx, now):
        n = len(self._matching(ix, (kw.get("body") or {}).get("query")))
        self._stats["searches"] += 1
        ctx.detail = {"index": ix.name, "matched": n}
        return {"count": n, "_shards": {**_SHARDS, "skipped": 0}}

    def _exists(self, ix, kw, ctx, now):
        ctx.detail = {"index": ix.name, "id": kw["id"], "found": kw["id"] in ix.live}
        self._stats["gets"] += 1
        return kw["id"] in ix.live

    def _mget(self, ix, kw, ctx, now):
        body = kw.get("body") or {}
        default = None if ix is None else ix.name
        # Why each entry's own index: one mget may read from several
        ids = [(default, i) for i in body["ids"]] if "ids" in body else \
            [(d.get("_index", default), d.get("_id")) for d in body.get("docs", [])]
        if not ids:
            raise _request_error("action_request_validation_exception", "Validation Failed: 1: no documents to get;")
        docs = []
        for name, doc_id in ids:
            doc_id, target = str(doc_id), self.indexes.get(name)
            if target is None:
                docs.append({"_index": name, "_id": doc_id, "error": _info(404, "index_not_found_exception",
                             f"no such index [{name}]", index=name)["error"]})
                continue
            doc = target.live.get(doc_id)
            docs.append({"_index": name, "_id": doc_id, "found": False} if doc is None else
                        {"_index": name, "_id": doc_id, "_version": doc.version, "_seq_no": doc.seq_no,
                         "_primary_term": _PRIMARY_TERM, "found": True, "_source": _copy(doc.source)})
        self._stats["gets"] += len(docs)
        ctx.detail = {"index": default, "ids": len(docs)}
        return {"docs": docs}

    # Why: a partial update is read, merged and written again; unchanged content writes nothing
    def _update(self, ix, kw, ctx, now):
        doc_id, body = kw["id"], kw["body"]
        ctx.detail = {"index": ix.name, "id": doc_id}
        unknown = sorted(set(body) - {"doc", "upsert", "doc_as_upsert", "detect_noop"})
        if unknown:
            raise _request_error("illegal_argument_exception", f"[{unknown[0]}] in an update is not available in the "
                                 "simulated search engine; send `doc`")
        partial = body.get("doc")
        if not isinstance(partial, dict):
            raise _request_error("action_request_validation_exception", "Validation Failed: 1: script or doc is missing;")
        held = ix.live.get(doc_id)
        if held is None:
            source = partial if body.get("doc_as_upsert") else body.get("upsert")
            if source is None:
                raise NotFoundError(404, "document_missing_exception",
                                    _info(404, "document_missing_exception", f"[{doc_id}]: document missing", index=ix.name))
        else:
            source = _merge(held.source, partial)
            if source == held.source and body.get("detect_noop", True):
                return {"_index": ix.name, "_id": doc_id, "_version": held.version, "result": "noop",
                        "_shards": {"total": 0, "successful": 0, "failed": 0}, "_seq_no": held.seq_no,
                        "_primary_term": _PRIMARY_TERM}
        return self._index(ix, {"id": doc_id, "body": source, "refresh": kw.get("refresh")}, ctx, now)

    def _bulk(self, ix, kw, ctx, now):
        """Many writes in one call, each with its own result; a refused one does not stop the others."""
        lines, default, items, errors, touched = list(kw["body"]), kw.get("index"), [], False, {}
        while lines:
            action = lines.pop(0)
            if not isinstance(action, dict) or len(action) != 1 or next(iter(action)) not in ("index", "create",
                                                                                            "update", "delete"):
                raise _request_error("illegal_argument_exception", "Malformed action/metadata line: expected index, "
                                     "create, update or delete")
            op, meta = next(iter(action.items()))
            if op != "delete" and not lines:
                raise _request_error("illegal_argument_exception", f"the {op} action has no document line after it")
            source = None if op == "delete" else lines.pop(0)
            name = meta.get("_index", default)
            target = self.indexes.get(name)
            doc_id = meta.get("_id")
            doc_id = None if doc_id is None else str(doc_id)
            try:
                if target is None:
                    raise NotFoundError(404, "index_not_found_exception",
                                        _info(404, "index_not_found_exception", f"no such index [{name}]"))
                target.catch_up(now)
                one = {"id": doc_id, "body": source, "refresh": False}
                if op == "create":
                    one["op_type"] = "create"
                handler = {"index": self._index, "create": self._index, "update": self._update, "delete": self._delete}[op]
                got = handler(target, one, ctx, now)
                touched[name] = target
                status = 201 if got["result"] == "created" else 200
                items.append({op: {**got, "status": status}})
            except (RequestError, NotFoundError, ConflictError) as err:
                info = err.info if isinstance(err.info, dict) else {}
                # Why: deleting a missing document is an answer in a bulk, not an error
                if op == "delete" and info.get("result") == "not_found":
                    touched[name] = target
                    items.append({op: {**info, "status": 404}})
                    continue
                errors = True
                items.append({op: {"_index": name, "_id": doc_id, "status": err.status_code,
                                   "error": info.get("error", {"type": err.error})}})
        refresh = kw.get("refresh")
        if refresh is not False:
            for target in touched.values():
                self._after_write(target, refresh, ctx, now)
        ctx.detail = {"items": len(items), "errors": errors}
        return {"took": ctx.latency_us // 1000, "errors": errors, "items": items}

    def _delete_by_query(self, ix, kw, ctx, now):
        query = (kw.get("body") or {}).get("query")
        if query is None:
            raise _request_error("action_request_validation_exception", "Validation Failed: 1: query is missing;")
        # Why sorted by docnum: the same order in every run; only searchable documents are found, as for a search
        ids = [ix.docs[dn].id for dn in sorted(self._matching(ix, query))]
        if ids:
            ix.note_window(now)
        for doc_id in ids:
            ix.remove(doc_id)
        self._stats["writes"] += len(ids)
        self._after_write(ix, kw.get("refresh"), ctx, now)
        ctx.detail = {"index": ix.name, "deleted": len(ids)}
        return {"took": ctx.latency_us // 1000, "timed_out": False, "total": len(ids), "deleted": len(ids),
                "version_conflicts": 0, "failures": []}

    # ---- Stateful ---------------------------------------------------------------------------------------------
    def flush(self):
        """Empty every index; mappings and refresh intervals stay. For the `flush` fault and test setup."""
        for ix in self.indexes.values():
            ix.clear()
        # Why: Agent Search also holds user events (parts/search_gcp.py)
        forget = getattr(self._native, "clear", None)
        if forget is not None:
            forget()

    def snapshot(self):
        """Every live document of every index by id, with whether its latest version is searchable yet."""
        now = self._clock.now_ms
        out = {}
        for name, ix in self.indexes.items():
            ix.catch_up(now)
            out[name] = [{"_id": d.id, "_version": d.version, "_source": _copy(d.source),
                          "searchable": ix.docnum_of.get(d.id) is not None and ix.docs[ix.docnum_of[d.id]] is d}
                         for d in (ix.live[i] for i in sorted(ix.live))]
        return {"indexes": out}
