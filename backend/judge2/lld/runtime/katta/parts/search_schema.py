"""The search engine's file, `<name>.yaml` (24-FORMATS.md section 7.5), its field types and the standard analyzer.

Why its own file: reading the file (every refusal at its line) and turning a document's values into indexed terms are
pure functions of the mapping; search_index.py keeps the postings and search_query.py the queries.
"""

import datetime as _dt
import math
import re

from .base import PartConfigError, config_line

# Why these types: the mapping types of 24 section 7.5; any other is refused at its line rather than guessed at.
TYPES = frozenset({"text", "keyword", "integer", "long", "float", "double", "date", "boolean", "geo_point"})
# Why: the types whose values are exact terms (term, terms, range, sort); text is analyzed, geo_point is stored only
EXACT = frozenset({"keyword", "integer", "long", "float", "double", "date", "boolean"})
# Why OpenSearch's index name rule (lowercase, no leading -, _ or +, none of \ / * ? " < > | , # : or a space): a name
# the real cluster refuses must be refused at load.
_INDEX_NAME = re.compile(r"^[a-z0-9][a-z0-9._+-]{0,254}$")
_INDEX_FIELDS = frozenset({"fields", "refresh_interval", "analyzer"})
_FIELD_FIELDS = frozenset({"type", "analyzer"})
# Why apart: what only an Azure AI Search index has (its file on any other part may not name these)
_AZURE_INDEX_FIELDS = frozenset({"key", "suggesters"})
_AZURE_FIELD_FIELDS = frozenset({"searchable", "collection"})
# Why this suffix: the tokens of a `searchable: true` keyword field are kept as a second, text field no reader can name
SEARCHED = "\x00searched"
# Why: OpenSearch time units for refresh_interval, as milliseconds
_UNITS = {"ms": 1, "s": 1000, "m": 60_000, "h": 3_600_000, "d": 86_400_000}
_INTERVAL = re.compile(r"^(\d+)(ms|s|m|h|d)$")
# Why this pattern for the standard analyzer (the word rules of UAX#29 as Lucene applies them, checked against
# OpenSearch): a dot, colon or apostrophe joins two letters ("node.js", "key:value", "don't"), a dot, comma or
# apostrophe joins two digits ("4.1", "1,000"), "a1.b2" splits; each Chinese character and Japanese hiragana is a word
# of its own, a katakana run is one; an emoji is a word.
_CJK = "\u3040-\u309f\u3400-\u9fff\uf900-\ufaff"
_KANA = "\u30a0-\u30ff"
_TOKEN = re.compile(rf"[{_CJK}]|[{_KANA}]+|[\U0001F300-\U0001FAFF]"
                    rf"|(?:(?![{_CJK}{_KANA}])\w)+(?:(?:(?<=[^\W\d])[.:'\u2019\u00b7](?=[^\W\d])"
                    rf"|(?<=\d)[.,;'\u2019](?=\d))(?:(?![{_CJK}{_KANA}])\w)+)*")
# Why: dates are compared as epoch milliseconds
_EPOCH = _dt.datetime(1970, 1, 1, tzinfo=_dt.timezone.utc)


def analyze(text):
    """The standard analyzer: tokens in order, lowercased (the order and repeats give term frequency and length)."""
    return [t.lower() for t in _TOKEN.findall(text)]


class IndexSpec:
    """One index of the file: its mapped fields (type and dotted path) and its refresh interval (None = disabled)."""

    __slots__ = ("name", "fields", "refresh_ms", "key", "suggesters", "collections", "searchable")

    # Why paths are split once: every indexed document reads its values by path, so the split is not per document.
    def __init__(self, name, fields, refresh_ms, key=None, suggesters=None, collections=(), searched=()):
        self.name = name
        self.fields = {f: (t, tuple(f.split("."))) for f, t in fields.items()}
        self.refresh_ms = refresh_ms
        # Azure AI Search only: the key field, {suggester: fields}, the fields that hold lists, and
        #   {field: the text field a full-text search reads} for every searchable one
        self.key = key
        self.suggesters = suggesters or {}
        self.collections = frozenset(collections)
        self.searchable = {f: f for f, t in fields.items() if t == "text"}
        for f in searched:
            self.fields[f + SEARCHED] = ("text", tuple(f.split(".")))
            self.searchable[f] = f + SEARCHED


