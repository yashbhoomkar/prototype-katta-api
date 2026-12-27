"""`from katta.azure import TableClient`: azure-data-tables' clients over the key-value part.

Why this shape: names, arguments, returned entities, filters and errors are the SDK's (12.7.0, and
learn.microsoft.com/python/api/azure-data-tables, read 2026-12-23), so the docs' code runs with only its import lines
changed. A table is one declared under `tables:` with partition_key PartitionKey and sort_key RowKey. Each method is
one call to the part (parts/kv_native.py).
"""

import datetime as _dt
import enum
import math
import re
import uuid
from collections.abc import Mapping
from decimal import Decimal
from typing import NamedTuple
from urllib.parse import urlsplit

from .common import ItemPaged, MatchConditions, epoch, management, options, refusal
from .errors import HttpResponse, HttpResponseError, error

# Why here: the text every management call of these clients ends with
_WHERE = ("declare tables under `tables:` in {part}.yaml; access policies and service settings are settings of the "
          "part on the canvas or in that file")
# Why: the characters the Table service refuses in PartitionKey and RowKey
_BAD_KEY = re.compile(r"[/\\#?\x00-\x1f\x7f-\x9f]")
# Why: 64 KiB of UTF-16 is 32 K characters, and an entity holds 252 properties beside its two keys and Timestamp
_MAX_TEXT, _MAX_PROPERTIES = 32 * 1024, 254
# Why 100: an entity group transaction's limit
_MAX_BATCH = 100
_STAMP = "%Y-%m-%dT%H:%M:%S.%fZ"
# Why one pattern: the words of an OData filter; quoted literals first so a quote inside is not split
_TOKEN = re.compile(r"\s*(?:(datetime|guid|binary|X)?'((?:[^']|'')*)'|(\()|(\))|@(\w+)|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?L?)"
                    r"|([A-Za-z_]\w*))")


class EdmType(str, enum.Enum):
    """The Table service's property types."""

    BINARY = "Edm.Binary"
    INT64 = "Edm.Int64"
    GUID = "Edm.Guid"
    DATETIME = "Edm.DateTime"
    STRING = "Edm.String"
    INT32 = "Edm.Int32"
    DOUBLE = "Edm.Double"
    BOOLEAN = "Edm.Boolean"


class EntityProperty(NamedTuple):
    """A value with its type said: `EntityProperty(5, EdmType.INT64)`."""

    value: object
    edm_type: object


class UpdateMode(str, enum.Enum):
    """MERGE keeps the properties not named; REPLACE drops them."""

    REPLACE = "replace"
    MERGE = "merge"


class TransactionOperation(str, enum.Enum):
    """What one step of submit_transaction does."""

    CREATE = "create"
    UPSERT = "upsert"
    UPDATE = "update"
    DELETE = "delete"


class TableEntity(dict):
    """An entity: a dict of its properties, with `.metadata` (etag and timestamp)."""

    # Why None until read from the service: an entity the reader builds has neither
    @property
    def metadata(self):
        return getattr(self, "_metadata", None) or {"etag": None, "timestamp": None}


class TableItem:
    """A table, as query_tables lists it."""

    __slots__ = ("name",)

    # Why: the SDK's TableItem holds only the name
    def __init__(self, name):
        self.name = name


class TableTransactionError(HttpResponseError):
    """One step of a transaction failed, so none was made; `index` says which."""

    # Why: the SDK reads the failed step's index from the front of the message
    def __init__(self, message=None, response=None, **kwargs):
        super().__init__(message, response, **kwargs)
        head = self.message.split(":", 1)[0]
        self.index = int(head) if head.isdigit() else 0


# Why with a status and a code: code branches on them as for any other refusal of the service
def _batch_bad(index, code, text):
    failed = TableTransactionError(f"{index}:{text}\nErrorCode:{code}", HttpResponse(400, code))
    failed.error_code = code
    return failed


