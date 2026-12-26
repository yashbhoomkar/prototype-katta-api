"""What a compiled program may ask of a part, and how each question becomes the call our Python clients make.

Why the same calls and not a second way in: `world.call_part` is where latency, faults, transactions, the meter, the
trace and the race runner live, so a C++ design meets exactly the world a Python one meets.
Why every argument is checked here: a program is a stranger's; it can send any text through its door.
"""

import datetime
import decimal
import functools
import re
import uuid

from ..clients.docs import Database
from ..errors import ClientError, ProgrammingError, TransportError
from ..parts.docs_bson import ObjectIdBase

# Strings, quoted names, comments and dollar-quoted text are passed over; what is left of `$1` is a value's place.
_SQL = re.compile(r"""'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|/\*.*?\*/|\$(?P<number>\d+)|(?P<tag>\$[A-Za-z_]*\$).*?(?P=tag)|%""",
                  re.DOTALL)


def plain(value):
    """A part's answer as JSON values. Why only these: they are what our stores answer with; anything else would be a
    mistake of ours, and json.dumps then says so."""
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, (list, tuple, set, frozenset)):
        return [plain(v) for v in value]
    if isinstance(value, dict):
        return {str(k): plain(v) for k, v in value.items()}
    if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, decimal.Decimal):
        # Why int for a whole number without decimals: SUM over BIGINT is NUMERIC, and a program reads it as an integer
        return int(value) if value.as_tuple().exponent >= 0 else float(value)
    if isinstance(value, datetime.timedelta):
        return value.total_seconds()
    if isinstance(value, uuid.UUID):
        return str(value)
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value).hex()
    return value


@functools.lru_cache(maxsize=256)
def translate_sql(text):
    """A statement with PostgreSQL's `$1` as (text with `%s`, the numbers in the order they stand).

    Why translated: our SQL part reads psycopg's placeholders. Why `%` is doubled, inside strings too: psycopg reads it
    as the start of a placeholder wherever it stands, and PostgreSQL's own form does not.
    """
    order = []

    def one(found):
        if found["number"] is None:
            return found[0].replace("%", "%%")
        order.append(int(found["number"]))
        return "%s"
    out = _SQL.sub(one, text)
    return (out, tuple(order)) if order else (text, ())


def _sql_execute(call, args):
    text, values = args
    if not isinstance(text, str) or not isinstance(values, list):
        raise TypeError("a statement is text and a list of values")
    sent, order = translate_sql(text)
    needed = max(order, default=0)
    # Why both ways: PostgreSQL refuses a value too few and a value the statement never uses
    if needed != len(values) or len(set(order)) != needed:
        raise ProgrammingError(f"the statement uses {f'$1 to ${needed}' if needed else 'no $1'} but was given {len(values)} value{'s' if len(values) != 1 else ''}")
    reply = call("execute", (sent, tuple(values[n - 1] for n in order) if order else None))
    return {"columns": reply["columns"], "rows": reply["rows"], "rowcount": reply["rowcount"]}


# Why the depth is checked: a forged number would end a transaction the program never opened
def _sql_exit(call, args):
    token, keep = args
    if type(token) is not int or token < 0 or type(keep) is not bool:
        raise TypeError("a transaction is ended with its number and whether to keep it")
    return call("exit", (token, keep))


def _cql_execute(call, args):
    text, values = args
    if not isinstance(text, str) or not isinstance(values, list):
        raise TypeError("a statement is text and a list of values")
    # Why as a prepared one: its `?` is CQL's own mark for a value; `%s` belongs to the Python driver
    reply = call("execute", (text, tuple(values), True))
    return {"columns": reply["columns"], "rows": [list(row) for row in reply["rows"]], "applied": reply["applied"]}


# client -> operation -> what it does with `call(op, args)`, the part's door, and the program's arguments
CALLS = {
    "sql": {
        "execute": _sql_execute,
        "enter": lambda call, args: call("enter", ()),
        "exit": _sql_exit,
    },
    "cql": {"execute": _cql_execute},
}


# ---- the clients that are objects with methods --------------------------------------------------------------------
# Why the Python client's own object does the work: it checks the parameters, words the errors and finds the part of a
# table, queue or collection, so C++ and Python can never differ in any of them.

# client -> the methods a program may call. Why a list: a program can send any name, and an object has more than these
METHODS = {
    "redis": frozenset({"set", "get", "mget", "delete", "exists", "incr", "decr", "expire", "ttl", "hset", "hget",
                        "hgetall", "hincrby", "hdel", "zadd", "zincrby", "zrange", "zrevrange", "zrank", "zrevrank",
                        "zscore", "zcard", "zrem", "zremrangebyscore", "zcount", "lpush", "rpush", "lpop", "rpop",
                        "lrange", "ltrim"}) | frozenset("""setex mset getdel append strlen incrbyfloat persist pexpire expireat pttl type rename keys hlen hexists hsetnx hmget
    hkeys hvals llen lindex lrem lset lmove sadd srem sismember smembers scard spop sinter sunion sdiff zrangebyscore
    zpopmin zpopmax zremrangebyrank geoadd geosearch pfadd pfcount setbit getbit bitcount eval""".split()),
    "kv": frozenset({"get_item", "put_item", "update_item", "delete_item", "query"}),
    "queue": frozenset({"send_message", "receive_message", "delete_message", "change_message_visibility"}),
    "docs": frozenset({"insert_one", "insert_many", "find", "find_one", "count_documents", "update_one", "update_many",
                       "find_one_and_update", "delete_one", "delete_many", "create_index"}),
    "search": frozenset({"index", "get", "delete", "search"}),
    "stream": frozenset({"send"}),
    "blob": frozenset({"put_object", "get_object", "head_object", "delete_object", "list_objects_v2"}),
    "http": frozenset({"request"}),
}

