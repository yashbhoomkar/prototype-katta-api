"""The search part's operations that only Google's Agent Search has: structured search with its filter and facets,
document writes with their preconditions, query completion and user events (23-LLD-JUDGE-PLAN.md section 13;
cloud.google.com/generative-ai-app-builder/docs, read 2026-12-23).

Why apart from search.py and loaded on the first such call: the generic OpenSearch client has none of this, and a
design without a cloud library must run exactly as before. A data store is an index of the part and a document's id its
`_id`, so `search()` sees what DocumentService wrote, after the same refresh. Matching, filtering, ordering and facets
are the ones the Azure operations use (search_native.py).

Cost, by the part's own rules: one search, completion or lookup is one operation; a write of several documents weighs
one write per document.
"""

import json
import re

from ..errors import ConflictError, NotFoundError
from .search_native import SearchNative
from .search_schema import BadValue, analyze, parse_date, values_at
from .search_query import QueryError

# Why: a query becomes a completion after it was made this often by this many users (the queryFrequencyThreshold and
# numUniqueUsersThreshold defaults, page configure-autocomplete)
_MIN_QUERIES, _MIN_USERS = 8, 3
# Why these two: the fields the "document" completion model builds its suggestions from (same page)
_COMPLETABLE = ("title", "description")
_FILTER_TOKEN = re.compile(r'\s*(?:(?P<string>"(?:\\.|[^"\\])*")|(?P<number>-?\d+(?:\.\d+)?)|(?P<word>[A-Za-z_][\w.-]*)|'
                           r'(?P<op><=|>=|<|>|=|:|\(|\)|,|\*|-))')
_COMPARE = {"<": "lt", "<=": "le", ">": "gt", ">=": "ge", "=": "eq"}


def _unfiltered(why):
    return QueryError("InvalidRequestParameter", f"Invalid filter: {why}")


class _Filter:
    """A filter expression of Agent Search (page filter-search-metadata) as the tree search_native.passes reads.
    Why here: what a comparison means depends on the field's declared type."""

    def __init__(self, text, types):
        self.types, self.at, self.tokens = types, 0, []
        end = 0
        for m in _FILTER_TOKEN.finditer(text):
            if m.start() != end:
                break
            end = m.end()
            self.tokens.append((m.lastgroup, m[m.lastgroup]))
        if text[end:].strip():
            raise _unfiltered(f"cannot read {text[end:]!r}")

    def peek(self):
        return self.tokens[self.at][1] if self.at < len(self.tokens) else None

    def take(self, expected=None):
        if self.at >= len(self.tokens) or expected is not None and self.peek() != expected:
            raise _unfiltered(f"expected {expected or 'more'}")
        kind, value = self.tokens[self.at]
        self.at += 1
        return kind, value

    def whole(self):
        tree = self.expression()
        if self.peek() is not None:
            raise _unfiltered(f"unexpected {self.peek()!r}")
        return tree

    # Why no precedence: the service's grammar gives AND and OR none that can be relied on; brackets say it
    def expression(self):
        tree, joined = self.term(), None
        while self.peek() in ("AND", "OR"):
            word = self.take()[1]
            if joined not in (None, word):
                raise _unfiltered("use parentheses to mix AND with OR")
            joined = word
            tree = (word.lower(), tree, self.term())
        return tree

    def term(self):
        if self.peek() in ("NOT", "-"):
            self.take()
            return ("not", self.term())
        if self.peek() == "(":
            self.take()
            tree = self.expression()
            self.take(")")
            return tree
        kind, field = self.take()
        if kind != "word":
            raise _unfiltered(f"expected a field, got {field!r}")
        found = self.types.get(field, (None,))[0]
        if found is None or found in ("text", "geo_point"):
            raise _unfiltered(f"unsupported field {field!r}: only keyword, number, date and boolean fields of the "
                              "part's file can be filtered")
        verb = self.take()[1]
        if verb == ":":
            return self.call(field, found)
        if verb not in _COMPARE:
            raise _unfiltered(f"unknown operator {verb!r}")
        return ("any", field, ("cmp", _COMPARE[verb], None, self.literal(found)))

    def call(self, field, found):
        name = self.take()[1]
        if name == "EXISTS":
            return ("any", field, ("cmp", "ne", None, 0) if found in ("integer", "float") else None)
        self.take("(")
        if name == "ANY":
            values = [self.literal(found)]
            while self.peek() == ",":
                self.take()
                values.append(self.literal(found))
            tree = ("any", field, ("in", None, frozenset(values)))
        elif name == "STARTS_WITH":
            tree = ("prefix", field, self.literal(found))
        elif name == "IN" and found in ("integer", "float", "date"):
            low = self.end(found, "ge", "gt")
            self.take(",")
            high = self.end(found, "lt", "le")
            ends = [e for e in (low, high) if e is not None]
            tree = ("any", field, ("const", True) if not ends else ends[0] if len(ends) == 1 else ("and", *ends))
        else:
            raise _unfiltered(f"{name} is not available on {field!r} (CONTAINS and GEO_DISTANCE are not simulated)")
        self.take(")")
        return tree

    # Why: `*` is open; `i` or `e` after a bound says inclusive or exclusive, the low end inclusive by default
    def end(self, found, inclusive, exclusive):
        low = inclusive == "ge"
        if self.peek() == "*":
            self.take()
            return None
        value = self.literal(found)
        closed = low
        if self.peek() in ("i", "e"):
            closed = self.take()[1] == "i"
        verb = ("ge" if closed else "gt") if low else ("le" if closed else "lt")
        return ("cmp", verb, None, value)

    def literal(self, found):
        kind, text = self.take()
        value = json.loads(text) if kind == "string" else float(text) if kind == "number" else None
        if found == "keyword" and kind == "string":
            return value
        if found in ("integer", "float") and kind == "number":
            return int(value) if value.is_integer() else value
        if found == "boolean" and value in ("true", "false"):
            return value == "true"
        if found == "date" and value is not None:
            try:
                # Why / 1000: a number is microseconds since 1970
                return parse_date(value if kind == "string" else value / 1000)
            except BadValue:
                pass
        raise _unfiltered(f"{text} is not a {found} literal")


