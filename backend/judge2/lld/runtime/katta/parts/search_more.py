"""More of OpenSearch's Query DSL than search_query.py's first leaves: phrases, prefixes, wildcards, fuzziness, exists,
ids, constant_score, then aggregations and highlighting.

Why its own file: each is a small addition on the same index, and search_query.py stays the scoring core. Checked
against OpenSearch 3 by test/twins/opensearch. Importing this module registers the leaves.
"""

import math
import re
import struct

from .search_query import B, K1, _LEAVES, QueryError, _one_field, _parsing, _shard
from .search_schema import _TOKEN, analyze, values_at

# Why 50: OpenSearch's max_expansions for fuzzy and phrase-prefix queries
_EXPANSIONS = 50
_DEFAULT_BUCKETS = 10


# ---- phrases -------------------------------------------------------------------------------------------------

def _positions(ix, doc, field):
    """{token: [positions]} of one text field. Why computed when asked: only phrase queries need positions, and only for
    the documents that hold every word. Why a gap of 100 between values: OpenSearch's position_increment_gap."""
    out, at = {}, 0
    for v in values_at(doc.source, ix.fields[field][1]):
        for token in analyze(v if isinstance(v, str) else str(v)):
            out.setdefault(token, []).append(at)
            at += 1
        at += 100
    return out


def _phrase_count(positions, groups, slop):
    """How often the words stand in order. `groups` holds, per place in the phrase, the tokens allowed there; `slop`
    is how many places the words may be apart from the exact phrase."""
    spots = [sorted(p for t in group for p in positions.get(t, ())) for group in groups]
    count = 0
    for first in spots[0]:
        moved, at, ok = 0, first, True
        for i, places in enumerate(spots[1:], 1):
            want = first + i
            if not places:
                ok = False
                break
            best = min(places, key=lambda p: abs(p - want))
            moved = max(moved, abs(best - want))
        if ok and moved <= slop:
            count += 1
    return count


def _phrase(ev, field, tokens, slop, last_is_prefix, scoring):
    ix = ev.ix
    if ev._type(field, "match_phrase") is None or not tokens:
        return {}
    if ix.fields[field][0] != "text":
        return ev._match_field(field, " ".join(tokens), "and", scoring)
    post = ix.text_post[field]
    groups = [[t] for t in tokens]
    if last_is_prefix:
        groups[-1] = sorted(t for t in post if t.startswith(tokens[-1]))[:_EXPANSIONS]
    holders = None
    for group in groups:
        here = set()
        for t in group:
            here.update(post.get(t, ()))
        holders = here if holders is None else holders & here
    if not holders:
        return {}
    n_docs, total = ix.text_stats[field]
    avgdl = total / n_docs
    # Why the words' idf summed: Lucene scores a phrase as one term with that weight and the phrase's frequency
    idf = sum(math.log(1 + (n_docs - len(post[t]) + 0.5) / (len(post[t]) + 0.5)) for g in groups for t in g if t in post)
    out = {}
    for dn in holders:
        freq = _phrase_count(_positions(ix, ix.docs[dn], field), groups, slop)
        if freq:
            dl = ix.docs[dn].lens[field]
            out[dn] = idf * freq / (freq + K1 * (1 - B + B * dl / avgdl)) if scoring else 0.0
    return out


def _phrase_spec(qname, spec, extra):
    if isinstance(spec, dict):
        unknown = sorted(set(spec) - {"query", "boost", extra})
        if unknown:
            raise _parsing(f"[{qname}] query does not support [{unknown[0]}]")
        if "query" not in spec:
            raise _parsing(f"[{qname}] requires query value")
        return str(spec["query"]), spec.get(extra), spec.get("boost", 1.0)
    return str(spec), None, 1.0


def _match_phrase(ev, body, scoring):
    field, spec = _one_field("match_phrase", body)
    text, slop, boost = _phrase_spec("match_phrase", spec, "slop")
    return _boosted(_phrase(ev, field, analyze(text), slop or 0, False, scoring), boost)


def _match_phrase_prefix(ev, body, scoring):
    field, spec = _one_field("match_phrase_prefix", body)
    text, _, boost = _phrase_spec("match_phrase_prefix", spec, "max_expansions")
    return _boosted(_phrase(ev, field, analyze(text), 0, True, scoring), boost)


