"""The Query DSL subset (24-FORMATS.md section 7.2) over one refreshed index: matching, scoring, sorting, _source.

Subset: match_all, match (operator), multi_match (best_fields, no boosts), term, terms, range, bool (must, filter,
should, must_not, minimum_should_match). Everything else answers a 400 that names it.

Scoring: Lucene's BM25 as OpenSearch uses it (k1 = 1.2, b = 0.75, Lucene 8+ form without the (k1 + 1) factor):
    idf  = ln(1 + (N - n + 0.5) / (n + 0.5))      N = searchable docs with the field, n = docs with the term
    tf'  = tf / (tf + k1 * (1 - b + b * dl / avgdl))
    score(term) = idf * tf'; a match sums its tokens; bool sums must and matching should clauses.
Keyword terms have no length norm (dl = avgdl); term on numbers, dates and booleans, terms and range score 1.0;
filter context scores 0. Why not OpenSearch's exact numbers: Lucene stores document lengths in one lossy byte, uses
32-bit floats and keeps statistics per shard including deleted documents; the simulator uses exact lengths on one
shard, so the ORDER of results matches for ordinary data while the digits of `_score` may differ.
"""

import heapq
import math
import re
from bisect import bisect_left, bisect_right

from .search_schema import EXACT, BadValue, analyze, exact_value

# Why Lucene's defaults: OpenSearch's default similarity is BM25 with these parameters.
K1 = 1.2
B = 0.75
# Why named refusals: real queries outside the first subset must say "not available here", not "unknown".
_REFUSED = frozenset({"query_string", "simple_query_string", "geo_distance", "geo_bounding_box", "nested",
                      "function_score", "more_like_this", "knn", "script", "dis_max", "boosting"})


class QueryError(Exception):
    """A 400 the engine answers: (error type, reason). Why a type: opensearch-py's RequestError carries it as `error`."""

    # Why both: the part builds OpenSearch's error body from them
    def __init__(self, etype, reason):
        super().__init__(reason)
        self.etype = etype
        self.reason = reason


# Why: a malformed or unknown query is OpenSearch's parsing_exception
def _parsing(reason):
    return QueryError("parsing_exception", reason)


def _shard(reason):
    # Why this type: a query that parses but fails on the data (a bad number, sorting a text field) is reported by
    # OpenSearch as search_phase_execution_exception with the shard's reason.
    return QueryError("search_phase_execution_exception", reason)


def _clauses(value, name):
    """A bool clause as a list (OpenSearch takes one query or a list)."""
    if isinstance(value, dict):
        return [value]
    if isinstance(value, list) and all(isinstance(q, dict) for q in value):
        return value
    raise _parsing(f"[bool] query does not support [{name}] as {type(value).__name__}")


def _one_field(qname, body):
    """(field, spec) of a single-field leaf such as {"match": {"name": "pizza"}}."""
    if not isinstance(body, dict) or len(body) != 1:
        if isinstance(body, dict) and len(body) > 1:
            a, b = list(body)[:2]
            raise _parsing(f"[{qname}] query doesn't support multiple fields, found [{a}] and [{b}]")
        raise _parsing(f"[{qname}] query malformed, no field to query")
    return next(iter(body.items()))