# Why: a malformed filter or value is the service's 400
def _bad(message):
    return error(400, "InvalidInput", message)


def _instant(moment):
    """A datetime as the stored text. Why this text: it sorts in time order, so filters compare it as written."""
    return (_dt.datetime(1970, 1, 1) + _dt.timedelta(seconds=epoch(moment))).strftime(_STAMP)


# Why: the SDK refuses an integer outside its EDM type before sending
def _whole(value, bits, kind):
    value = int(value)
    if not -(1 << bits - 1) <= value < 1 << bits - 1:
        raise TypeError(f"{value} is too large to be cast to {kind}.")
    return Decimal(value)


# Why: Decimal keeps the float exactly; NaN and infinity have no Decimal in the store, so they are text
def _number(value):
    value = float(value)
    return Decimal(repr(value)) if math.isfinite(value) else str(value)


# Why a table by type: one conversion per EDM type, (stored value, type to remember when the value does not say it)
_ENCODE = {
    EdmType.STRING: lambda v: (str(v), None),
    EdmType.BOOLEAN: lambda v: (bool(v), None),
    EdmType.INT32: lambda v: (_whole(v, 32, "Edm.Int32"), None),
    EdmType.INT64: lambda v: (_whole(v, 64, "Edm.Int64"), EdmType.INT64.value),
    EdmType.DOUBLE: lambda v: (_number(v), EdmType.DOUBLE.value),
    EdmType.DATETIME: lambda v: (_instant(v) if isinstance(v, _dt.datetime) else str(v), EdmType.DATETIME.value),
    EdmType.GUID: lambda v: (str(v), EdmType.GUID.value),
    EdmType.BINARY: lambda v: (bytes(v), None),
}
# Why in this order: bool is an int, so it is asked first
_INFER = ((bool, EdmType.BOOLEAN), (str, EdmType.STRING), (int, EdmType.INT32), (float, EdmType.DOUBLE),
          (_dt.datetime, EdmType.DATETIME), (uuid.UUID, EdmType.GUID), ((bytes, bytearray), EdmType.BINARY))


def _value(value):
    """(stored value, remembered type) of one property."""
    kind = None
    if isinstance(value, tuple) and len(value) == 2:
        value, kind = value
    if kind is None:
        kind = next((edm for python, edm in _INFER if isinstance(value, python)), None)
        if kind is None:
            raise TypeError(f"Unsupported property type: {type(value).__name__}")
    if isinstance(value, enum.Enum):
        value = value.value
    return _ENCODE[EdmType(kind)](value)


# Why: keys must be text without the characters the service refuses
def _key(entity, name):
    if name not in entity:
        raise ValueError(f"{name} must be present in an entity")
    value = entity[name]
    if not isinstance(value, str):
        raise TypeError("PartitionKey or RowKey must be of type string.")
    if _BAD_KEY.search(value) or len(value) > _MAX_TEXT // 64:
        raise error(400, "OutOfRangeInput", f"The '{name}' parameter of value '{value}' is out of range.")
    return value


def _encode(entity):
    """(keys, item, types) as the part stores them. Why None values are left out: the service does not store them."""
    if not isinstance(entity, Mapping):
        raise TypeError("an entity must be a mapping")
    keys = (_key(entity, "PartitionKey"), _key(entity, "RowKey"))
    item, types = {"PartitionKey": keys[0], "RowKey": keys[1]}, {}
    for name, value in entity.items():
        # Why skipped: the service sets Timestamp itself
        if name in ("PartitionKey", "RowKey", "Timestamp") or value is None:
            continue
        if not isinstance(name, str):
            raise TypeError("property names must be text")
        stored, kind = _value(value)
        if type(stored) in (str, bytes) and len(stored) > _MAX_TEXT * (2 if type(stored) is bytes else 1):
            raise error(400, "PropertyValueTooLarge", "The property value exceeds the maximum allowed size (64KB).")
        item[name] = stored
        if kind:
            types[name] = kind
    if len(item) > _MAX_PROPERTIES:
        raise error(400, "TooManyProperties", "The entity contains more properties than allowed.")
    return keys, item, types