def _boosted(scores, boost):
    if type(boost) not in (int, float) or boost < 0:
        raise _parsing("[boost] must be a number, 0 or more")
    return scores if boost == 1 else {dn: s * boost for dn, s in scores.items()}


# ---- terms found by a pattern --------------------------------------------------------------------------------

def _value_spec(qname, spec, key="value"):
    if isinstance(spec, dict):
        unknown = sorted(set(spec) - {key, "boost", "case_insensitive", "fuzziness", "rewrite"})
        if unknown or key not in spec:
            raise _parsing(f"[{qname}] query does not support [{unknown[0]}]" if unknown else f"[{qname}] needs [{key}]")
        return spec[key], spec
    return spec, {}


def _matching(ev, qname, body, scoring, test):
    """Documents holding any indexed term `test` accepts, each scoring 1.0. Why constant: OpenSearch scores prefix,
    wildcard and regexp as constant-score queries."""
    field, spec = _one_field(qname, body)
    value, options = _value_spec(qname, spec)
    ftype = ev._type(field, qname)
    if ftype is None:
        return {}
    if ftype not in ("text", "keyword"):
        raise _shard(f"Can only use {qname} queries on keyword and text fields - not on [{field}] which is of type [{ftype}]")
    post = ev.ix.text_post[field] if ftype == "text" else ev.ix.exact_post[field]
    fold = bool(options.get("case_insensitive"))
    wanted = str(value).lower() if fold else str(value)
    out = {}
    for term, holders in post.items():
        if test(term.lower() if fold else term, wanted):
            out.update(dict.fromkeys(holders, 1.0 if scoring else 0.0))
    return _boosted(out, options.get("boost", 1.0))


def _prefix(ev, body, scoring):
    return _matching(ev, "prefix", body, scoring, lambda term, wanted: term.startswith(wanted))


# Why translated by hand: only * and ? are special in OpenSearch's wildcard
def _wildcard_match(term, pattern):
    regex = "".join(".*" if c == "*" else "." if c == "?" else re.escape(c) for c in pattern)
    return re.fullmatch(regex, term, re.DOTALL) is not None


def _wildcard(ev, body, scoring):
    return _matching(ev, "wildcard", body, scoring, _wildcard_match)


def _regexp(ev, body, scoring):
    def test(term, pattern):
        try:
            return re.fullmatch(pattern, term) is not None
        except re.error:
            raise _shard(f"failed to create query: bad regular expression [{pattern}]") from None

    return _matching(ev, "regexp", body, scoring, test)


# ---- fuzziness ------------------------------------------------------------------------------------------------

def edits_allowed(fuzziness, word):
    """AUTO: 0 edits up to 2 letters, 1 up to 5, then 2, as OpenSearch counts them."""
    if fuzziness in (None, "AUTO", "auto"):
        return 0 if len(word) <= 2 else 1 if len(word) <= 5 else 2
    if str(fuzziness) in ("0", "1", "2"):
        return int(fuzziness)
    raise _parsing(f"[fuzziness] must be AUTO, 0, 1 or 2, got [{fuzziness}]")


def distance(a, b, limit):
    """Edit distance with a swap of neighbours as one edit (Lucene's default); limit + 1 when it is larger."""
    if abs(len(a) - len(b)) > limit:
        return limit + 1
    two, one = None, list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        row = [i]
        for j, cb in enumerate(b, 1):
            best = min(one[j] + 1, row[j - 1] + 1, one[j - 1] + (ca != cb))
            if two is not None and j > 1 and ca == b[j - 2] and a[i - 2] == cb:
                best = min(best, two[j - 2] + 1)
            row.append(best)
        two, one = one, row
    return one[-1]


