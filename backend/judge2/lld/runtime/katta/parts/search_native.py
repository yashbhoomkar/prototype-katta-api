"""The search part's operations that only Azure AI Search has: indexing actions with a result per document, its query
syntax and OData filters (search_syntax.py), facets, highlights, suggestions and autocomplete
(23-LLD-JUDGE-PLAN.md section 13; learn.microsoft.com/azure/search, read 2026-12-23).

Why apart from search.py and loaded on the first such call: the generic OpenSearch client has none of this, and a
design without a cloud library must run exactly as before. The documents are the part's own: a document's key is its
`_id`, so `search()` sees what SearchClient indexed, after the same refresh.

Cost, by the part's own rules: one search, suggest or lookup is one operation; an indexing batch weighs one write per
action.
"""

import datetime as _dt
import json
import math
import re

from ..errors import RequestError
from .search_query import Evaluator, QueryError, _Rev
from .search_schema import EXACT, SEARCHED, BadValue, analyze, parse_date, values_at, _TOKEN
from .search_syntax import parse_filter, parse_search

# Why: the service's limits (learn.microsoft.com/azure/search/search-limits-quotas-capacity)
_MAX_ACTIONS, _MAX_PAGE, _DEFAULT_PAGE, _MAX_SKIP, _MAX_KEY, _MAX_SUGGESTIONS = 1000, 1000, 50, 100_000, 1024, 100
_KEY = re.compile(r"[A-Za-z0-9_\-=]+")
# Why: the most terms a fuzzy search expands to
_MAX_FUZZY = 50
_EPOCH = _dt.datetime(1970, 1, 1)
_SENTENCE = re.compile(r"[^.!?]+[.!?]*\s*")


def _bad(message):
    return QueryError("InvalidRequestParameter", message)


def _date_text(ms):
    """A DateTimeOffset as the service returns it: in UTC with a Z."""
    moment = _EPOCH + _dt.timedelta(milliseconds=ms)
    return moment.strftime("%Y-%m-%dT%H:%M:%S") + (f".{ms % 1000:03d}" if ms % 1000 else "") + "Z"


def _value(ftype, value, field):
    """One value of a document checked against its field's type and in the spelling stored. Why strict: the service
    rejects the whole request where OpenSearch would coerce."""
    ok = {"keyword": lambda: type(value) is str, "text": lambda: type(value) is str,
          "integer": lambda: type(value) is int and -2 ** 31 <= value < 2 ** 31,
          "float": lambda: type(value) in (int, float), "boolean": lambda: type(value) is bool,
          "date": lambda: type(value) is str and re.search(r"(Z|[+-]\d\d:?\d\d)$", value) is not None,
          "geo_point": lambda: type(value) is dict and value.get("type") == "Point"}[ftype]()
    if ok and ftype == "date":
        try:
            return _date_text(parse_date(value))
        except BadValue:
            ok = False
    if not ok:
        kinds = {"keyword": "Edm.String", "text": "Edm.String", "integer": "Edm.Int32", "float": "Edm.Double",
                 "boolean": "Edm.Boolean", "date": "Edm.DateTimeOffset", "geo_point": "Edm.GeographyPoint"}
        raise _bad(f"The request is invalid. Cannot convert the value {value!r} of field '{field}' to {kinds[ftype]}.")
    return value