def _decode(row, new_datetime):
    """A row of the part as the TableEntity the SDK returns."""

    # Why: stored texts become the reader's own datetime class, in UTC
    def when(text):
        return new_datetime.fromisoformat(text[:-1]).replace(tzinfo=_dt.timezone.utc)

    # Why: each property goes back to the Python type the SDK would return
    def plain(value, kind):
        if value is None:
            return None
        if kind == EdmType.DOUBLE.value:
            return float(value)
        if kind == EdmType.DATETIME.value and type(value) is str:
            return when(value)
        if kind == EdmType.GUID.value and type(value) is str:
            return uuid.UUID(value)
        if type(value) is Decimal:
            # Why by value when no type is kept: the generic client wrote it
            if value != value.to_integral_value():
                return float(value)
            whole = int(value)
            if kind != EdmType.INT64.value and -(1 << 31) <= whole < 1 << 31:
                return whole
            return EntityProperty(whole, EdmType.INT64)
        return value

    entity = TableEntity((n, plain(v, row["types"].get(n))) for n, v in row["item"].items())
    stamp = (_dt.datetime(1970, 1, 1) + _dt.timedelta(milliseconds=row["ms"])).strftime(_STAMP)
    entity._metadata = {"etag": row["etag"], "timestamp": when(stamp)}
    return entity


def _literal(value):
    """A filter's value in the form the stored property has."""
    if isinstance(value, (bool, str)):
        return value
    return _value(value)[0]


def parse_filter(text, parameters=None):
    """An OData filter as a tree the part evaluates. Why parsed here: a bad filter must fail on the reader's line."""
    words, at = [], 0
    text = text.rstrip()
    while at < len(text):
        m = _TOKEN.match(text, at)
        if not m:
            raise _bad(f"Cannot parse the filter at: {text[at:]!r}")
        prefix, quoted, opening, closing, param, number, word = m.groups()
        if quoted is not None:
            quoted = quoted.replace("''", "'")
            if prefix == "datetime":
                quoted = _instant(_dt.datetime.fromisoformat(quoted.replace("Z", "+00:00")))
            elif prefix in ("X", "binary"):
                quoted = bytes.fromhex(quoted)
            words.append(("value", quoted))
        elif opening or closing:
            words.append((opening or closing, None))
        elif param is not None:
            if param not in (parameters or {}):
                # Why a 400 and not a KeyError: the SDK sends the name as it stands, and the service cannot read it
                raise _bad(f"the filter names @{param} and no such parameter was given")
            words.append(("value", _literal(parameters[param])))
        elif number is not None:
            words.append(("value", Decimal(number.rstrip("L"))))
        elif word in ("true", "false"):
            words.append(("value", word == "true"))
        else:
            words.append(("word", word))
        at = m.end()

    pos = 0

    # Why: the parser's one step: consume a word only if it is the expected one
    def take(kind, word=None):
        nonlocal pos
        if pos < len(words) and words[pos][0] == kind and (word is None or words[pos][1] == word):
            pos += 1
            return words[pos - 1]
        return None

    # Why this order: "not" binds tightest, then "and", then "or"
    def either():
        node = both()
        while take("word", "or"):
            node = ("or", node, both())
        return node

    # Why: a chain of and
    def both():
        node = one()
        while take("word", "and"):
            node = ("and", node, one())
        return node

    # Why: one comparison, a negation or a bracket
    def one():
        if take("word", "not"):
            return ("not", one())
        if take("("):
            node = either()
            if not take(")"):
                raise _bad("A closing bracket is missing in the filter")
            return node
        name, verb, value = take("word"), take("word"), take("value")
        if not (name and verb and value) or verb[1] not in ("eq", "ne", "gt", "ge", "lt", "le"):
            raise _bad(f"Cannot parse the filter {text!r}: expected `name eq value`")
        return ("cmp", verb[1], name[1], value[1])

    tree = either()
    if pos != len(words):
        raise _bad(f"Cannot parse the filter {text!r}")
    return tree


