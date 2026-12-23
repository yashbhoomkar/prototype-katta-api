"""Azure AI Search's two text languages: the query syntax (simple and full Lucene) and the OData filter
(learn.microsoft.com/azure/search: query-simple-syntax, query-lucene-syntax, search-query-odata-filter, read
2026-12-23).

Why its own file: both are pure parsing into small trees; search_native.py evaluates them over an index.
"""

import re

from .search_query import QueryError
from .search_schema import BadValue, parse_date


def _bad(message):
    return QueryError("InvalidRequestParameter", message)


# ---- the query syntax ---------------------------------------------------------------------------------------------

# Why two patterns: the full syntax has more operators; `\x` keeps x as text in both
_SIMPLE = re.compile(r'\s*(?:(?P<phrase>"(?:\\.|[^"\\])*"?)|(?P<lpar>\()|(?P<rpar>\))|(?P<plus>\+)|(?P<bar>\|)'
                     r'|(?P<word>(?:\\.|[^\s"()|+\\])+))')
_FULL = re.compile(r'\s*(?:(?P<phrase>"(?:\\.|[^"\\])*"?)|(?P<lpar>\()|(?P<rpar>\))|(?P<and>&&)|(?P<bar>\|\|)'
                   r'|(?P<plus>\+)|(?P<bang>!|-(?=\S))|(?P<regex>/(?:\\.|[^/\\])*/)|(?P<boost>\^\d+(?:\.\d+)?)'
                   r'|(?P<tilde>~\d*(?:\.\d+)?)|(?P<field>[A-Za-z_][\w./]*:)'
                   r'|(?P<word>(?:\\.|[^\s"()+^~:\\])+))')
# Why: a word's characters, an escaped one kept apart so it is never a wildcard
_CHAR = re.compile(r"\\(.)|(.)", re.DOTALL)


def _unescape(word):
    """(the text, the same word as a pattern with its unescaped * and ? as wildcards, whether it has any)."""
    text, pattern, wild = [], [], False
    for escaped, plain in _CHAR.findall(word):
        text.append(escaped or plain)
        if plain in ("*", "?"):
            wild = True
            pattern.append(".*" if plain == "*" else ".")
        else:
            pattern.append(re.escape((escaped or plain).lower()))
    return "".join(text), "".join(pattern), wild