class Evaluator:
    """Runs one query on one index. Why a class: the index and the scoring flag travel together through the tree."""

    __slots__ = ("ix",)

    # Why only the index: everything else is per call
    def __init__(self, ix):
        self.ix = ix

    def run(self, query, scoring=True):
        """{docnum: score} of every searchable document that matches `query`."""
        if not isinstance(query, dict) or len(query) != 1:
            raise _parsing("a query must be an object with exactly one query type, such as {\"match\": {...}}")
        qname, body = next(iter(query.items()))
        if qname in _REFUSED:
            raise _parsing(f"[{qname}] is not available in the simulated search engine; use match, multi_match, "
                           "term, terms, range or bool")
        fn = _LEAVES.get(qname)
        if fn is None:
            raise _parsing(f"unknown query [{qname}]")
        if qname == "bool" and isinstance(body, dict) and "boost" in body:
            boost = body["boost"]
            return {dn: s * boost for dn, s in fn(self, {k: v for k, v in body.items() if k != "boost"}, scoring).items()}
        return fn(self, body, scoring)

    # ---- field helpers ----------------------------------------------------------------------------------------
    def _type(self, field, qname):
        """The field's mapped type, or None when unmapped. Why None (not an error): OpenSearch matches nothing on an
        unmapped field; geo points are stored but not searchable yet."""
        found = self.ix.fields.get(field)
        if found is None:
            return None
        if found[0] == "geo_point":
            raise _shard(f"[{qname}] on geo_point field [{field}] is not available yet (geo queries come later)")
        return found[0]

    # Why: a query value the field type cannot parse is a 400 naming the value, field and type
    def _exact(self, ftype, field, value):
        try:
            return exact_value(ftype, value)
        except BadValue:
            raise _shard(f"failed to create query: cannot parse [{value!r}] as {ftype} for field [{field}]") from None

    def _bm25_token(self, field, token, out, scoring):
        """Add one token's BM25 score per matching document into `out` (a dict that may already hold scores)."""
        holders = self.ix.text_post[field].get(token)
        if not holders:
            return
        if not scoring:
            for dn in holders:
                out[dn] = out.get(dn, 0.0)
            return
        n_docs, total = self.ix.text_stats[field]
        idf = math.log(1 + (n_docs - len(holders) + 0.5) / (len(holders) + 0.5))
        avgdl = total / n_docs
        docs = self.ix.docs
        for dn, tf in holders.items():
            dl = docs[dn].lens[field]
            out[dn] = out.get(dn, 0.0) + idf * tf / (tf + K1 * (1 - B + B * dl / avgdl))

    def _keyword_score(self, field, holders, scoring):
        """BM25 of one keyword term: no length norm, so tf' = 1 / (1 + k1)."""
        if not scoring:
            return dict.fromkeys(holders, 0.0)
        n_docs = self.ix.exact_docs[field]
        s = math.log(1 + (n_docs - len(holders) + 0.5) / (len(holders) + 0.5)) / (1 + K1)
        return dict.fromkeys(holders, s)

    def _term(self, ftype, field, value, scoring):
        """One exact term: a token on a text field (not analyzed), a value on an exact field."""
        if ftype == "text":
            out = {}
            self._bm25_token(field, value if isinstance(value, str) else str(value), out, scoring)
            return out
        holders = self.ix.exact_post[field].get(self._exact(ftype, field, value))
        if not holders:
            return {}
        if ftype == "keyword":
            return self._keyword_score(field, holders, scoring)
        return dict.fromkeys(holders, 1.0 if scoring else 0.0)

    def _match_field(self, field, text, operator, scoring):
        ftype = self._type(field, "match")
        if ftype is None:
            return {}
        if ftype != "text":
            # Why a term: match on a keyword, number, date or boolean is not analyzed; it is an exact lookup.
            return self._term(ftype, field, text, scoring)
        tokens = analyze(text if isinstance(text, str) else str(text))
        if not tokens:
            return {}
        if operator == "or":
            out = {}
            for tok in tokens:
                self._bm25_token(field, tok, out, scoring)
            return out
        # Why intersect from the rarest token: AND keeps only documents holding every token, so start small.
        holders = sorted((self.ix.text_post[field].get(t) or {} for t in set(tokens)), key=len)
        if not holders[0]:
            return {}
        keep = set(holders[0]).intersection(*holders[1:])
        out = {}
        for tok in tokens:
            self._bm25_token(field, tok, out, scoring)
        return {dn: s for dn, s in out.items() if dn in keep}


# ---- the leaves -----------------------------------------------------------------------------------------------

# Why: every searchable document, score 1.0 (0 in filter context)
def _match_all(ev, body, scoring):
    if body not in ({}, None):
        raise _parsing("[match_all] query does not support any field")
    return dict.fromkeys(ev.ix.docs, 1.0 if scoring else 0.0)