# Why: `select` is a list or a comma-separated string in the SDK
def _selected(select):
    if not select:
        return None
    return [s.strip() for s in (select.split(",") if isinstance(select, str) else select)]


def _meta(reply, new_datetime):
    """The mapping a write returns."""
    when = new_datetime(1970, 1, 1, tzinfo=_dt.timezone.utc) + _dt.timedelta(milliseconds=reply["ms"])
    return {"date": when, "etag": reply["etag"], "version": "2019-02-02"}


def _condition(entity, etag, match_condition):
    """The ETag an update or delete must match, by the SDK's rules (_get_match_condition)."""
    if match_condition and not etag and isinstance(entity, TableEntity):
        etag = entity.metadata.get("etag")
    condition = match_condition or MatchConditions.Unconditionally
    if condition == MatchConditions.IfNotModified:
        if not etag:
            raise ValueError("IfNotModified must be specified with etag.")
        return etag
    if condition == MatchConditions.Unconditionally:
        if etag:
            raise ValueError("Etag is not supported for an Unconditional operation.")
        return None
    raise ValueError(f"Unsupported match condition: {condition}")


def _change(mode, entity, options_):
    """One write as the part takes it: {Key, Mode, Item, Types, Merge, Etag}."""
    if mode == "delete":
        keys = (_key(entity, "PartitionKey"), _key(entity, "RowKey"))
        out = {"Key": keys, "Mode": mode}
    else:
        keys, item, types = _encode(entity)
        out = {"Key": keys, "Mode": mode, "Item": item, "Types": types}
        if mode != "create":
            how = UpdateMode(options_.get("mode", UpdateMode.MERGE))
            out["Merge"] = how == UpdateMode.MERGE
    if mode in ("update", "delete"):
        etag = _condition(entity, options_.get("etag"), options_.get("match_condition"))
        if etag is not None:
            out["Etag"] = etag
    return out


class _Client:
    """What the two clients share. Why `_io` on a per-world subclass: (find, parts, call), closures only."""

    __slots__ = ()
    account_name = "katta"
    api_version = "2019-02-02"
    url = "https://katta.table.core.windows.net"

    # Why: samples close their clients; nothing is held
    def close(self):
        return None

    # Why: `with TableClient... as table:` is how the samples open one
    def __enter__(self):
        return self

    # Why: nothing to release, and no error is swallowed
    def __exit__(self, *args):
        return None

    # Why: the message names the part whose file declares the table
    def _refuse(self, method, where, args, kwargs):
        name = getattr(self, "table_name", None) or (args[0] if args else kwargs.get("table_name"))
        part = self._io[0](name) if isinstance(name, str) else None
        return refusal(method, where, part, part is not None)