def parse_search(text, full, mode_all):
    """The search text as a tree: ("bool", [(occur, node)]) over ("term"|"phrase"|"prefix"|"fuzzy"|"wildcard", field,
    value...), ("boost", node, factor), ("neg", node) and ("all",). Why lenient about brackets and quotes: the service's
    simple parser reads what it can."""
    words, at, pattern = [], 0, _FULL if full else _SIMPLE
    text = text.strip()
    while at < len(text):
        m = pattern.match(text, at)
        if not m or m.lastgroup is None:
            if full:
                raise _bad(f"Failed to parse query string at position {at}: {text[at:at + 10]!r}")
            at += 1
            continue
        words.append((m.lastgroup, m.group(m.lastgroup)))
        at = m.end()
    pos = 0
    default = "must" if mode_all else "should"

    def primary(field):
        """One term, phrase, group or field prefix, with what follows it."""
        nonlocal pos
        if pos >= len(words):
            return None
        kind, raw = words[pos]
        pos += 1
        if kind == "field":
            return primary(raw[:-1])
        if kind == "lpar":
            node = sequence(field, True)
        elif kind == "phrase":
            node = ("phrase", field, _unescape(raw[1:-1] if raw.endswith('"') and len(raw) > 1 else raw[1:])[0])
        elif kind == "regex":
            try:
                re.compile(raw[1:-1])
            except re.error:
                raise _bad(f"Invalid regular expression {raw}") from None
            node = ("wildcard", field, raw[1:-1])
        elif kind == "word":
            value, shape, wild = _unescape(raw)
            if raw == "*":
                node = ("all",)
            elif wild and shape.endswith(".*") and shape.count(".*") == 1 and not re.search(r"(?<!\\)\.(?!\*)", shape):
                node = ("prefix", field, value[:-1].lower())
            elif wild and full:
                node = ("wildcard", field, shape)
            else:
                # Why: in the simple syntax only a trailing * means anything; elsewhere it is punctuation
                node = ("term", field, value)
        else:
            return None
        while pos < len(words) and words[pos][0] in ("boost", "tilde"):
            kind, raw = words[pos]
            pos += 1
            if kind == "boost":
                node = ("boost", node, float(raw[1:]))
            elif node[0] == "term":
                distance = raw[1:]
                node = ("fuzzy", node[1], node[2].lower(), min(int(float(distance)), 2) if distance else 2)
            else:
                raise _bad("Proximity search (\"a b\"~n) is not simulated; search the phrase or the words.")
        return node

    def sequence(field, grouped):
        """Clauses up to the closing bracket. Why flat (no operator precedence): Lucene's classic parser marks each
        clause must, should or must-not from the operators beside it."""
        nonlocal pos
        clauses, joined, sign = [], None, None
        while pos < len(words):
            kind, raw = words[pos]
            if kind == "rpar":
                pos += 1
                if grouped:
                    break
                continue
            operator = kind if kind in ("and", "bar", "plus", "bang") else None
            if full and kind == "word" and raw in ("AND", "OR", "NOT"):
                operator = {"AND": "and", "OR": "bar", "NOT": "bang"}[raw]
            if not full and kind == "word" and raw.startswith("-"):
                pos += 1
                if len(raw) > 1:
                    words.insert(pos, ("word", raw[1:]))
                sign = "not"
                continue
            if operator:
                pos += 1
                if operator == "bang":
                    sign = "not"
                elif operator == "plus" and (full or not clauses):
                    sign = "must"
                else:
                    joined = "should" if operator == "bar" else "must"
                continue
            node = primary(field)
            if node is None:
                continue
            occur = default
            if joined:
                occur = joined
                if clauses and clauses[-1][0] != "not":
                    clauses[-1] = (joined, clauses[-1][1])
            if sign == "must":
                occur = "must"
            elif sign == "not":
                # Why two shapes: in the full syntax a negation removes; in the simple one, under "any", it is one
                #   more way to match ("wifi -luxury" also finds everything without luxury)
                if full:
                    occur = "not"
                else:
                    node = ("neg", node)
            clauses.append((occur, node))
            joined = sign = None
        return ("bool", clauses)

    return sequence(None, False)


# ---- OData filters ------------------------------------------------------------------------------------------------

_ODATA = re.compile(r"\s*(?:(?P<str>'(?:''|[^'])*')|(?P<date>\d{4}-\d\d-\d\d(?:T[\d:.]+(?:Z|[+-]\d\d:\d\d))?)"
                    r"|(?P<num>-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(?P<name>[A-Za-z_][\w./]*)|(?P<op>[(),:]))")
_COMPARISONS = ("eq", "ne", "gt", "ge", "lt", "le")
# Why: the comparison seen from the other side, for `10 lt rating`
_MIRROR = {"eq": "eq", "ne": "ne", "gt": "lt", "ge": "le", "lt": "gt", "le": "ge"}


def _literal(field, ftype, kind, value):
    """A filter's literal in the form the index stores the field's values. Why strict: the service rejects a
    comparison between different types."""
    if kind == "null":
        return None
    expected = {"keyword": "str", "integer": "num", "float": "num", "date": "date", "boolean": "bool"}[ftype]
    if kind != expected:
        raise _bad(f"Invalid expression: the field '{field}' and the value {value!r} have different types.")
    if kind == "date":
        try:
            return parse_date(value)
        except BadValue:
            raise _bad(f"Invalid date {value!r} in the filter.") from None
    return value