def _match_spec(qname, spec):
    """(query text, operator) from {"f": "text"} or {"f": {"query": ..., "operator": "and"}}."""
    if isinstance(spec, dict):
        unknown = sorted(set(spec) - {"query", "operator", "boost", "fuzziness"})
        if unknown:
            raise _parsing(f"[{qname}] query does not support [{unknown[0]}]")
        if "query" not in spec:
            raise _parsing(f"[{qname}] requires query value")
        text, operator = spec["query"], str(spec.get("operator", "or")).lower()
    else:
        text, operator = spec, "or"
    if operator not in ("or", "and"):
        raise _parsing(f"[{qname}] operator must be OR or AND, got [{operator}]")
    if isinstance(text, (dict, list)) or text is None:
        raise _parsing(f"[{qname}] unknown token [{type(text).__name__}] after [query]")
    return text, operator


# Why: match on one field (analyzed on text, exact elsewhere)
def _match(ev, body, scoring):
    field, spec = _one_field("match", body)
    text, operator = _match_spec("match", spec)
    options = spec if isinstance(spec, dict) else {}
    if "fuzziness" in options and ev._type(field, "match") == "text":
        from .search_more import fuzzy_field
        out = fuzzy_field(ev, field, analyze(str(text)), options["fuzziness"], operator, scoring)
    else:
        out = ev._match_field(field, text, operator, scoring)
    boost = options.get("boost", 1)
    return out if boost == 1 else {dn: s * boost for dn, s in out.items()}


# Why: multi_match best_fields over a list of plain field names (no boosts at first, 24 section 7.2)
def _multi_match(ev, body, scoring):
    if not isinstance(body, dict):
        raise _parsing("[multi_match] query malformed")
    unknown = sorted(set(body) - {"query", "fields", "type", "operator"})
    if unknown:
        raise _parsing(f"[multi_match] query does not support [{unknown[0]}]")
    kind = body.get("type", "best_fields")
    if kind not in ("best_fields", "phrase", "phrase_prefix", "bool_prefix", "most_fields"):
        raise _parsing(f"[multi_match] type [{kind}] is not available in the simulated search engine; "
                       "use best_fields, most_fields, phrase, phrase_prefix or bool_prefix")
    fields = body.get("fields")
    if not isinstance(fields, list) or not fields or not all(isinstance(f, str) for f in fields):
        raise _parsing("[multi_match] needs a list of field names in [fields]")
    boosts = {}
    for f in fields:
        name, _, boost = f.partition("^")
        if "*" in name:
            raise _parsing(f"[multi_match] field [{f}]: wildcards are not available; list plain field names")
        try:
            boosts[name] = float(boost) if boost else 1.0
        except ValueError:
            raise _parsing(f"[multi_match] field [{f}]: the boost after ^ must be a number") from None
    text, operator = _match_spec("multi_match", {k: v for k, v in body.items() if k in ("query", "operator")})
    # Why the best field's score: best_fields with tie_breaker 0 scores a document by its single best field.
    out = {}
    for f, boost in boosts.items():
        if kind in ("phrase", "phrase_prefix"):
            scores = ev.run({"match_phrase" + ("_prefix" if kind == "phrase_prefix" else ""): {f: str(text)}}, scoring)
        elif kind == "bool_prefix":
            # Why: every word as a term, the last one as the start of a term (search as you type)
            words = analyze(str(text))
            should = [{"term": {f: w}} for w in words[:-1]] + ([{"prefix": {f: words[-1]}}] if words else [])
            scores = ev.run({"bool": {"should": should, "minimum_should_match": len(should) if operator == "and" else 1}},
                            scoring) if should else {}
        else:
            scores = ev._match_field(f, text, operator, scoring)
        for dn, s in scores.items():
            s *= boost
            if kind == "most_fields":
                out[dn] = out.get(dn, 0.0) + s
            elif s > out.get(dn, -1.0):
                out[dn] = s
    return out