class SearchNative:
    """Per part: the handlers added to the part's operation table."""

    # Why the part itself: documents, postings, refresh and counters are the generic ones
    def __init__(self, part):
        self.p = part

    # Why the labels: the engine reads "search", "get" and "count" as reads and "index" as a write
    def table(self):
        ops = {"index": (self.index, True, "index"), "get": (self.get, False, "get"),
               "count": (self.count, False, "count"), "search": (self.search, False, "search"),
               "suggest": (self.suggest, False, "search"), "autocomplete": (self.autocomplete, False, "search"),
               "analyze": (self.analyze, False, "get")}
        return {f"az.{name}": (self.labelled(fn, label), write) for name, (fn, write, label) in ops.items()}

    # Why one wrapper: the label, the key check and the service's 400 are the same for every operation
    def labelled(self, fn, label):
        def handle(ix, kw, ctx, now):
            ctx.operation = label
            ctx.detail = {"index": ix.name}
            try:
                if ix.spec.key is None:
                    raise _bad(f"index '{ix.name}' has no key field: add `key: <field>` under it in {self.p.name}.yaml "
                               "to use it as an Azure AI Search index")
                return fn(ix, kw, ctx, now)
            except QueryError as err:
                body = {"error": {"type": err.etype, "reason": err.reason}, "status": 400}
                raise RequestError(400, err.etype, body) from None

        return handle

    # ---- documents -------------------------------------------------------------------------------------------------
    def public(self, ix):
        """{field: type} without the hidden text fields."""
        return {f: t for f, (t, _) in ix.fields.items() if not f.endswith(SEARCHED)}

    def checked(self, ix, fields, action, document):
        """(key, the document's fields) of one action, or the request's 400."""
        key_field = ix.spec.key
        key = document.get(key_field)
        if key is None or key == "":
            raise _bad("Document key cannot be missing or empty.")
        if type(key) is not str or len(key) > _MAX_KEY or not _KEY.fullmatch(key):
            raise _bad(f"Invalid document key: '{key}'. Keys can only contain letters, digits, underscore (_), dash (-), "
                       "or equal sign (=).")
        if action == "delete":
            return key, {}
        out = {}
        for name, value in document.items():
            if name not in fields:
                raise _bad(f"The property '{name}' does not exist on type 'search.documentFields'. Make sure to only use "
                           "property names that are defined by the type.")
            many = name in ix.spec.collections
            if value is not None:
                if (type(value) is list) != many:
                    raise _bad(f"The field '{name}' is {'' if many else 'not '}a collection" +
                               ("." if many else "; declare `collection: true` for it to hold a list."))
                value = [_value(fields[name], v, name) for v in value] if many else _value(fields[name], value, name)
            out[name] = value
        return key, out

    def write(self, ix, key, source, now):
        """Make `source` the latest version. Why geo values are left out of the indexing: they are stored, not queried."""
        indexed = {k: v for k, v in source.items() if ix.fields.get(k, ("",))[0] != "geo_point"}
        doc = ix.make_doc(key, indexed)
        doc.source = source
        ix.note_window(now)
        ix.put(doc)

    def index(self, ix, kw, ctx, now):
        """upload, merge, mergeOrUpload and delete actions: the request is checked whole, then each action has its own
        result."""
        actions = json.loads(kw["actions"])
        if len(actions) > _MAX_ACTIONS:
            raise _bad(f"Too many indexing actions found in the request: {len(actions)}. The maximum batch size is 1000.")
        fields = self.public(ix)
        planned = []
        for one in actions:
            action = one.pop("@search.action", "upload")
            if action not in ("upload", "merge", "mergeOrUpload", "delete"):
                raise _bad(f"Unknown @search.action {action!r}.")
            planned.append((action, *self.checked(ix, fields, action, one)))
        ctx.units = max(1, len(planned))
        results = []
        for action, key, source in planned:
            old = ix.live.get(key)
            status, message = 200, None
            if action == "delete":
                # Why 200 for a key that is not there: deletes are idempotent
                if old is not None:
                    ix.note_window(now)
                    ix.remove(key)
            elif action == "merge" and old is None:
                status, message = 404, "Document not found."
            else:
                if action != "upload" and old is not None:
                    source = {**old.source, **source}
                status = 200 if old is not None else 201
                self.write(ix, key, {k: v for k, v in source.items() if v is not None}, now)
            results.append({"key": key, "status": message is None, "statusCode": status, "errorMessage": message})
        self.p._stats["writes"] += sum(r["status"] for r in results)
        ctx.detail.update(actions=len(planned), failed=sum(not r["status"] for r in results))
        return results

    def names(self, ix, select):
        """The fields a result shows: those selected, or all."""
        fields = self.public(ix)
        if not select or select == ["*"]:
            return list(fields)
        for name in select:
            if name not in fields:
                raise _bad(f"Could not find a property named '{name}' on type 'search.document'.")
        return select

    def view(self, ix, doc, names):
        """A document as the service returns it: every asked field, null or an empty list when it has no value."""
        out = {}
        for name in names:
            value = doc.source.get(name)
            if value is None:
                value = doc.id if name == ix.spec.key else [] if name in ix.spec.collections else None
            out[name] = json.loads(json.dumps(value)) if type(value) in (dict, list) else value
        return out

    def get(self, ix, kw, ctx, now):
        doc = ix.live.get(kw["key"])
        ctx.detail.update(id=kw["key"], found=doc is not None)
        self.p._stats["gets"] += 1
        return None if doc is None else self.view(ix, doc, self.names(ix, kw.get("select")))

    # Why the searchable documents: the service counts what has been indexed
    def count(self, ix, kw, ctx, now):
        self.p._stats["gets"] += 1
        return len(ix.docs)

    # ---- full text -------------------------------------------------------------------------------------------------
    def fields_of(self, ix, names):
        """The text fields a search reads for these searchable fields (all of them when none are named)."""
        if not names:
            return list(ix.spec.searchable.items())
        for name in names:
            if name not in ix.spec.searchable:
                raise _bad(f"'{name}' is not a searchable field of the index.")
        return [(n, ix.spec.searchable[n]) for n in names]

    def score(self, ix, node, fields, mode_all, matched):
        """{docnum: score} of one node of the parsed search text; `matched` gathers the tokens that hit, for
        highlights."""
        kind = node[0]
        if kind == "all":
            return dict.fromkeys(ix.docs, 1.0)
        if kind == "bool":
            return self.combine(ix, node[1], fields, mode_all, matched)
        if kind == "neg":
            gone = self.score(ix, node[1], fields, mode_all, set())
            return {dn: 0.0 for dn in ix.docs if dn not in gone}
        if kind == "boost":
            return {dn: s * node[2] for dn, s in self.score(ix, node[1], fields, mode_all, matched).items()}
        field, value = node[1], node[2]
        targets = self.fields_of(ix, [field]) if field else fields
        evaluator = Evaluator(ix)
        out = {}
        if kind in ("term", "phrase"):
            tokens = analyze(value)
            per_token = []
            for token in tokens:
                found = {}
                for _, text_field in targets:
                    evaluator._bm25_token(text_field, token, found, True)
                if found:
                    matched.add(token)
                per_token.append(found)
            if not per_token:
                return {}
            # Why all for a phrase: its words must all be there, next to each other
            every = kind == "phrase" or mode_all
            keep = set(per_token[0])
            for found in per_token[1:]:
                keep = keep & found.keys() if every else keep | found.keys()
            if kind == "phrase":
                keep = {dn for dn in keep if any(self.has_phrase(ix.docs[dn], name, tokens) for name, _ in targets)}
            return {dn: sum(found.get(dn, 0.0) for found in per_token) for dn in keep}
        for _, text_field in targets:
            vocabulary = ix.text_post[text_field]
            if kind == "fuzzy":
                near = sorted((d, t) for d, t in ((_distance(value, t, node[3]), t) for t in vocabulary)
                              if d <= node[3])[:_MAX_FUZZY]
                for _, token in near:
                    found = {}
                    evaluator._bm25_token(text_field, token, found, True)
                    matched.add(token)
                    for dn, s in found.items():
                        out[dn] = max(s, out.get(dn, 0.0))
            else:
                test = (lambda t: t.startswith(value)) if kind == "prefix" else re.compile(value).fullmatch
                for token in vocabulary:
                    if test(token):
                        matched.add(token)
                        # Why 1.0: prefix, wildcard and regex queries are not ranked by frequency
                        out.update(dict.fromkeys(vocabulary[token], 1.0))
        return out

    def combine(self, ix, clauses, fields, mode_all, matched):
        """Lucene's boolean rule: every must, none of the must-nots, and without a must at least one should."""
        musts, shoulds, nots = [], [], []
        for occur, node in clauses:
            found = self.score(ix, node, fields, mode_all, set() if occur == "not" else matched)
            (musts if occur == "must" else nots if occur == "not" else shoulds).append(found)
        if musts:
            keep = set(musts[0]).intersection(*musts[1:])
            out = {dn: sum(m[dn] for m in musts) + sum(s.get(dn, 0.0) for s in shoulds) for dn in keep}
        else:
            out = {}
            for found in shoulds:
                for dn, s in found.items():
                    out[dn] = out.get(dn, 0.0) + s
        for found in nots:
            for dn in found:
                out.pop(dn, None)
        return out

    def has_phrase(self, doc, field, tokens):
        n = len(tokens)
        for value in values_at(doc.source, field.split(".")):
            words = analyze(value) if isinstance(value, str) else []
            if any(words[i:i + n] == tokens for i in range(len(words) - n + 1)):
                return True
        return False

    # ---- filter, order, facets -------------------------------------------------------------------------------------
    def passes(self, doc, node, element=None):
        kind = node[0]
        if kind == "and":
            return self.passes(doc, node[1], element) and self.passes(doc, node[2], element)
        if kind == "or":
            return self.passes(doc, node[1], element) or self.passes(doc, node[2], element)
        if kind == "not":
            return not self.passes(doc, node[1], element)
        if kind == "const":
            return node[1]
        if kind in ("any", "all"):
            values = doc.exact.get(node[1], [])
            if node[2] is None:
                return bool(values)
            return (any if kind == "any" else all)(self.passes(doc, node[2], v) for v in values)
        field = node[1] if kind == "in" else node[2]
        if field is None:
            have = element
        else:
            values = doc.exact.get(field)
            have = values[0] if values else None
        if kind == "in":
            return have in node[2]
        verb, wanted = node[1], node[3]
        if verb == "eq":
            return have == wanted
        if verb == "ne":
            return have != wanted
        if have is None or wanted is None:
            return False
        return have > wanted if verb == "gt" else have >= wanted if verb == "ge" \
            else have < wanted if verb == "lt" else have <= wanted

    def sortable(self, ix, field, what):
        found = ix.fields.get(field)
        if found is None or found[0] not in EXACT or field in ix.spec.collections:
            raise _bad(f"'{field}' is not {what}. Only single-valued keyword, number, date and boolean fields are.")
        return found[0]

    def ordered(self, ix, scores, order_by):
        """Docnums in order. Why nulls first ascending and last descending: the service's rule."""
        if not order_by:
            return sorted(scores, key=lambda dn: (-scores[dn], dn))
        specs = []
        for item in order_by:
            parts = item.split()
            if len(parts) not in (1, 2) or parts[1:] not in ([], ["asc"], ["desc"]):
                raise _bad(f"Invalid $orderby clause {item!r}.")
            field, desc = parts[0], parts[1:] == ["desc"]
            if field != "search.score()":
                if field.startswith("geo."):
                    raise _bad("geo.distance is not simulated.")
                self.sortable(ix, field, "sortable")
            specs.append((field, desc))

        def key(dn):
            out = []
            for field, desc in specs:
                value = scores[dn] if field == "search.score()" else (ix.docs[dn].exact.get(field) or [None])[0]
                if value is None:
                    out.append((1, 0) if desc else (0, 0))
                else:
                    out.append((0, _Rev(value)) if desc else (1, value))
            out.append(dn)
            return out

        return sorted(scores, key=key)

    def facet(self, ix, text, found):
        """One facet expression ("category,count:5,sort:value") over the matched documents."""
        field, *options = [p.strip() for p in text.split(",")]
        chosen = dict(o.split(":", 1) for o in options if ":" in o)
        ftype = self.facetable(ix, field)
        if len(chosen) != len(options) or set(chosen) - {"count", "sort", "interval", "values"} \
                or len(set(chosen) & {"interval", "values"}) + bool(set(chosen) & {"count", "sort"}) > 1:
            raise _bad(f"Invalid facet expression {text!r}.")
        counts = {}
        for dn in found:
            for value in set(ix.docs[dn].exact.get(field, ())):
                counts[value] = counts.get(value, 0) + 1
        shown = _date_text if ftype == "date" else lambda v: v
        try:
            if "values" in chosen:
                edges = [parse_date(v.strip()) if ftype == "date" else float(v) for v in chosen["values"].split("|")]
                bounds = list(zip([None, *edges], [*edges, None]))
                out = []
                for low, high in bounds:
                    bucket = {"count": sum(n for v, n in counts.items()
                                           if (low is None or v >= low) and (high is None or v < high))}
                    if low is not None:
                        bucket["from"] = shown(low)
                    if high is not None:
                        bucket["to"] = shown(high)
                    out.append(bucket)
                return field, out
            if "interval" in chosen:
                buckets = {}
                for value, n in counts.items():
                    start = _bucket(value, chosen["interval"], ftype)
                    buckets[start] = buckets.get(start, 0) + n
                return field, [{"value": shown(v), "count": buckets[v]} for v in sorted(buckets)]
            order = chosen.get("sort", "count")
            keys = {"count": lambda v: (-counts[v], v), "-count": lambda v: (counts[v], v), "value": lambda v: v,
                    "-value": lambda v: _Rev(v)}
            top = int(chosen.get("count", 10))
            values = sorted(counts, key=keys[order])
        except (ValueError, KeyError, BadValue, ZeroDivisionError):
            raise _bad(f"Invalid facet expression {text!r}.") from None
        return field, [{"value": shown(v), "count": counts[v]} for v in (values[:top] if top else values)]

    def facetable(self, ix, field):
        found = ix.fields.get(field)
        if found is None or found[0] not in EXACT:
            raise _bad(f"'{field}' is not a facetable field. Only keyword, number, date and boolean fields are.")
        return found[0]

    def highlights(self, ix, doc, fields, tokens, pre, post):
        """{field: [sentences with the matched words marked]}."""
        out = {}

        def mark(m):
            return pre + m[0] + post if m[0].lower() in tokens else m[0]

        for name in fields:
            fragments = []
            for value in values_at(doc.source, name.split(".")):
                for sentence in _SENTENCE.findall(value) if isinstance(value, str) else ():
                    if not tokens.isdisjoint(analyze(sentence)):
                        fragments.append(_TOKEN.sub(mark, sentence.strip()))
            if fragments:
                out[name] = fragments[:5]
        return out

    def search(self, ix, kw, ctx, now):
        """One page: {hits, count, facets, more}. `more` is the next page's skip and top, or None."""
        top, skip = kw.get("top"), kw.get("skip") or 0
        if top is not None and (type(top) is not int or top < 0):
            raise _bad("$top must be a whole number of 0 or more.")
        if type(skip) is not int or not 0 <= skip <= _MAX_SKIP:
            raise _bad("Value must be between 0 and 100000. Parameter name: $skip")
        mode_all = kw.get("mode") == "all"
        fields = self.fields_of(ix, kw.get("fields"))
        text = (kw.get("text") or "").strip()
        matched = set()
        if text in ("", "*"):
            scores = dict.fromkeys(ix.docs, 1.0)
        else:
            try:
                scores = self.score(ix, parse_search(text, kw.get("full"), mode_all), fields, mode_all, matched)
            except RecursionError:
                raise _bad("The search text is nested too deeply.") from None
        if kw.get("filter"):
            tree = parse_filter(kw["filter"], ix.spec)
            scores = {dn: s for dn, s in scores.items() if self.passes(ix.docs[dn], tree)}
        names = self.names(ix, kw.get("select"))
        marked = kw.get("highlight") or []
        self.fields_of(ix, marked)
        facets = dict(self.facet(ix, f, scores) for f in kw.get("facets") or ())
        size = min(_DEFAULT_PAGE if top is None else top, _MAX_PAGE)
        page = self.ordered(ix, scores, kw.get("order_by"))[skip:skip + size]
        hits = []
        for dn in page:
            doc = ix.docs[dn]
            hit = self.view(ix, doc, names)
            hit.update({"@search.score": scores[dn], "@search.highlights": self.highlights(
                ix, doc, marked, matched, kw.get("pre") or "<em>", kw.get("post") or "</em>") if marked else None})
            hits.append(hit)
        # Why only then: with a top of at most 1,000 the answer is complete; without one, or past 1,000, more follow
        more = None
        if skip + size < len(scores) and (top is None or top > size):
            more = {"skip": skip + size, "top": None if top is None else top - size}
        self.p._stats["searches"] += 1
        self.p._stats["docs_matched"] += len(scores)
        self.p._stats["hits_returned"] += len(hits)
        ctx.detail.update(matched=len(scores), returned=len(hits))
        return {"hits": hits, "count": len(scores) if kw.get("count") else None, "facets": facets or None,
                "more": more}

    # ---- suggestions -----------------------------------------------------------------------------------------------
    def suggestions(self, ix, kw):
        """(the suggester's fields to read, the typed words, how many to return, a filter)."""
        fields = ix.spec.suggesters.get(kw.get("suggester"))
        if fields is None:
            raise _bad(f"The specified suggester name '{kw.get('suggester')}' does not exist in this index definition.")
        named = kw.get("fields")
        if named:
            if not set(named) <= set(fields):
                raise _bad("searchFields must be fields of the suggester.")
            fields = named
        text = kw.get("text") or ""
        if not text.strip() or len(text) > 100:
            raise _bad("The search text for suggest and autocomplete has 1 to 100 characters.")
        top = kw.get("top")
        top = 5 if top is None else top
        if type(top) is not int or not 1 <= top <= _MAX_SUGGESTIONS:
            raise _bad("$top must be between 1 and 100.")
        where = parse_filter(kw["filter"], ix.spec) if kw.get("filter") else None
        return fields, analyze(text), top, where

    def terms_of(self, ix, fields, word, fuzzy):
        """{token of the suggester's fields that completes `word`}."""
        out = set()
        for name in fields:
            for token in ix.text_post[ix.spec.searchable[name]]:
                if token.startswith(word) or fuzzy and _distance(word, token[:len(word)], 1) <= 1:
                    out.add(token)
        return out

    def matching(self, ix, fields, words, fuzzy, where):
        """(docnums holding every word, the last one as a prefix; the tokens that completed it)."""
        if not words:
            return [], set()
        endings = self.terms_of(ix, fields, words[-1], fuzzy)
        found = set()
        texts = [ix.spec.searchable[n] for n in fields]
        for token in endings:
            for text_field in texts:
                found.update(ix.text_post[text_field].get(token, ()))
        for word in words[:-1]:
            found &= {dn for t in texts for dn in ix.text_post[t].get(word, ())}
        if where is not None:
            found = {dn for dn in found if self.passes(ix.docs[dn], where)}
        return sorted(found), endings

    def suggest(self, ix, kw, ctx, now):
        fields, words, top, where = self.suggestions(ix, kw)
        found, endings = self.matching(ix, fields, words, kw.get("fuzzy"), where)
        if kw.get("order_by"):
            found = self.ordered(ix, dict.fromkeys(found, 1.0), kw["order_by"])
        names = self.names(ix, kw.get("select") or [ix.spec.key])
        hit_tokens = endings | set(words[:-1])
        out = []
        for dn in found[:top]:
            doc = ix.docs[dn]
            # Why the first field that holds a match: its text is the suggestion shown
            text = next((v for n in fields for v in values_at(doc.source, n.split("."))
                         if isinstance(v, str) and not hit_tokens.isdisjoint(analyze(v))), "")
            if kw.get("pre") or kw.get("post"):
                text = _TOKEN.sub(lambda m: (kw.get("pre") or "") + m[0] + (kw.get("post") or "")
                                  if m[0].lower() in hit_tokens else m[0], text)
            out.append({**self.view(ix, doc, names), "@search.text": text})
        self.p._stats["searches"] += 1
        ctx.detail["returned"] = len(out)
        return out

    def autocomplete(self, ix, kw, ctx, now):
        fields, words, top, where = self.suggestions(ix, kw)
        mode = kw.get("mode") or "oneTerm"
        if mode not in ("oneTerm", "twoTerms", "oneTermWithContext"):
            raise _bad(f"Invalid autocompleteMode {mode!r}.")
        if not words:
            return []
        typed = kw["text"].rstrip()
        head = typed[:typed.lower().rfind(words[-1])]
        before = words[:-1] if mode == "oneTermWithContext" else []
        found, endings = self.matching(ix, fields, words, kw.get("fuzzy"), where)
        counts = {}
        for dn in found:
            for name in fields:
                for value in values_at(ix.docs[dn].source, name.split(".")):
                    tokens = analyze(value) if isinstance(value, str) else []
                    for i, token in enumerate(tokens):
                        if token not in endings or before and tokens[max(0, i - len(before)):i] != before:
                            continue
                        term = token
                        if mode == "twoTerms":
                            if i + 1 >= len(tokens):
                                continue
                            term = f"{token} {tokens[i + 1]}"
                        counts.setdefault(term, set()).add(dn)
        pre, post = kw.get("pre") or "", kw.get("post") or ""
        out = []
        for term in sorted(counts, key=lambda t: (-len(counts[t]), t))[:top]:
            shown = " ".join([*before, term])
            out.append({"text": f"{pre}{shown}{post}",
                        "queryPlusText": f"{pre}{head[:len(head) - sum(len(w) + 1 for w in before)]}{shown}{post}"})
        self.p._stats["searches"] += 1
        ctx.detail["returned"] = len(out)
        return out

    def analyze(self, ix, kw, ctx, now):
        """The tokens of a text under an analyzer."""
        name = kw.get("analyzer")
        if name not in ("standard", "standard.lucene"):
            raise _bad(f"Only the standard analyzer is simulated, not {name!r}.")
        return [{"token": m[0].lower(), "startOffset": m.start(), "endOffset": m.end(), "position": i}
                for i, m in enumerate(_TOKEN.finditer(kw.get("text") or ""))]