def fuzzy_field(ev, field, tokens, fuzziness, operator, scoring):
    """Each word matches the indexed terms within its allowed edits; a nearer term weighs more."""
    post = ev.ix.text_post[field]
    per_word = []
    for word in tokens:
        limit = edits_allowed(fuzziness, word)
        near = sorted((d, t) for t in post for d in [distance(word, t, limit)] if d <= limit)[:_EXPANSIONS]
        best = {}
        for d, term in near:
            got = {}
            ev._bm25_token(field, term, got, scoring)
            weight = 1 - d / max(1, min(len(word), len(term)))
            for dn, s in got.items():
                best[dn] = max(best.get(dn, 0.0), s * weight)
        per_word.append(best)
    out = {}
    for best in per_word:
        for dn, s in best.items():
            out[dn] = out.get(dn, 0.0) + s
    if operator == "and":
        out = {dn: s for dn, s in out.items() if all(dn in best for best in per_word)}
    return out


def _fuzzy(ev, body, scoring):
    field, spec = _one_field("fuzzy", body)
    value, options = _value_spec("fuzzy", spec)
    ftype = ev._type(field, "fuzzy")
    if ftype is None:
        return {}
    if ftype != "text":
        post = ev.ix.exact_post[field]
        word = str(value)
        limit = edits_allowed(options.get("fuzziness"), word)
        out = {}
        for term, holders in post.items():
            if distance(word, str(term), limit) <= limit:
                out.update(dict.fromkeys(holders, 1.0 if scoring else 0.0))
        return out
    return _boosted(fuzzy_field(ev, field, [str(value)], options.get("fuzziness"), "or", scoring),
                    options.get("boost", 1.0))


# ---- the rest ------------------------------------------------------------------------------------------------

def _exists(ev, body, scoring):
    if not isinstance(body, dict) or set(body) != {"field"}:
        raise _parsing("[exists] query takes {\"field\": name}")
    name = body["field"]
    out = {}
    for dn, doc in ev.ix.docs.items():
        if doc.text.get(name) or doc.exact.get(name):
            out[dn] = 1.0 if scoring else 0.0
    return out


def _ids(ev, body, scoring):
    if not isinstance(body, dict) or set(body) != {"values"} or not isinstance(body["values"], list):
        raise _parsing("[ids] query takes {\"values\": [...]}")
    found = (ev.ix.docnum_of.get(str(v)) for v in body["values"])
    return {dn: 1.0 if scoring else 0.0 for dn in found if dn is not None}


def _constant_score(ev, body, scoring):
    if not isinstance(body, dict) or "filter" not in body or set(body) - {"filter", "boost"}:
        raise _parsing("[constant_score] requires a 'filter' element")
    hits = ev.run(body["filter"], False)
    return _boosted(dict.fromkeys(hits, 1.0 if scoring else 0.0), body.get("boost", 1.0))


_LEAVES.update({"match_phrase": _match_phrase, "match_phrase_prefix": _match_phrase_prefix, "prefix": _prefix,
                "wildcard": _wildcard, "regexp": _regexp, "fuzzy": _fuzzy, "exists": _exists, "ids": _ids,
                "constant_score": _constant_score})


# ---- aggregations --------------------------------------------------------------------------------------------

_METRICS = frozenset({"avg", "sum", "min", "max", "cardinality", "value_count"})


# Why: a float field is 32-bit in OpenSearch, so an average of 4.1s shows the digits of that 32-bit number
def _as_stored(ftype, v):
    return struct.unpack("f", struct.pack("f", v))[0] if ftype == "float" else v


def aggregate(ix, matches, spec):
    """The `aggregations` of a reply: terms buckets and the single-value metrics, over every matched document."""
    if not isinstance(spec, dict):
        raise _parsing("[aggs] must map names to aggregations")
    out = {}
    for name, one in spec.items():
        if not isinstance(one, dict):
            raise _parsing(f"aggregation [{name}] must be an object")
        kinds = [k for k in one if k not in ("aggs", "aggregations")]
        if len(kinds) != 1:
            raise _parsing(f"aggregation [{name}] needs exactly one type")
        kind, body = kinds[0], one[kinds[0]]
        field = body.get("field") if isinstance(body, dict) else None
        if kind not in _METRICS and kind != "terms":
            raise _parsing(f"aggregation [{kind}] is not available in the simulated search engine; use terms, avg, sum, "
                           "min, max, cardinality or value_count")
        if field is None:
            raise _parsing(f"[{kind}] needs a field")
        found = ix.fields.get(field)
        ftype = found[0] if found else None
        if ftype == "text":
            raise _shard(f"Text fields are not optimised for operations that require per-document field data like "
                         f"aggregations; use a keyword field instead of [{field}]")
        values = [(dn, ix.docs[dn].exact.get(field) or ()) for dn in matches]
        if kind == "terms":
            out[name] = _terms(ix, ftype, values, body, one.get("aggs", one.get("aggregations")))
            continue
        flat = [_as_stored(ftype, v) for _, vs in values for v in vs]
        if kind == "cardinality":
            out[name] = {"value": len(set(flat))}
            continue
        if kind == "value_count":
            out[name] = {"value": len(flat)}
            continue
        if ftype == "keyword":
            raise _shard(f"Field [{field}] of type [keyword] is not supported for aggregation [{kind}]")
        if kind == "sum":
            out[name] = {"value": float(math.fsum(flat))}
        else:
            got = None if not flat else math.fsum(flat) / len(flat) if kind == "avg" else (min if kind == "min" else max)(flat)
            out[name] = {"value": None if got is None else float(got)}
    return out