# Why: term, an exact lookup that is never analyzed
def _term_leaf(ev, body, scoring):
    field, spec = _one_field("term", body)
    if isinstance(spec, dict):
        if "value" not in spec or set(spec) - {"value", "boost"}:
            raise _parsing("[term] query takes a value or {\"value\": ...}")
        boost, spec = spec.get("boost", 1), spec["value"]
    else:
        boost = 1
    if isinstance(spec, (dict, list)) or spec is None:
        raise _parsing("[term] query does not support an array or object as its value")
    ftype = ev._type(field, "term")
    out = {} if ftype is None else ev._term(ftype, field, spec, scoring)
    return out if boost == 1 else {dn: s * boost for dn, s in out.items()}


# Why: terms, any of several exact values
def _terms(ev, body, scoring):
    field, values = _one_field("terms", body)
    if not isinstance(values, list):
        raise _parsing("[terms] query requires an array of values for the field")
    ftype = ev._type(field, "terms")
    if ftype is None:
        return {}
    out = {}
    # Why constant 1.0: the terms query is a constant-score query in OpenSearch.
    for v in values:
        out.update(dict.fromkeys(ev._term(ftype, field, v, False), 1.0 if scoring else 0.0))
    return out


_BOUNDS = ("gte", "gt", "lte", "lt")


# Why: range on numbers, dates and keywords, by bisect over the field's sorted distinct values
def _range(ev, body, scoring):
    field, spec = _one_field("range", body)
    if not isinstance(spec, dict) or not spec or set(spec) - set(_BOUNDS):
        bad = sorted(set(spec) - set(_BOUNDS)) if isinstance(spec, dict) else []
        raise _parsing(f"[range] query does not support [{bad[0]}]" if bad else "[range] query needs gte, gt, lte or lt")
    ftype = ev._type(field, "range")
    if ftype is None:
        return {}
    if ftype == "text":
        raise _shard(f"[range] on text field [{field}] is not available in the simulated search engine; map it as keyword")
    ordered = ev.ix.exact_sorted[field]
    lo, hi = 0, len(ordered)
    if ftype == "date":
        spec = {k: _date_math(ev, v) for k, v in spec.items()}
    # Why two bisects over the distinct values: the cost follows the matching values, not the index size.
    if "gte" in spec:
        lo = max(lo, bisect_left(ordered, ev._exact(ftype, field, spec["gte"])))
    if "gt" in spec:
        lo = max(lo, bisect_right(ordered, ev._exact(ftype, field, spec["gt"])))
    if "lte" in spec:
        hi = min(hi, bisect_right(ordered, ev._exact(ftype, field, spec["lte"])))
    if "lt" in spec:
        hi = min(hi, bisect_left(ordered, ev._exact(ftype, field, spec["lt"])))
    post = ev.ix.exact_post[field]
    out = {}
    s = 1.0 if scoring else 0.0
    for i in range(lo, hi):
        out.update(dict.fromkeys(post[ordered[i]], s))
    return out


_DATE_MATH = re.compile(r"^now(?:([+-])(\d+)([smhdwMy]))?(?:/d)?$")
# Why fixed lengths for month and year: the bound only has to fall on the right side of a test's dates
_SPAN_MS = {"s": 1000, "m": 60_000, "h": 3_600_000, "d": 86_400_000, "w": 604_800_000, "M": 2_629_800_000,
            "y": 31_557_600_000}


# Why: `now-7d` in a range is how a design asks for recent items; now is the simulated clock
def _date_math(ev, value):
    m = _DATE_MATH.match(value) if isinstance(value, str) else None
    if m is None:
        return value
    moment = ev.ix.now_ms
    if m.group(1):
        span = int(m.group(2)) * _SPAN_MS[m.group(3)]
        moment += span if m.group(1) == "+" else -span
    return moment - moment % 86_400_000 if value.endswith("/d") else moment


def _intersect(acc, more, add):
    """Documents in both; `add` sums the scores (must) or keeps the first (filter)."""
    if acc is None:
        return dict(more)
    small, big = (acc, more) if len(acc) <= len(more) else (more, acc)
    if add:
        return {dn: acc[dn] + more[dn] for dn in small if dn in big}
    return {dn: acc[dn] for dn in small if dn in big}