# What a program reads from the result objects of the document client
_RESULTS = {
    "insert_one": ("inserted_id",), "insert_many": ("inserted_ids",), "delete_one": ("deleted_count",),
    "delete_many": ("deleted_count",), "update_one": ("matched_count", "modified_count", "upserted_id"),
    "update_many": ("matched_count", "modified_count", "upserted_id"),
}


def _changed(value, change):
    """`value` with `change` tried on every value in it; `change` gives (True, new) or (False, None)."""
    done, new = change(value)
    if done:
        return new
    if isinstance(value, dict):
        return {k: _changed(v, change) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_changed(v, change) for v in value]
    return value


def _kv_in(value):
    # Why through text: Decimal(0.1) is a number of 55 digits, which the store refuses; repr gives what was written
    return (True, decimal.Decimal(repr(value))) if type(value) is float else (False, None)


def _kv_out(value):
    if isinstance(value, decimal.Decimal):
        # Why int where it is one: the store has a single number type, and a counter must read into an int
        return True, int(value) if value == value.to_integral_value() else float(value)
    if isinstance(value, (set, frozenset)):
        # Why sorted: a set has no order, and two runs must give the same text
        return True, [_changed(v, _kv_out) for v in sorted(value)]
    return False, None


def _docs_in(object_id):
    def change(value):
        # Why this form: it is how MongoDB itself writes an id in JSON
        if isinstance(value, dict) and len(value) == 1 and isinstance(value.get("$oid"), str):
            return True, object_id(value["$oid"])
        return False, None
    return change


def _docs_out(value):
    return (True, {"$oid": str(value)}) if isinstance(value, ObjectIdBase) else (False, None)


def call_method(world, client, name, op, args):
    """`client(name).op(*args[0], **args[1])` on the world's own Python client, its answer as JSON values."""
    given, named = args
    if not isinstance(given, list) or not isinstance(named, dict):
        raise TypeError("a call sends a list of values and an object of named ones")
    opened = world.sandbox.facade_attr("katta", client)(name)
    if isinstance(opened, Database):
        # Why its collection of the same name: Docs is always one collection, and this name is also the part's
        opened = opened[name]
    does = getattr(opened, op)
    if client == "kv":
        return _changed(does(*given, **_changed(named, _kv_in)), _kv_out)
    if client == "docs":
        change = _docs_in(world.sandbox.facade_attr("katta", "ObjectId"))
        given, named = _changed(given, change), _changed(named, change)
        if "sort" in named:
            named["sort"] = [tuple(pair) for pair in named["sort"]]
        if op == "create_index":
            given = [[tuple(pair) for pair in given[0]]]
        reply = does(*given, **named)
        if op == "find":
            reply = list(reply)
        elif op in _RESULTS:
            reply = {key: getattr(reply, key) for key in _RESULTS[op]}
        return _changed(reply, _docs_out)
    if client == "blob":
        return _blob(does, op, named)
    reply = does(*given, **named)
    # Why sorted lists: JSON has no sets, and two runs must give the same text
    if client == "redis" and isinstance(reply, (set, frozenset)):
        reply = sorted(reply)
    if client == "stream":
        # Why get(): it raises what went wrong; a send that nobody asks about would lose a record in silence
        reply = reply.get()
        return {"partition": reply.partition, "offset": reply.offset}
    if client == "http":
        return {"status": reply.status_code, "headers": {k.lower(): v for k, v in reply.headers.items()}, "body": reply.text}
    return reply


def _blob(does, op, named):
    try:
        reply = does(**named)
    except ClientError as err:
        # Why None: Blob::get and Blob::head answer "nothing"; a HEAD has no body, so its code is the bare number
        if op in ("get_object", "head_object") and _code(err) in ("NoSuchKey", "404"):
            return None
        raise
    if op == "get_object":
        return {"Body": reply["Body"].read().decode("utf-8", "replace")}
    return reply


def _code(err):
    return (err.response.get("Error") or {}).get("Code")


# Why these codes too: the store is there and says "later", which a handler treats as a store that is away
_LATER = frozenset({"ProvisionedThroughputExceededException", "ThrottlingException", "RequestLimitExceeded"})


def error_kinds(err):
    """The names a program's catch goes by: the error's class and its bases, nearest first. Why "Unavailable" before
    them: the clouds' clients have one class for a mistake in the call and for a service that is away."""
    kinds = [c.__name__ for c in type(err).__mro__ if c not in (Exception, BaseException, object)]
    status = 0
    if isinstance(err, ClientError):
        status = (err.response.get("ResponseMetadata") or {}).get("HTTPStatusCode", 0)
        kinds.insert(0, str(_code(err)))
    elif isinstance(err, TransportError) and type(err.status_code) is int:
        status = err.status_code
    if status >= 500 or kinds[0] in _LATER:
        kinds.insert(0, "Unavailable")
    return kinds