def _interval(value, where, line):
    """refresh_interval in ms, or None for -1 (refresh only when asked). Why OpenSearch's units: the file holds the
    real setting, so `500ms`, `1s`, `30s` and `-1` read as they do in an index's settings."""
    if value == -1 or value == "-1":
        return None
    m = _INTERVAL.match(value) if isinstance(value, str) else None
    if m is None or int(m.group(1)) <= 0:
        raise PartConfigError(f"{where}: refresh_interval must be a time such as 1s, 500ms or 30s, or -1 to refresh "
                              "only when asked", line)
    return int(m.group(1)) * _UNITS[m.group(2)]


def _analyzer(value, where, line):
    # Why only standard: analyzers beyond the standard one are refused at first (24 section 7.2).
    if value != "standard":
        raise PartConfigError(f"{where}: analyzer {value!r} is not available; only the standard analyzer is", line)


def _azure_index(iname, ix, types, searched, lines, azure):
    """(key field, {suggester: fields}) of an Azure AI Search index, each checked at its line."""
    at = ("indexes", iname)
    where = f"index {iname!r}"
    key = ix.get("key")
    if key is not None and types.get(key) != "keyword":
        raise PartConfigError(f"{where}: key names a field of type keyword (the document key)",
                              config_line(lines, *at, "key"))
    suggesters = ix.get("suggesters") or {}
    searchable = {f for f, t in types.items() if t == "text"} | set(searched)
    line = config_line(lines, *at, "suggesters")
    # Why one: an Azure AI Search index has at most one suggester
    if not isinstance(suggesters, dict) or len(suggesters) > 1:
        raise PartConfigError(f"{where}: suggesters is {{name: [field, ...]}}, at most one", line)
    for name, fields in suggesters.items():
        if not isinstance(fields, list) or not fields or not all(f in searchable for f in fields):
            raise PartConfigError(f"{where}: suggester {name!r} lists searchable fields (text, or keyword with "
                                  "searchable: true)", line)
    return key, suggesters