# Why: bool, the combinator of every real search (text in must/should, filters in filter/must_not)
def _bool(ev, body, scoring):
    if not isinstance(body, dict):
        raise _parsing("[bool] query malformed")
    unknown = sorted(set(body) - {"must", "filter", "should", "must_not", "minimum_should_match"})
    if unknown:
        raise _parsing(f"[bool] query does not support [{unknown[0]}]")
    must = [ev.run(q, scoring) for q in _clauses(body.get("must", []), "must")]
    filt = [ev.run(q, False) for q in _clauses(body.get("filter", []), "filter")]
    should = [ev.run(q, scoring) for q in _clauses(body.get("should", []), "should")]
    must_not = [ev.run(q, False) for q in _clauses(body.get("must_not", []), "must_not")]
    msm = body.get("minimum_should_match")
    if msm is None:
        # Why: OpenSearch's default is 1 when should stands alone and 0 beside must or filter.
        msm = 1 if should and not must and not filt else 0
    elif type(msm) is not int:
        raise _parsing("[bool] minimum_should_match must be a whole number here")
    acc = None
    for m in must:
        acc = _intersect(acc, m, True)
    for f in filt:
        acc = _intersect(acc, {dn: 0.0 for dn in f}, True) if acc is not None else dict.fromkeys(f, 0.0)
    if should:
        counts, sums = {}, {}
        for sq in should:
            for dn, s in sq.items():
                counts[dn] = counts.get(dn, 0) + 1
                sums[dn] = sums.get(dn, 0.0) + s
        if acc is None:
            acc = {dn: sums[dn] for dn, c in counts.items() if c >= msm}
        else:
            acc = {dn: s + sums.get(dn, 0.0) for dn, s in acc.items() if counts.get(dn, 0) >= msm}
    if acc is None:
        # Why match_all with score 0 (only must_not) or 1 (empty bool): OpenSearch's BoolQueryBuilder adds a
        # match_all as a filter when no positive clause exists, and an empty bool is match_all.
        acc = dict.fromkeys(ev.ix.docs, 0.0 if must_not or not scoring else 1.0)
    for mn in must_not:
        for dn in mn:
            acc.pop(dn, None)
    return acc


# Why a table: the evaluator looks a query type up once and never branches on its name.
_LEAVES = {"match_all": _match_all, "match": _match, "multi_match": _multi_match, "term": _term_leaf,
           "terms": _terms, "range": _range, "bool": _bool}


# ---- sorting --------------------------------------------------------------------------------------------------

class _Rev:
    """A value that sorts in reverse. Why: descending text cannot be negated like a number."""

    __slots__ = ("v",)

    # Why: wraps one comparable value
    def __init__(self, v):
        self.v = v

    # Why reversed: a larger value comes first
    def __lt__(self, other):
        return other.v < self.v

    # Why: tuple comparison asks for equality before order
    def __eq__(self, other):
        return self.v == other.v


def parse_sort(ix, sort):
    """[(field, descending)] from OpenSearch's spellings; "_score" and "_doc" are the built-in keys."""
    items = sort if isinstance(sort, list) else [sort]
    out = []
    for item in items:
        if isinstance(item, str):
            field, order = item, ("desc" if item == "_score" else "asc")
        elif isinstance(item, dict) and len(item) == 1:
            field, spec = next(iter(item.items()))
            if isinstance(spec, dict):
                if set(spec) - {"order"}:
                    raise _parsing(f"[sort] option [{sorted(set(spec) - {'order'})[0]}] is not available yet; use order")
                spec = spec.get("order", "desc" if field == "_score" else "asc")
            order = spec
        else:
            raise _parsing("[sort] takes a field name, {field: order} or a list of them")
        if order not in ("asc", "desc"):
            raise _parsing(f"[sort] order must be asc or desc, got [{order}]")
        if field not in ("_score", "_doc"):
            found = ix.fields.get(field)
            if found is None:
                raise _shard(f"No mapping found for [{field}] in order to sort on")
            if found[0] not in EXACT:
                # Why OpenSearch's own message: sorting a text field needs fielddata, which is off by default.
                raise _shard(f"Fielddata is disabled on text fields by default. Set fielddata=true on [{field}] in order "
                             "to load fielddata in memory by uninverting the inverted index. Alternatively use a keyword "
                             "field instead." if found[0] == "text" else f"cannot sort on [{field}] of type [{found[0]}]")
        out.append((field, order == "desc"))
    return out


