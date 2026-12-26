"""Redis commands as their words on the wire: what `redis.call` in a script sends, and what it gets back.

Why apart from the client: a script (like any client library) speaks in words ('SET', 'k', 'v', 'NX'), while the part's
handlers take named options; replies go back in Redis' own shapes (no dicts, no floats), which is what Lua sees.
"""

from ..errors import ResponseError
from .cache_values import score_text

_SYNTAX = "syntax error"


def _arity(name):
    return ResponseError(f"wrong number of arguments for '{name.lower()}' command")


# Why a table of option words: most commands are positional words followed by flags and `NAME value` options.
def _options(name, words, flags=(), valued=()):
    out, i = {}, 0
    while i < len(words):
        word = words[i].upper()
        if word.lower() in flags:
            out[word.lower()] = True
            i += 1
        elif word.lower() in valued and i + 1 < len(words):
            out[word.lower()] = words[i + 1]
            i += 2
        else:
            raise ResponseError(_SYNTAX)
    return out


# Why (positional words, keyword options) for each shape of command
def _fixed(count, flags=(), valued=()):
    def parse(name, words):
        if len(words) < count or (not flags and not valued and len(words) != count):
            raise _arity(name)
        return tuple(words[:count]), _options(name, words[count:], flags, valued)
    return parse


def _optional(required, extra):
    """`required` words, then up to `extra` more."""
    def parse(name, words):
        if not required <= len(words) <= required + extra:
            raise _arity(name)
        return tuple(words), {}
    return parse


def _varargs(minimum):
    def parse(name, words):
        if len(words) < minimum:
            raise _arity(name)
        return tuple(words), {}
    return parse


def _key_and_list(name, words):
    if len(words) < 2:
        raise _arity(name)
    return (words[0], words[1:]), {}


def _one_list(name, words):
    if not words:
        raise _arity(name)
    return (words,), {}


def _pairs(words, name):
    if not words or len(words) % 2:
        raise _arity(name)
    return list(zip(words[::2], words[1::2]))


def _mset(name, words):
    return (_pairs(words, name),), {}


def _hset(name, words):
    if len(words) < 3:
        raise _arity(name)
    return (words[0], _pairs(words[1:], name)), {}


def _zadd(name, words):
    if len(words) < 3:
        raise _arity(name)
    at, flags = 1, {}
    while at < len(words) and words[at].lower() in ("nx", "xx", "gt", "lt", "ch"):
        flags[words[at].lower()] = True
        at += 1
    rest = words[at:]
    if not rest or len(rest) % 2:
        raise ResponseError(_SYNTAX)
    return (words[0], list(zip(rest[::2], rest[1::2]))), flags


def _zrange(name, words):
    if len(words) < 3:
        raise _arity(name)
    flags, at, limit = {}, 3, {}
    while at < len(words):
        word = words[at].lower()
        if word in ("rev", "withscores", "byscore"):
            flags["desc" if word == "rev" else word] = True
            at += 1
        elif word == "limit" and at + 2 < len(words):
            limit = {"offset": words[at + 1], "num": words[at + 2]}
            at += 3
        else:
            raise ResponseError(_SYNTAX)
    if limit and not flags.get("byscore"):
        raise ResponseError("syntax error, LIMIT is only supported in combination with either BYSCORE or BYLEX")
    return tuple(words[:3]), {**flags, **limit}


def _by_score(name, words):
    if len(words) < 3:
        raise _arity(name)
    flags, at = {}, 3
    while at < len(words):
        word = words[at].lower()
        if word == "withscores":
            flags["withscores"] = True
            at += 1
        elif word == "limit" and at + 2 < len(words):
            flags.update(start=words[at + 1], num=words[at + 2])
            at += 3
        else:
            raise ResponseError(_SYNTAX)
    return tuple(words[:3]), flags


def _scan(count):
    def parse(name, words):
        if len(words) < count:
            raise _arity(name)
        options = _options(name, words[count:], (), ("match", "count") + (("type",) if count == 1 else ()))
        return tuple(words[:count]), options
    return parse