# Why: the SDK's client for one table
class TableClient(_Client):
    __slots__ = ("table_name", "credential")

    # Why the SDK's argument order: (endpoint, table_name, credential=...)
    def __init__(self, endpoint=None, table_name=None, *, credential=None, **kwargs):
        if not table_name:
            raise ValueError("Please specify a table name.")
        self.table_name = table_name
        self.credential = credential

    # Why: the quickstart's way in; the string is ignored
    @classmethod
    def from_connection_string(cls, conn_str, table_name, **kwargs):
        return cls(None, table_name)

    # Why: code that stored a table URL opens it again with this
    @classmethod
    def from_table_url(cls, table_url, *, credential=None, **kwargs):
        name = urlsplit(table_url).path.strip("/").rsplit("/", 1)[-1]
        if name.startswith("Tables('"):
            name = name[len("Tables('"):-2]
        return cls(None, name, credential=credential)

    # Why: resolved at the first call, as the SDK; the table name is filled in here
    def _call(self, op, params):
        part = self._io[0](self.table_name)
        if part is None:
            raise error(404, "TableNotFound", "The table specified was not found.")
        return self._io[2](part, f"az.{op}", ({"TableName": self.table_name, **params},))

    # Why: insert only: an existing key is an error, which is how a name is reserved
    @options()
    def create_entity(self, entity):
        return _meta(self._call("write", _change("create", entity, {})), self._datetime)

    # Why: insert or change, whichever applies
    @options()
    def upsert_entity(self, entity, mode=UpdateMode.MERGE):
        return _meta(self._call("write", _change("upsert", entity, {"mode": mode})), self._datetime)

    # Why: change an existing entity, optionally only if nobody else has
    @options("etag match_condition")
    def update_entity(self, entity, mode=UpdateMode.MERGE, **kw):
        return _meta(self._call("write", _change("update", entity, {"mode": mode, **kw})), self._datetime)

    # Why *args: delete_entity(partition_key, row_key) and delete_entity(entity) are both the SDK's
    @options("partition_key row_key entity etag match_condition")
    def delete_entity(self, *args, **kw):
        entity = kw.get("entity") or (args[0] if args and isinstance(args[0], Mapping) else None)
        if entity is None:
            entity = {"PartitionKey": args[0] if args else kw.get("partition_key"),
                      "RowKey": args[1] if len(args) > 1 else kw.get("row_key")}
        self._call("delete", _change("delete", entity, kw))

    # Why: the point read by both keys
    @options("select")
    def get_entity(self, partition_key, row_key, **kw):
        key = (_key({"PartitionKey": partition_key}, "PartitionKey"), _key({"RowKey": row_key}, "RowKey"))
        row = self._call("get", {"Key": key, "Select": _selected(kw.get("select"))})
        return _decode(row, self._datetime)

    # Why: listing and querying differ only in the filter
    def _query(self, where, size, select):
        # Why: one page is one request, and its token is the next key
        def fetch(token):
            params = {"Filter": where, "Limit": size, "Select": _selected(select)}
            if token:
                params["Start"] = (token["PartitionKey"], token["RowKey"])
            reply = self._call("query", {k: v for k, v in params.items() if v is not None})
            more = reply["next"]
            return ([_decode(r, self._datetime) for r in reply["rows"]],
                    None if more is None else {"PartitionKey": more[0], "RowKey": more[1]})
        return ItemPaged(fetch)

    # Why: the whole table, a page at a time
    @options("results_per_page select")
    def list_entities(self, **kw):
        return self._query(None, kw.get("results_per_page"), kw.get("select"))

    # Why: a filtered read; without PartitionKey it scans
    @options("results_per_page select parameters")
    def query_entities(self, query_filter, **kw):
        where = parse_filter(query_filter, kw.get("parameters")) if query_filter else None
        return self._query(where, kw.get("results_per_page"), kw.get("select"))

    # Why: several writes of one partition, all or none
    @options()
    def submit_transaction(self, operations):
        changes, seen = [], set()
        for step in operations:
            if not isinstance(step, (tuple, list)) or len(step) not in (2, 3):
                raise TypeError("The value of 'operations' must be an iterator of Tuples. Please check documentation "
                                "for correct Tuple format.")
            mode = TransactionOperation(str(getattr(step[0], "value", step[0])).lower()).value
            change = _change(mode, step[1], step[2] if len(step) == 3 else {})
            pk, rk = change["Key"]
            if changes and pk != changes[0]["Key"][0]:
                # Why a ValueError: the SDK checks this before it sends anything
                raise ValueError("Partition Keys must all be the same for a transaction batch.")
            if rk in seen:
                raise _batch_bad(len(changes), "InvalidDuplicateRow", "The batch request contains multiple changes "
                                                                      "with same row key.")
            seen.add(rk)
            changes.append(change)
        if len(changes) > _MAX_BATCH:
            raise _batch_bad(99, "InvalidInput", "The batch request operation exceeds the maximum 100 changes per "
                                                 "change set.")
        # Why refused: an empty batch is not a request the service takes
        if not changes:
            raise _bad("the transaction has no operations")
        try:
            reply = self._call("batch", {"Changes": changes})
        except HttpResponseError as err:
            failed = TableTransactionError(err.message, err.response)
            failed.error_code = err.error_code
            raise failed from None
        return [{"etag": r.get("etag")} for r in reply["results"]]