def _terms(ix, ftype, values, body, sub):
    size = body.get("size", _DEFAULT_BUCKETS)
    if type(size) is not int or size <= 0:
        raise _parsing("[size] must be greater than 0")
    buckets = {}
    for dn, vs in values:
        for v in set(vs):
            buckets.setdefault(v, []).append(dn)
    ordered = sorted(buckets.items(), key=lambda p: (-len(p[1]), p[0]))
    out = []
    for key, members in ordered[:size]:
        bucket = {"key": int(key) if isinstance(key, bool) else key, "doc_count": len(members)}
        if isinstance(key, bool):
            bucket["key_as_string"] = "true" if key else "false"
        if sub:
            bucket.update(aggregate(ix, members, sub))
        out.append(bucket)
    return {"doc_count_error_upper_bound": 0, "sum_other_doc_count": sum(len(m) for _, m in ordered[size:]),
            "buckets": out}


# ---- highlighting --------------------------------------------------------------------------------------------

def _wanted(query, out):
    """(field, word) pairs the query looks for, outside must_not."""
    if not isinstance(query, dict):
        return out
    for kind, body in query.items():
        if kind == "bool" and isinstance(body, dict):
            for clause in ("must", "should", "filter"):
                part = body.get(clause, [])
                for q in part if isinstance(part, list) else [part]:
                    _wanted(q, out)
        elif kind == "multi_match" and isinstance(body, dict):
            for f in body.get("fields", []):
                out.update((f.split("^")[0], t) for t in analyze(str(body.get("query", ""))))
        elif kind in ("match", "match_phrase", "term", "terms") and isinstance(body, dict):
            for field, spec in body.items():
                if isinstance(spec, dict):
                    spec = spec.get("query", spec.get("value", ""))
                for v in spec if isinstance(spec, list) else [spec]:
                    out.update((field, t) for t in analyze(str(v)))
    return out


def highlight(ix, doc, query, spec):
    """{field: [text with <em> around the matched words]}. Why the whole value: fields a reader highlights here are
    short; OpenSearch cuts values longer than 100 characters into fragments, so a long one is cut around its first word."""
    if not isinstance(spec, dict) or not isinstance(spec.get("fields"), dict):
        raise _parsing("[highlight] needs fields")
    before = (spec.get("pre_tags") or ["<em>"])[0]
    after = (spec.get("post_tags") or ["</em>"])[0]
    wanted = _wanted(query, set())
    out = {}
    for field in spec["fields"]:
        words = {t for f, t in wanted if f == field}
        if field not in ix.fields or not words:
            continue
        found = []
        for v in values_at(doc.source, ix.fields[field][1]):
            if not isinstance(v, str):
                continue
            hits = [m for m in _TOKEN.finditer(v) if m.group(0).lower() in words]
            if not hits:
                continue
            start = max(0, hits[0].start() - 40) if len(v) > 100 else 0
            end = start + 100 if len(v) > 100 else len(v)
            text, at = "", start
            for m in hits:
                if start <= m.start() and m.end() <= end:
                    text += v[at:m.start()] + before + m.group(0) + after
                    at = m.end()
            found.append(text + v[at:end])
        if found:
            out[field] = found
    return out