# Why one table: a command a script may call is one line; a command not here is refused by name.
_PARSERS = {
    "SET": _fixed(2, ("nx", "xx", "keepttl", "get"), ("ex", "px", "exat", "pxat")),
    "GET": _fixed(1), "SETNX": _fixed(2), "SETEX": _fixed(3), "PSETEX": _fixed(3), "GETSET": _fixed(2),
    "GETDEL": _fixed(1), "APPEND": _fixed(2), "STRLEN": _fixed(1), "GETRANGE": _fixed(3), "SETRANGE": _fixed(3),
    "MGET": _one_list, "MSET": _mset, "MSETNX": _mset,
    "DEL": _varargs(1), "UNLINK": _varargs(1), "EXISTS": _varargs(1), "TOUCH": _varargs(1),
    "INCR": _fixed(1), "DECR": _fixed(1), "INCRBY": _fixed(2), "DECRBY": _fixed(2), "INCRBYFLOAT": _fixed(2),
    "EXPIRE": _fixed(2, ("nx", "xx", "gt", "lt")), "PEXPIRE": _fixed(2, ("nx", "xx", "gt", "lt")),
    "EXPIREAT": _fixed(2, ("nx", "xx", "gt", "lt")), "PEXPIREAT": _fixed(2, ("nx", "xx", "gt", "lt")),
    "TTL": _fixed(1), "PTTL": _fixed(1), "PERSIST": _fixed(1), "TYPE": _fixed(1), "RENAME": _fixed(2),
    "RENAMENX": _fixed(2), "DBSIZE": _fixed(0), "KEYS": _fixed(1), "SCAN": _scan(1),
    "HSET": _hset, "HMSET": _hset, "HGET": _fixed(2), "HGETALL": _fixed(1), "HINCRBY": _fixed(3), "HDEL": _varargs(2),
    "HLEN": _fixed(1), "HEXISTS": _fixed(2), "HMGET": _key_and_list, "HKEYS": _fixed(1), "HVALS": _fixed(1),
    "HSETNX": _fixed(3), "HSTRLEN": _fixed(2), "HINCRBYFLOAT": _fixed(3), "HSCAN": _scan(2),
    "LPUSH": _varargs(2), "RPUSH": _varargs(2), "LPUSHX": _varargs(2), "RPUSHX": _varargs(2), "LLEN": _fixed(1),
    "LINDEX": _fixed(2), "LSET": _fixed(3), "LREM": _fixed(3), "LINSERT": _fixed(4), "LRANGE": _fixed(3),
    "LTRIM": _fixed(3), "LPOP": _optional(1, 1), "RPOP": _optional(1, 1), "LMOVE": _fixed(4), "RPOPLPUSH": _fixed(2),
    "SADD": _varargs(2), "SREM": _varargs(2), "SISMEMBER": _fixed(2), "SMISMEMBER": _key_and_list,
    "SMEMBERS": _fixed(1), "SCARD": _fixed(1), "SPOP": _optional(1, 1), "SRANDMEMBER": _optional(1, 1),
    "SMOVE": _fixed(3), "SINTER": _one_list, "SUNION": _one_list, "SDIFF": _one_list, "SINTERSTORE": _key_and_list,
    "SUNIONSTORE": _key_and_list, "SDIFFSTORE": _key_and_list, "SSCAN": _scan(2),
    "ZADD": _zadd, "ZINCRBY": _fixed(3), "ZRANGE": _zrange, "ZREVRANGE": _fixed(3, ("withscores",)),
    "ZRANGEBYSCORE": _by_score, "ZREVRANGEBYSCORE": _by_score, "ZRANK": _fixed(2), "ZREVRANK": _fixed(2),
    "ZSCORE": _fixed(2), "ZMSCORE": _key_and_list, "ZCARD": _fixed(1), "ZCOUNT": _fixed(3), "ZREM": _varargs(2),
    "ZREMRANGEBYSCORE": _fixed(3), "ZREMRANGEBYRANK": _fixed(3), "ZPOPMIN": _optional(1, 1),
    "ZPOPMAX": _optional(1, 1), "ZSCAN": _scan(2),
    "PFADD": _varargs(1), "PFCOUNT": _varargs(1), "PFMERGE": lambda n, w: ((w[0], w[1:]), {}) if w else _arity(n),
    "SETBIT": _fixed(3), "GETBIT": _fixed(2), "BITCOUNT": _optional(1, 3),
}
# Why the same handler under another name: HMSET is the old spelling of HSET with an OK reply
_ALIASES = {"HMSET": "HSET"}


def command(words):
    """`['SET', 'k', 'v']` -> (op, args, kwargs) for the part."""
    name = words[0].upper()
    parse = _PARSERS.get(name)
    if parse is None:
        raise ResponseError(f"Unknown Redis command called from script ('{words[0]}' is not available to scripts in the "
                            "simulated cache)")
    args, kwargs = parse(name, list(words[1:]))
    return _ALIASES.get(name, name), args, kwargs


# Why per command: the part answers in redis-py's Python shapes; a script sees the wire's shapes.
_OK = frozenset({"SET", "SETEX", "PSETEX", "MSET", "LTRIM", "LSET", "RENAME", "PFMERGE"})


def wire_reply(name, reply):
    """The reply of `name` as Redis sends it: None, int, str, list, or {"ok": text} for a status."""
    name = name.upper()
    if name in _OK or name == "HMSET":
        if reply is True or name == "HMSET":
            return {"ok": "OK"}
        return reply
    if name == "TYPE":
        return {"ok": reply}
    return _wire(reply)


def _wire(value):
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, float):
        return score_text(value)
    if isinstance(value, dict):
        return [x for pair in value.items() for x in (pair[0], _wire(pair[1]))]
    if isinstance(value, (set, frozenset)):
        return sorted(value)
    if isinstance(value, (list, tuple)):
        out = []
        for item in value:
            # Why flat: WITHSCORES comes back as member, score, member, score
            if isinstance(item, tuple) and len(item) == 2:
                out.extend((_wire(item[0]), _wire(item[1])))
            else:
                out.append(_wire(item))
        return out
    return value