# Why: the SDK's account client for tables
class TableServiceClient(_Client):
    __slots__ = ("credential",)

    # Why any endpoint and credential: nothing connects
    def __init__(self, endpoint=None, credential=None, **kwargs):
        self.credential = credential

    # Why: the quickstart's way in; the string is ignored
    @classmethod
    def from_connection_string(cls, conn_str, **kwargs):
        return cls()

    # Why: makes a client without a request
    @options()
    def get_table_client(self, table_name):
        return self._table(None, table_name)

    # Why it succeeds for a declared table: copied code calls it at every start, and the table is there
    @options()
    def create_table_if_not_exists(self, table_name, **kwargs):
        if self._io[0](table_name) is None:
            raise self._refuse("create_table_if_not_exists", _WHERE, (table_name,), {})
        return self._table(None, table_name)

    # Why: the one run-time way to ask which tables there are
    @options("results_per_page parameters")
    def query_tables(self, query_filter, **kw):
        where = parse_filter(query_filter, kw.get("parameters")) if query_filter else None
        size = kw.get("results_per_page")

        # Why: TableName is the only field a table filter can name
        def passes(name, node):
            if node is None:
                return True
            if node[0] == "not":
                return not passes(name, node[1])
            if node[0] in ("and", "or"):
                return (all if node[0] == "and" else any)(passes(name, n) for n in node[1:])
            _, verb, field, value = node
            return field == "TableName" and type(value) is str and getattr(name, f"__{verb}__")(value)

        # Why: each table part is asked, then paged
        def fetch(token):
            names = [n for part in self._io[1]() for n in self._io[2](part, "az.tables", ({},))["tables"]]
            names = sorted(n for n in names if passes(n, where))
            start = int(token or 0)
            end = len(names) if size is None else start + size
            return [TableItem(n) for n in names[start:end]], (str(end) if end < len(names) else None)
        return ItemPaged(fetch)

    # Why: account facts cost one request
    def _account(self):
        self._io[2](self._io[1]()[0], "az.account", ({},))

    # Why: nothing is configured from code: the empty setup
    @options()
    def get_service_properties(self):
        self._account()
        return {"analytics_logging": None, "hour_metrics": None, "minute_metrics": None, "cors": []}

    # Why: replication is not simulated: always live
    @options()
    def get_service_stats(self):
        self._account()
        return {"geo_replication": {"status": "live", "last_sync_time": None}}


management(TableClient, "create_table delete_table get_table_access_policy set_table_access_policy", _WHERE)
management(TableServiceClient, "create_table delete_table list_tables "
                               "set_service_properties", _WHERE)


def build(find, parts, call, new_datetime):
    """The clients of one world. Why `new_datetime`: an entity's dates are the reader's own datetime class."""
    bound = {"__slots__": (), "_io": (find, parts, call), "_datetime": new_datetime}
    table = type("TableClient", (TableClient,), dict(bound))
    service = type("TableServiceClient", (TableServiceClient,), {**bound, "_table": table})
    return {"TableClient": table, "TableServiceClient": service}


# Why one list: these need no world
PLAIN = (EdmType, EntityProperty, UpdateMode, TransactionOperation, TableEntity, TableItem, TableTransactionError)