def parse_indexes(config, lines, default_refresh_ms, azure=False):
    """The indexes of `<name>.yaml`, each field checked, every refusal at its own line."""
    if config is None:
        return {}  # Why: a file of only comments is a cluster with no indexes yet, as the other stores allow
    if not isinstance(config, dict) or set(config) - {"indexes"}:
        extra = sorted(set(config) - {"indexes"}) if isinstance(config, dict) else None
        raise PartConfigError(f"unknown setting {extra[0]!r}; the search engine file holds `indexes:` (shards and "
                              "replicas are on the canvas)" if extra else "the search engine file must be a mapping with "
                              "`indexes:`", config_line(lines, *(extra[:1] if extra else [])))
    indexes = config.get("indexes") or {}
    if not isinstance(indexes, dict):
        raise PartConfigError("`indexes` must map index names to their settings", config_line(lines, "indexes"))
    out = {}
    for iname, ix in indexes.items():
        at = ("indexes", iname)
        if not isinstance(iname, str) or not _INDEX_NAME.match(iname):
            raise PartConfigError(f"index name {iname!r} must be lowercase letters, digits, '.', '_', '-' or '+', not "
                                  "starting with '-', '_' or '+'", config_line(lines, *at))
        ix = ix if ix is not None else {}
        if not isinstance(ix, dict):
            raise PartConfigError(f"index {iname!r} must be a mapping with fields", config_line(lines, *at))
        if not azure and set(ix) & _AZURE_INDEX_FIELDS:
            name = sorted(set(ix) & _AZURE_INDEX_FIELDS)[0]
            raise PartConfigError(f"index {iname!r}: {name} is a setting of an Azure AI Search part; this part is not "
                                  "one", config_line(lines, *at, name))
        unknown = sorted(set(ix) - _INDEX_FIELDS - _AZURE_INDEX_FIELDS)
        if unknown:
            raise PartConfigError(f"index {iname!r}: unknown setting {unknown[0]!r}; known: {', '.join(sorted(_INDEX_FIELDS))}",
                                  config_line(lines, *at, unknown[0]))
        if "analyzer" in ix:
            _analyzer(ix["analyzer"], f"index {iname!r}", config_line(lines, *at, "analyzer"))
        refresh = default_refresh_ms
        if "refresh_interval" in ix:
            refresh = _interval(ix["refresh_interval"], f"index {iname!r}", config_line(lines, *at, "refresh_interval"))
        fields = ix.get("fields") or {}
        if not isinstance(fields, dict):
            raise PartConfigError(f"index {iname!r}: fields must map field names to {{type: ...}}", config_line(lines, *at, "fields"))
        types, collections, searched = {}, [], []
        for fname, f in fields.items():
            fp = at + ("fields", fname)
            where = f"index {iname!r} field {fname!r}"
            # Why no leading underscore: _id, _source, _index and the like are metadata fields OpenSearch reserves.
            if not isinstance(fname, str) or not fname or fname.startswith("_") or "" in fname.split("."):
                raise PartConfigError(f"{where}: a field name is text, not starting with '_' (reserved for metadata)",
                                      config_line(lines, *fp))
            f = f if f is not None else {}
            if isinstance(f, dict) and set(f) & _AZURE_FIELD_FIELDS:
                name = sorted(set(f) & _AZURE_FIELD_FIELDS)[0]
                if not azure or f[name] is not True and f[name] is not False:
                    raise PartConfigError(f"{where}: {name} is true or false, a setting of an Azure AI Search part",
                                          config_line(lines, *fp, name))
                if name == "searchable" and f.get("type", "text") not in ("text", "keyword"):
                    raise PartConfigError(f"{where}: only text and keyword fields are searchable",
                                          config_line(lines, *fp, name))
                if f.get("collection"):
                    collections.append(fname)
                if f.get("searchable") and f.get("type") == "keyword":
                    searched.append(fname)
                f = {k: v for k, v in f.items() if k not in _AZURE_FIELD_FIELDS}
            if not isinstance(f, dict) or set(f) - _FIELD_FIELDS:
                raise PartConfigError(f"{where} must be {{type: <type>}}" + (f"; unknown setting {sorted(set(f) - _FIELD_FIELDS)[0]!r}"
                                      if isinstance(f, dict) else ""), config_line(lines, *fp))
            ftype = f.get("type", "text")   # Why text: the default of 24 section 7.5
            if ftype not in TYPES:
                raise PartConfigError(f"{where}: unknown type {ftype!r}; known: {', '.join(sorted(TYPES))}",
                                      config_line(lines, *fp, "type"))
            if "analyzer" in f:
                if ftype != "text":
                    # Why: OpenSearch refuses an analyzer on a non-text field (keywords are not analyzed).
                    raise PartConfigError(f"{where}: only text fields take an analyzer", config_line(lines, *fp, "analyzer"))
                _analyzer(f["analyzer"], where, config_line(lines, *fp, "analyzer"))
            types[fname] = ftype
        # Why: "a" mapped as a value and "a.b" as a field under it is OpenSearch's "can't merge a non object mapping";
        # the field count is small, so the pairwise check costs nothing at load.
        for a in types:
            for b in types:
                if b.startswith(a + "."):
                    raise PartConfigError(f"index {iname!r}: field {a!r} is a value, so {b!r} cannot be a field inside it",
                                          config_line(lines, *at, "fields", b))
        key, suggesters = _azure_index(iname, ix, types, searched, lines, azure)
        out[iname] = IndexSpec(iname, types, refresh, key, suggesters, collections, searched)
    return out


class BadValue(Exception):
    """A value a field's type cannot hold. Why its own class: the part turns it into mapper_parsing_exception (index)
    or a query error (search), so the conversion is written once for both."""