def _distance(a, b, most):
    """Edit distance with swapped neighbours as one edit, or most + 1 when it is larger."""
    if abs(len(a) - len(b)) > most:
        return most + 1
    before, row = None, list(range(len(b) + 1))
    for i in range(1, len(a) + 1):
        following = [i] + [0] * len(b)
        for j in range(1, len(b) + 1):
            following[j] = min(row[j] + 1, following[j - 1] + 1, row[j - 1] + (a[i - 1] != b[j - 1]))
            if i > 1 and j > 1 and a[i - 1] == b[j - 2] and a[i - 2] == b[j - 1]:
                following[j] = min(following[j], before[j - 2] + 1)
        before, row = row, following
    return row[-1] if row[-1] <= most else most + 1


def _bucket(value, interval, ftype):
    """The start of the bucket `value` falls in: a number step, or a calendar unit for dates."""
    if ftype != "date":
        step = float(interval)
        if step <= 0 or ftype not in ("integer", "float"):
            raise ValueError(interval)
        start = math.floor(value / step) * step
        return int(start) if ftype == "integer" else start
    when = _EPOCH + _dt.timedelta(milliseconds=value)
    day = when.replace(hour=0, minute=0, second=0, microsecond=0)
    starts = {"minute": when.replace(second=0, microsecond=0), "hour": when.replace(minute=0, second=0, microsecond=0),
              "day": day, "week": day - _dt.timedelta(days=day.weekday()), "month": day.replace(day=1),
              "quarter": day.replace(month=(day.month - 1) // 3 * 3 + 1, day=1), "year": day.replace(month=1, day=1)}
    return (starts[interval] - _EPOCH) // _dt.timedelta(milliseconds=1)