def parse_filter(text, spec):
    """An OData $filter over `spec`'s fields as a tree: ("and"|"or", a, b), ("not", a), ("cmp", op, field, value),
    ("in", field, values), ("any"|"all", field, tree or None), ("const", bool). In a lambda, field None is the
    element."""
    words, at = [], 0
    text = text.strip()
    while at < len(text):
        m = _ODATA.match(text, at)
        if not m or m.lastgroup is None:
            raise _bad(f"Invalid expression: cannot parse the filter at {text[at:at + 20]!r}.")
        words.append((m.lastgroup, m.group(m.lastgroup)))
        at = m.end()
    pos = 0

    def peek():
        return words[pos] if pos < len(words) else (None, None)

    def take(value=None):
        nonlocal pos
        kind, found = peek()
        if kind is None or value is not None and found != value:
            if value is None:
                raise _bad("Invalid expression: the filter ends too early.")
            return False
        pos += 1
        return (kind, found) if value is None else True

    def need(value):
        if not take(value):
            raise _bad(f"Invalid expression: expected '{value}' in the filter.")

    # Why: a literal word as (kind, python value)
    def literal():
        kind, raw = take()
        if kind == "str":
            return "str", raw[1:-1].replace("''", "'")
        if kind == "num":
            return "num", float(raw) if set(raw) & set(".eE") else int(raw)
        if kind == "date":
            return "date", raw
        if raw in ("true", "false"):
            return "bool", raw == "true"
        if raw == "null":
            return "null", None
        return None, raw

    def field_type(name, element):
        """(field as evaluated, its type, whether it holds a list). `element`: the lambda variable and its field."""
        if element and name == element[0]:
            return None, element[1], False
        public = name.replace("/", ".")
        found = spec.fields.get(public)
        if found is None:
            raise _bad(f"Invalid expression: Could not find a property named '{name}' on type 'search.document'.")
        if found[0] in ("text", "geo_point"):
            raise _bad(f"Invalid expression: '{name}' is not a filterable field. Map it as keyword to filter on it.")
        return public, found[0], public in spec.collections

    def either(element):
        node = both(element)
        while take("or"):
            node = ("or", node, both(element))
        return node

    def both(element):
        node = one(element)
        while take("and"):
            node = ("and", node, one(element))
        return node

    def one(element):
        nonlocal pos
        if take("not"):
            return ("not", one(element))
        if take("("):
            node = either(element)
            need(")")
            return node
        kind, value = literal()
        if kind is not None:
            verb = peek()[1]
            if verb not in _COMPARISONS:
                if kind == "bool":
                    return ("const", value)
                raise _bad("Invalid expression: a value needs a comparison.")
            take()
            other, name = literal()
            if other is not None:
                raise _bad("Invalid expression: compare a field with a value.")
            field, ftype, many = field_type(name, element)
            return compare(_MIRROR[verb], field, ftype, many, name, kind, value)
        name = value
        if name == "search.in":
            need("(")
            _, raw = literal()
            field, ftype, many = field_type(raw, element)
            need(",")
            first = literal()
            delimiters = " ,"
            if take(","):
                delimiters = literal()[1]
            need(")")
            if first[0] != "str" or ftype != "keyword" or many:
                raise _bad("Invalid expression: search.in takes a string field and a string of values.")
            return ("in", field, frozenset(v for v in re.split(f"[{re.escape(delimiters)}]", first[1]) if v))
        if name.startswith(("geo.", "search.")):
            raise _bad(f"{name} is not simulated in filters.")
        if name.endswith(("/any", "/all")):
            path, how = name.rsplit("/", 1)
            field, ftype, many = field_type(path, None)
            if not many:
                raise _bad(f"Invalid expression: '{path}' is not a collection; declare `collection: true` for it.")
            need("(")
            if take(")"):
                if how == "all":
                    raise _bad("Invalid expression: all needs a condition.")
                return ("any", field, None)
            variable = take()[1]
            need(":")
            inner = either((variable, ftype))
            need(")")
            return (how, field, inner)
        field, ftype, many = field_type(name, element)
        verb = peek()[1]
        if verb in _COMPARISONS:
            take()
            kind, value = literal()
            if kind is None:
                raise _bad("Invalid expression: comparing two fields is not supported.")
            return compare(verb, field, ftype, many, name, kind, value)
        if ftype != "boolean" or many:
            raise _bad(f"Invalid expression: '{name}' is not a boolean field.")
        return ("cmp", "eq", field, True)

    def compare(verb, field, ftype, many, name, kind, value):
        if many:
            raise _bad(f"Invalid expression: '{name}' is a collection; use {name}/any(x: x {verb} ...).")
        if verb not in ("eq", "ne") and (kind == "null" or ftype == "boolean"):
            raise _bad(f"Invalid expression: '{verb}' does not apply to {name} and that value.")
        return ("cmp", verb, field, _literal(name, ftype, kind, value))

    tree = either(None)
    if pos != len(words):
        raise _bad(f"Invalid expression: unexpected {words[pos][1]!r} in the filter.")
    return tree