class SearchGcp(SearchNative):
    """Per part: the handlers added to the part's operation table, the user events and the queries searched."""

    # Why kept here: they are data of the part, and `flush` empties them like the documents
    def __init__(self, part):
        super().__init__(part)
        self.events = []   # user events as written
        self.queries = {}  # data store -> {query: [times, {users}]} of the searches made

    def table(self):
        ops = {"search": (self.de_search, False, "search"), "write": (self.de_write, True, "index"),
               "get": (self.de_get, False, "get"), "list": (self.de_list, False, "get"),
               "complete": (self.complete, False, "search"), "event": (self.event, True, "index"),
               "purge_events": (self.purge_events, True, "index")}
        return {f"gcp.{name}": (self.labelled(fn, label), write) for name, (fn, write, label) in ops.items()}

    # Why its own: no key field is needed here, a document's id is its own
    def labelled(self, fn, label):
        def handle(ix, kw, ctx, now):
            ctx.operation = label
            ctx.detail = {"index": ix.name}
            try:
                return fn(ix, kw, ctx, now)
            except QueryError as err:
                from .search import _request_error
                raise _request_error(err.etype, err.reason) from None

        return handle

    # Why beside the other kinds: Agent Search has STARTS_WITH, the OData filters do not
    def passes(self, doc, node, element=None):
        if node[0] == "prefix":
            return any(str(v).startswith(node[2]) for v in doc.exact.get(node[1], ()))
        return super().passes(doc, node, element)

    # ---- search ---------------------------------------------------------------------------------------------------
    def de_search(self, ix, kw, ctx, now):
        """Documents holding any word of the query, best first; every document without one."""
        query = (kw.get("query") or "").strip()
        if query:
            fields = list(ix.spec.searchable.items())
            scores = self.score(ix, ("term", None, query), fields, False, set()) if fields else {}
        else:
            scores = dict.fromkeys(ix.docs, 1.0)
        if kw.get("filter"):
            tree = _Filter(kw["filter"], ix.fields).whole()
            scores = {dn: s for dn, s in scores.items() if self.passes(ix.docs[dn], tree)}
        facets = [self.facet(ix, f"{field},count:{limit}", scores) for field, limit in kw.get("facets") or ()]
        offset, size = kw["offset"], kw["size"]
        page = self.ordered(ix, scores, kw.get("order_by"))[offset:offset + size]
        hits = [(ix.docs[dn].id, json.dumps(ix.docs[dn].source)) for dn in page]
        if query and offset == 0:
            seen = self.queries.setdefault(ix.name, {}).setdefault(query.lower(), [0, set()])
            seen[0] += 1
            seen[1].add(kw.get("user"))
        self.p._stats["searches"] += 1
        self.p._stats["docs_matched"] += len(scores)
        self.p._stats["hits_returned"] += len(hits)
        ctx.detail.update(matched=len(scores), returned=len(hits))
        return {"hits": hits, "total": len(scores), "facets": facets}

    # ---- documents ------------------------------------------------------------------------------------------------
    def de_write(self, ix, kw, ctx, now):
        """create, update, delete, import and purge: (id, document as JSON text or None) pairs, one request."""
        mode, docs = kw["mode"], kw.get("docs") or []
        if mode == "purge":
            found = sorted(ix.live)
            if kw.get("force"):
                ix.note_window(now)
                for doc_id in found:
                    ix.remove(doc_id)
            ctx.units = max(1, len(found))
            ctx.detail.update(documents=len(found))
            return {"ids": found}
        ctx.units = max(1, len(docs))
        ctx.detail.update(documents=len(docs))
        errors = []
        if mode == "full":
            keep = {doc_id for doc_id, _ in docs}
            ix.note_window(now)
            for doc_id in [i for i in ix.live if i not in keep]:
                ix.remove(doc_id)
        for doc_id, text in docs:
            exists = doc_id in ix.live
            if mode == "create" and exists:
                raise ConflictError(409, "version_conflict_engine_exception", {"error": {
                    "type": "version_conflict_engine_exception", "reason": f"Document {doc_id} already exists."}})
            if mode in ("update", "delete") and not exists and not kw.get("allow_missing"):
                raise _missing(doc_id)
            if mode == "delete":
                ix.note_window(now)
                ix.remove(doc_id)
                continue
            try:
                self.write(ix, doc_id, json.loads(text), now)
            except Exception as err:  # noqa: BLE001  (a value its field cannot hold: that document's error)
                if mode in ("create", "update"):
                    raise QueryError("mapper_parsing_exception", f"Document {doc_id}: {_reason(err)}") from None
                errors.append(f"Document {doc_id}: {_reason(err)}")
        self.p._stats["writes"] += len(docs) - len(errors)
        return {"errors": errors}

    def de_get(self, ix, kw, ctx, now):
        doc = ix.live.get(kw["id"])
        ctx.detail.update(id=kw["id"], found=doc is not None)
        self.p._stats["gets"] += 1
        if doc is None:
            raise _missing(kw["id"])
        return json.dumps(doc.source)

    # Why the latest versions: DocumentService lists what is stored, searchable yet or not
    def de_list(self, ix, kw, ctx, now):
        ids = sorted(ix.live)
        offset, size = kw["offset"], kw["size"]
        page = ids[offset:offset + size]
        self.p._stats["gets"] += 1
        ctx.detail["returned"] = len(page)
        return {"docs": [(i, json.dumps(ix.live[i].source)) for i in page], "more": offset + size < len(ids)}

    # ---- completion and user events -------------------------------------------------------------------------------
    def complete(self, ix, kw, ctx, now):
        typed, model = kw["query"].lower(), kw["model"]
        counts = {}
        if model == "document":
            fields = [f for f in _COMPLETABLE if f in ix.fields]
            for doc in ix.docs.values():
                for field in fields:
                    for value in values_at(doc.source, field.split(".")):
                        if isinstance(value, str) and value.lower().startswith(typed):
                            counts[value] = counts.get(value, 0) + 1
        else:
            if model == "search-history":
                seen = self.queries.get(ix.name, {})
            else:
                seen = {}
                for event in self.events:
                    query = (event.get("search_info") or {}).get("search_query")
                    if event["store"] == ix.name and event["event_type"] == "search" and query:
                        found = seen.setdefault(query.lower(), [0, set()])
                        found[0] += 1
                        found[1].add(event["user_pseudo_id"])
            counts = {q: n for q, (n, users) in seen.items()
                      if q.startswith(typed) and n >= _MIN_QUERIES and len(users) >= _MIN_USERS}
        self.p._stats["searches"] += 1
        out = sorted(counts, key=lambda s: (-counts[s], s)) if analyze(typed) else []
        ctx.detail["returned"] = len(out)
        return out

    def event(self, ix, kw, ctx, now):
        events = [dict(e, store=ix.name) for e in json.loads(kw["events"])]
        self.events.extend(events)
        ctx.units = max(1, len(events))
        ctx.detail["events"] = len(events)
        self.p._stats["writes"] += len(events)

    def purge_events(self, ix, kw, ctx, now):
        found = sum(e["store"] == ix.name for e in self.events)
        if kw.get("force"):
            self.events = [e for e in self.events if e["store"] != ix.name]
        ctx.units = max(1, found)
        return found

    def clear(self):
        self.events, self.queries = [], {}


def _missing(doc_id):
    return NotFoundError(404, "document_missing_exception", {"error": {
        "type": "document_missing_exception", "reason": f"Document {doc_id} not found."}})


# Why the field's name: that is what the reader has to fix
def _reason(err):
    args = getattr(err, "args", ())
    return f"field {args[0]} cannot hold {args[2]!r} ({args[1]})" if len(args) == 3 else str(err)