def sort_value(doc, dn, score, field, desc):
    """The value a document sorts by: min of a multi-valued field ascending, max descending (OpenSearch's default)."""
    if field == "_score":
        return score
    if field == "_doc":
        return dn
    vals = doc.exact.get(field)
    if not vals:
        return None
    return max(vals) if desc else min(vals)


def top(ix, matches, specs, k):
    """The first `k` (docnum, score) pairs in sort order. Why a heap: nsmallest keeps k entries, so a page of 10 from
    100,000 matches costs n log 10, not a full sort. Ties break on docnum, the order documents became searchable."""
    docs = ix.docs
    if specs is None:
        return heapq.nsmallest(k, matches.items(), key=lambda p: (-p[1], p[0]))

    # Why missing values sort last in both orders: OpenSearch's default `missing: _last`.
    def key(p):
        dn, score = p
        parts = []
        for field, desc in specs:
            v = sort_value(docs[dn], dn, score, field, desc)
            if v is None:
                parts.append((1, 0))
            elif isinstance(v, str):
                parts.append((0, _Rev(v) if desc else v))
            else:
                parts.append((0, -v if desc else v))
        parts.append(dn)
        return parts

    return heapq.nsmallest(k, matches.items(), key=key)


# ---- _source --------------------------------------------------------------------------------------------------

def source_filter(spec):
    """(includes, excludes) from `_source`: True, False, a field, a list of fields or {includes, excludes}.
    Returns None for "no _source at all"."""
    if spec is True or spec is None:
        return [], []
    if spec is False:
        return None
    if isinstance(spec, str):
        return [spec], []
    if isinstance(spec, list) and all(isinstance(x, str) for x in spec):
        return list(spec), []
    if isinstance(spec, dict) and not set(spec) - {"includes", "excludes"}:
        inc, exc = spec.get("includes", []), spec.get("excludes", [])
        inc, exc = ([inc] if isinstance(inc, str) else inc), ([exc] if isinstance(exc, str) else exc)
        if all(isinstance(x, str) for x in inc + exc):
            return inc, exc
    raise _parsing("[_source] takes true, false, a field name, a list of field names or {includes, excludes}")


def _paths(node, prefix):
    """Every dotted path of an object."""
    for k, v in node.items():
        yield prefix + k
        if isinstance(v, dict):
            yield from _paths(v, prefix + k + ".")


def filtered(source, includes, excludes, copy):
    """The part of `source` the filter keeps, copied. Why dotted paths: a field inside an object is named a.b, as in
    the mapping; a path keeps its whole subtree."""
    if not includes and not excludes:
        return copy(source)
    # Why: `_source` patterns may hold a star, such as "address.*"; each is expanded to the paths it names
    def expand(patterns):
        out = []
        for pattern in patterns:
            if "*" not in pattern:
                out.append(pattern)
                continue
            regex = ".*".join(re.escape(piece) for piece in pattern.split("*"))
            out.extend(p for p in _paths(source, "") if re.fullmatch(regex, p))
        return out

    named = bool(includes)
    includes, excludes = expand(includes), expand(excludes)
    if named and not includes:
        return {}

    def walk(node, prefix):
        out = {}
        for k, v in node.items():
            p = prefix + k
            if p in excludes:
                continue
            whole = not includes or any(p == i or p.startswith(i + ".") for i in includes)
            inside = includes and any(i.startswith(p + ".") for i in includes)
            if isinstance(v, dict) and (inside and not whole or any(e.startswith(p + ".") for e in excludes)):
                sub = walk(v, p + ".")
                if sub:
                    out[k] = sub
            elif whole:
                out[k] = copy(v)
        return out

    return walk(source, "")
