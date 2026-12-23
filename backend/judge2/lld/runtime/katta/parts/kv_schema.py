"""The key-value store's file, `<name>.yaml` (24-FORMATS.md section 3.5), and the table it describes.

Why its own file: reading and checking the file (every refusal at its line) is done once at load and has nothing to
do with serving requests; kv.py keeps the request path.
"""

import re
from decimal import Decimal

from .base import PartConfigError, config_line

# Why DynamoDB's own rule: a table name the real service would refuse must be refused here, at load.
_TABLE_NAME = re.compile(r"^[A-Za-z0-9_.-]{3,255}$")
# Why: the Python type of a key attribute of each declared type, as boto3 returns it
KEY_TYPES = {"S": str, "N": Decimal, "B": bytes}
# Why: the fields 24 section 3.5 defines; any other is a typo to report
_TABLE_FIELDS = frozenset({"partition_key", "sort_key", "ttl_attribute", "indexes", "stream"})
# Why these four: DynamoDB's StreamViewType values (developerguide, Streams.html)
STREAM_VIEWS = ("KEYS_ONLY", "NEW_IMAGE", "OLD_IMAGE", "NEW_AND_OLD_IMAGES")

def _key_spec(value, where, lines, path):
    """`{name: x, type: S}` from the file, or a PartConfigError at its line."""
    if not isinstance(value, dict) or set(value) - {"name", "type"} or not isinstance(value.get("name"), str) \
            or not value.get("name") or value.get("type") not in KEY_TYPES:
        raise PartConfigError(f"{where} must be {{name: <attribute>, type: S|N|B}}", config_line(lines, *path))
    return value["name"], value["type"]


class Table:
    """One DynamoDB table: its key schema and its items.

    Why two layouts: without a sort key a partition IS one item (data[pk] -> item); with one, data[pk] is a
    _Partition, so `query` reads one partition in sort-key order.
    """

    __slots__ = ("name", "pk", "pk_type", "sk", "sk_type", "ttl", "indexes", "data", "count", "index_keys", "stream")

    # Why the counts and types are kept: every request validates its key against them.
    def __init__(self, name, pk, pk_type, sk, sk_type, ttl, indexes, index_keys, stream):
        self.name, self.pk, self.pk_type, self.sk, self.sk_type = name, pk, pk_type, sk, sk_type
        self.ttl = ttl
        self.indexes = indexes
        self.index_keys = index_keys   # {index: (pk, type, sk, type)}; only boto3's client reads them (kv_dynamo.py)
        self.stream = stream           # StreamViewType, or None
        self.data = {}
        self.count = 0


class Partition:
    """Items of one partition key, with their sort keys in order (bisect keeps query at O(log n + k))."""

    __slots__ = ("keys", "items")

    # Why both: the dict finds one item in O(1), the sorted list serves ranges.
    def __init__(self):
        self.keys = []
        self.items = {}


def parse_tables(config, lines):
    """The tables of `<name>.yaml`, each field checked, every refusal at its own line."""
    if config is None:
        return {}  # Why: the file starts empty (only comments) per 21 section 4.1; no tables yet is valid
    if not isinstance(config, dict) or set(config) - {"tables"}:
        extra = sorted(set(config) - {"tables"}) if isinstance(config, dict) else None
        raise PartConfigError(f"unknown setting {extra[0]!r}; the key-value file holds `tables:`" if extra
                              else "the key-value file must be a mapping with `tables:`", config_line(lines, *(extra or [])))
    tables = config.get("tables") or {}
    if not isinstance(tables, dict):
        raise PartConfigError("`tables` must map table names to their settings", config_line(lines, "tables"))
    out = {}
    for tname, t in tables.items():
        at = ("tables", tname)
        if not isinstance(tname, str) or not _TABLE_NAME.match(tname):
            raise PartConfigError(f"table name {tname!r} must be 3 to 255 letters, digits, '_', '-' or '.'", config_line(lines, *at))
        if not isinstance(t, dict):
            raise PartConfigError(f"table {tname!r} must be a mapping with partition_key", config_line(lines, *at))
        unknown = sorted(set(t) - _TABLE_FIELDS)
        if unknown:
            raise PartConfigError(f"table {tname!r}: unknown field {unknown[0]!r}; known: {', '.join(sorted(_TABLE_FIELDS))}",
                                  config_line(lines, *at, unknown[0]))
        if "partition_key" not in t:
            raise PartConfigError(f"table {tname!r} needs a partition_key", config_line(lines, *at))
        pk, pk_type = _key_spec(t["partition_key"], f"table {tname!r} partition_key", lines, at + ("partition_key",))
        sk = sk_type = None
        if t.get("sort_key") is not None:
            sk, sk_type = _key_spec(t["sort_key"], f"table {tname!r} sort_key", lines, at + ("sort_key",))
            if sk == pk:
                raise PartConfigError(f"table {tname!r}: the sort key must differ from the partition key", config_line(lines, *at, "sort_key"))
        ttl = t.get("ttl_attribute")
        if ttl is not None and (not isinstance(ttl, str) or not ttl):
            raise PartConfigError(f"table {tname!r}: ttl_attribute must be an attribute name", config_line(lines, *at, "ttl_attribute"))
        indexes = t.get("indexes") or []
        if not isinstance(indexes, list):
            raise PartConfigError(f"table {tname!r}: indexes must be a list", config_line(lines, *at, "indexes"))
        index_keys = {}
        for i, ix in enumerate(indexes):
            ip = at + ("indexes", i)
            if not isinstance(ix, dict) or not isinstance(ix.get("name"), str) or set(ix) - {"name", "partition_key", "sort_key"} \
                    or "partition_key" not in ix:
                raise PartConfigError(f"table {tname!r}: each index is {{name, partition_key, sort_key?}}", config_line(lines, *ip))
            keys = _key_spec(ix["partition_key"], f"index {ix['name']!r} partition_key", lines, ip + ("partition_key",))
            ranged = (None, None)
            if ix.get("sort_key") is not None:
                ranged = _key_spec(ix["sort_key"], f"index {ix['name']!r} sort_key", lines, ip + ("sort_key",))
            index_keys[ix["name"]] = (*keys, *ranged)
        stream = t.get("stream")
        if stream is not None and stream not in STREAM_VIEWS:
            raise PartConfigError(f"table {tname!r}: stream must be one of {', '.join(STREAM_VIEWS)}",
                                  config_line(lines, *at, "stream"))
        out[tname] = Table(tname, pk, pk_type, sk, sk_type, ttl, [ix["name"] for ix in indexes], index_keys, stream)
    return out