def values_at(source, path, flat=True):
    """Every value at a dotted path, arrays flattened. Why flatten: OpenSearch indexes an array (or an array of
    objects) as several values of one field. Why `flat=False` for geo points: [lon, lat] is one point, not two values."""
    found = [source]
    for key in path:
        nxt = []
        for node in found:
            if isinstance(node, list):
                nxt.extend(x.get(key) for x in node if isinstance(x, dict) and x.get(key) is not None)
            elif isinstance(node, dict) and node.get(key) is not None:
                nxt.append(node[key])
        found = nxt
    out = []
    for v in found:
        if isinstance(v, list) and (flat or not (len(v) == 2 and all(type(x) in (int, float) for x in v))):
            out.extend(x for x in v if x is not None)
        else:
            out.append(v)
    return out


def parse_date(value):
    """A date as epoch milliseconds: an ISO 8601 date or date-time (strict_date_optional_time), or epoch millis as a
    number. Why these: OpenSearch's default date format accepts exactly these two shapes."""
    if type(value) in (int, float) and type(value) is not bool:
        if math.isfinite(value):
            return int(value)
        raise BadValue(value)
    if not isinstance(value, str):
        raise BadValue(value)
    try:
        d = _dt.datetime.fromisoformat(value)
    except ValueError:
        raise BadValue(value) from None
    if d.tzinfo is None:
        d = d.replace(tzinfo=_dt.timezone.utc)   # Why UTC: OpenSearch reads a date without an offset as UTC
    # Why integer division of a timedelta: exact milliseconds, with no float rounding of large timestamps.
    return (d - _EPOCH) // _dt.timedelta(milliseconds=1)


def exact_value(ftype, value):
    """One value of an exact field as it is indexed and compared, or BadValue.

    Why coercion: OpenSearch coerces by default (a numeric string into a number, a float into an integer by
    truncation, a number into a keyword's text), so a reader's "4" in a float field is found by a range on 4.
    Why Python floats: OpenSearch's float is 32-bit, so 4.1 can miss an exact match there; the simulator keeps 64-bit
    values, a difference explained in the panel rather than simulated.
    """
    if ftype == "long":
        # Why its own range: integer is 32-bit, long 64-bit; both cut a fraction off
        number = exact_value("double", value)
        number = value if type(value) is int else int(number)
        if not -2**63 <= number < 2**63:
            raise BadValue(value)
        return number
    if ftype == "double":
        return exact_value("float", value)
    if ftype == "keyword":
        if isinstance(value, bool):
            return "true" if value else "false"
        if isinstance(value, (str, int, float)):
            return value if isinstance(value, str) else repr(value) if isinstance(value, float) else str(value)
        raise BadValue(value)
    if ftype in ("integer", "float"):
        if isinstance(value, bool):
            raise BadValue(value)
        try:
            num = float(value) if isinstance(value, str) else value
        except ValueError:
            raise BadValue(value) from None
        if type(num) not in (int, float) or (type(num) is float and not math.isfinite(num)):
            raise BadValue(value)
        if ftype == "integer":
            num = int(num)
            if not -2**31 <= num < 2**31:   # Why: OpenSearch's integer is 32-bit and refuses a value outside it
                raise BadValue(value)
            return num
        return float(num)
    if ftype == "date":
        return parse_date(value)
    if ftype == "boolean":
        if isinstance(value, bool):
            return value
        if value in ("true", "false"):
            return value == "true"
        raise BadValue(value)
    raise BadValue(value)


def check_geo(value):
    """A geo_point value: {lat, lon}, "lat,lon" or [lon, lat]. Why checked though not queryable: a document the real
    cluster would refuse must be refused here too, even before geo queries exist."""
    try:
        if isinstance(value, dict) and set(value) == {"lat", "lon"}:
            lat, lon = float(value["lat"]), float(value["lon"])
        elif isinstance(value, str):
            lat, lon = (float(x) for x in value.split(","))
        elif isinstance(value, list) and len(value) == 2:
            lon, lat = float(value[0]), float(value[1])
        else:
            raise ValueError
    except (TypeError, ValueError):
        raise BadValue(value) from None
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        raise BadValue(value)
