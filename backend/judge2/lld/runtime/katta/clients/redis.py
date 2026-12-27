"""`redis(name)`: the reader's cache client, shaped like redis-py with `decode_responses=True` (24-FORMATS.md 2.3).

Why the client encodes arguments itself: redis-py turns every value into text before sending (an int becomes "5") and
refuses types it cannot send (None, bool); the same refusal here makes a reader's mistake show up as it would in
production. The cache part then works on text only, exactly like a server.
"""

import datetime as _dt
import hashlib

from ..errors import ConnectionError, NoScriptError, RedisDataError, ResponseError, WatchError
from ..parts.cache import REFUSED

# Why a table: redis-py methods for commands outside the subset exist, so a reader's call must fail with a message
# that says "not available here" (not AttributeError, which would read as a typo).
_REFUSED_METHODS = {
    "flushall": "FLUSHALL", "flushdb": "FLUSHDB", "config_get": "CONFIG", "config_set": "CONFIG", "pubsub": "SUBSCRIBE",
    "publish": "PUBLISH", "subscribe": "SUBSCRIBE", "psubscribe": "PSUBSCRIBE", "xadd": "XADD", "xread": "XREAD",
    "xrange": "XRANGE", "xreadgroup": "XREAD", "xgroup_create": "XGROUP", "xack": "XACK", "blpop": "BLPOP",
    "brpop": "BRPOP", "bzpopmin": "BZPOPMIN", "blmove": "BLMOVE",
}


def _enc(value):
    """redis-py's argument encoding: str, bytes, int and float only."""
    t = type(value)
    if t is str:
        return value
    if t is bytes:
        return value.decode("utf-8", "replace")
    if t is int:
        return str(value)
    if t is float:
        return repr(value)
    raise RedisDataError(f"Invalid input of type: '{t.__name__}'. Convert to a bytes, string, int or float first.")


def _seconds(value, what):
    """`ex=` and `expire(time)` take an int or a timedelta."""
    if isinstance(value, _dt.timedelta):
        return str(int(value.total_seconds()))
    if type(value) is int:
        return str(value)
    raise RedisDataError(f"{what} must be datetime.timedelta or int")


# Why separate from _seconds: px= takes milliseconds, so a timedelta converts at x1000, and the error names the argument.
def _millis(value, what):
    if isinstance(value, _dt.timedelta):
        return str(int(value.total_seconds() * 1000))
    if type(value) is int:
        return str(value)
    raise RedisDataError(f"{what} must be datetime.timedelta or int")


# Why apart: several commands take "a list, or the names one by one", as redis-py does
def _names(first, rest):
    names = [first] if isinstance(first, (str, bytes)) else list(first)
    return [_enc(n) for n in names + list(rest)]


# Why a whole number of Unix time: EXPIREAT takes seconds or milliseconds, and redis-py also takes a datetime
def _unix(value, scale, what):
    if isinstance(value, _dt.datetime):
        return str(int(value.timestamp() * scale))
    if type(value) is int:
        return str(value)
    raise RedisDataError(f"{what} must be datetime.datetime or int")


# Why one method per command (no generic `execute_command`): the reader's clients expose only the real commands of the subset (plan section 10, 'I'), each shaped like redis-py's method.
class Redis:
    __slots__ = ("_call",)

    # Why one closure and no world reference: nothing reachable from the object leads to the part or the world.
    def __init__(self, call):
        self._call = call

    # Why a method for names that do not exist: the redis-py methods outside the subset must fail with 'not available here', not AttributeError, which would read as a typo.
    def __getattr__(self, name):
        # Why only for unknown names: real methods are found normally and never reach this.
        command = _REFUSED_METHODS.get(name)
        if command is not None:
            # Why raised on call (not on attribute access): `hasattr(r, 'pipeline')` stays true like redis-py, and the message appears where the reader used it.
            def refused(*args, **kwargs):
                raise ResponseError(f"{name}() is not available in the simulated cache; its command subset has no {REFUSED[command]}")
            return refused
        raise AttributeError(f"the simulated cache has no method {name!r}")

    # ---- strings ----
    def set(self, name, value, ex=None, px=None, nx=False, xx=False, keepttl=False, get=False, exat=None, pxat=None):
        kwargs = {"nx": bool(nx), "xx": bool(xx), "keepttl": bool(keepttl), "get": bool(get)}
        if ex is not None:
            kwargs["ex"] = _seconds(ex, "ex")
        if px is not None:
            kwargs["px"] = _millis(px, "px")
        if exat is not None:
            kwargs["exat"] = _enc(exat)
        if pxat is not None:
            kwargs["pxat"] = _enc(pxat)
        return self._call("SET", (_enc(name), _enc(value)), kwargs)

    # Why kept: old code and tutorials still call SETNX; it is `set(nx=True)` with a bool reply.
    def setnx(self, name, value):
        return self._call("SETNX", (_enc(name), _enc(value)))

    # Why a single-command wrapper: encodes the key as redis-py does and sends one request to the part.
    def get(self, name):
        return self._call("GET", (_enc(name),))

    # Why accept a str or a list: redis-py takes either, plus extra names as arguments.
    def mget(self, keys, *args):
        names = [keys] if isinstance(keys, (str, bytes)) else list(keys)
        return self._call("MGET", ([_enc(k) for k in names + list(args)],))

    # Why `delete`, not `del`: that is redis-py's name (`del` is a Python keyword).
    def delete(self, *names):
        return self._call("DEL", tuple(_enc(n) for n in names))

    # Why varargs: EXISTS counts every name given, repeats included.
    def exists(self, *names):
        return self._call("EXISTS", tuple(_enc(n) for n in names))

    # Why INCR for amount 1 and INCRBY otherwise: the trace then shows the command the reader meant (redis-py always sends INCRBY).
    def incr(self, name, amount=1):
        return self._call("INCR", (_enc(name),)) if amount == 1 and type(amount) is int else self.incrby(name, amount)

    # Why a plain wrapper: the amount is encoded as text so a float is refused by the server like Redis does.
    def incrby(self, name, amount=1):
        return self._call("INCRBY", (_enc(name), _enc(amount)))

    # Why mirrors incr: DECR for 1, DECRBY otherwise.
    def decr(self, name, amount=1):
        return self._call("DECR", (_enc(name),)) if amount == 1 and type(amount) is int else self.decrby(name, amount)

    # Why a plain wrapper: same as incrby, subtracting.
    def decrby(self, name, amount=1):
        return self._call("DECRBY", (_enc(name), _enc(amount)))

    # ---- time to live ----
    def expire(self, name, time, nx=False, xx=False, gt=False, lt=False):
        # Why not type-checked like `ex=`: redis-py converts a timedelta and sends anything else as it is, so a wrong
        # value ("soon") reaches the server and comes back as its error.
        seconds = str(int(time.total_seconds())) if isinstance(time, _dt.timedelta) else _enc(time)
        return self._call("EXPIRE", (_enc(name), seconds),
                          {"nx": bool(nx), "xx": bool(xx), "gt": bool(gt), "lt": bool(lt)})

    # Why a plain wrapper: -2 and -1 are the server's replies and pass through.
    def ttl(self, name):
        return self._call("TTL", (_enc(name),))

    # Why the extra string commands take redis-py's names and argument order: reader code is written against that client
    def setex(self, name, time, value):
        return self._call("SETEX", (_enc(name), _seconds(time, "time"), _enc(value)))

    def psetex(self, name, time_ms, value):
        return self._call("PSETEX", (_enc(name), _millis(time_ms, "time_ms"), _enc(value)))

    def getset(self, name, value):
        return self._call("GETSET", (_enc(name), _enc(value)))

    def getdel(self, name):
        return self._call("GETDEL", (_enc(name),))

    def getex(self, name, ex=None, px=None, exat=None, pxat=None, persist=False):
        kwargs = {"persist": True} if persist else {}
        if ex is not None:
            kwargs["ex"] = _seconds(ex, "ex")
        if px is not None:
            kwargs["px"] = _millis(px, "px")
        if exat is not None:
            kwargs["exat"] = _unix(exat, 1, "exat")
        if pxat is not None:
            kwargs["pxat"] = _unix(pxat, 1000, "pxat")
        return self._call("GETEX", (_enc(name),), kwargs)

    def append(self, key, value):
        return self._call("APPEND", (_enc(key), _enc(value)))

    def strlen(self, name):
        return self._call("STRLEN", (_enc(name),))

    def getrange(self, key, start, end):
        return self._call("GETRANGE", (_enc(key), _enc(start), _enc(end)))

    def setrange(self, name, offset, value):
        return self._call("SETRANGE", (_enc(name), _enc(offset), _enc(value)))

    def mset(self, mapping):
        return self._call("MSET", ([(_enc(k), _enc(v)) for k, v in mapping.items()],))

    def msetnx(self, mapping):
        return self._call("MSETNX", ([(_enc(k), _enc(v)) for k, v in mapping.items()],))

    def incrbyfloat(self, name, amount=1.0):
        return self._call("INCRBYFLOAT", (_enc(name), _enc(amount)))

    # ---- expiry and keys ----
    def expireat(self, name, when, nx=False, xx=False, gt=False, lt=False):
        return self._call("EXPIREAT", (_enc(name), _unix(when, 1, "when")), _flags(nx=nx, xx=xx, gt=gt, lt=lt))

    def pexpire(self, name, time, nx=False, xx=False, gt=False, lt=False):
        millis = str(int(time.total_seconds() * 1000)) if isinstance(time, _dt.timedelta) else _enc(time)
        return self._call("PEXPIRE", (_enc(name), millis), _flags(nx=nx, xx=xx, gt=gt, lt=lt))

    def pexpireat(self, name, when, nx=False, xx=False, gt=False, lt=False):
        return self._call("PEXPIREAT", (_enc(name), _unix(when, 1000, "when")), _flags(nx=nx, xx=xx, gt=gt, lt=lt))

    def pttl(self, name):
        return self._call("PTTL", (_enc(name),))

    def persist(self, name):
        return self._call("PERSIST", (_enc(name),))

    def type(self, name):
        return self._call("TYPE", (_enc(name),))

    def rename(self, src, dst):
        return self._call("RENAME", (_enc(src), _enc(dst)))

    def renamenx(self, src, dst):
        return self._call("RENAMENX", (_enc(src), _enc(dst)))

    def unlink(self, *names):
        return self._call("UNLINK", tuple(_enc(n) for n in names))

    def touch(self, *names):
        return self._call("TOUCH", tuple(_enc(n) for n in names))

    def dbsize(self):
        return self._call("DBSIZE", ())

    def randomkey(self):
        return self._call("RANDOMKEY", ())

    def keys(self, pattern="*"):
        return self._call("KEYS", (_enc(pattern),))

    def scan(self, cursor=0, match=None, count=None, _type=None):
        kwargs = _scan_options(match, count)
        if _type is not None:
            kwargs["type"] = _enc(_type)
        return self._call("SCAN", (_enc(cursor),), kwargs)

    # Why generators: each batch is one trip, and another request may run between two batches
    def scan_iter(self, match=None, count=None, _type=None):
        cursor = None
        while cursor != 0:
            cursor, names = self.scan(cursor or 0, match, count, _type)
            yield from names

    def hscan(self, name, cursor=0, match=None, count=None):
        return self._call("HSCAN", (_enc(name), _enc(cursor)), _scan_options(match, count))

    def hscan_iter(self, name, match=None, count=None):
        yield from self.hscan(name, 0, match, count)[1].items()

    def sscan(self, name, cursor=0, match=None, count=None):
        return self._call("SSCAN", (_enc(name), _enc(cursor)), _scan_options(match, count))

    def sscan_iter(self, name, match=None, count=None):
        yield from self.sscan(name, 0, match, count)[1]

    def zscan(self, name, cursor=0, match=None, count=None):
        return self._call("ZSCAN", (_enc(name), _enc(cursor)), _scan_options(match, count))

    def zscan_iter(self, name, match=None, count=None):
        yield from self.zscan(name, 0, match, count)[1]

    # ---- hashes ----
    def hlen(self, name):
        return self._call("HLEN", (_enc(name),))

    def hexists(self, name, key):
        return self._call("HEXISTS", (_enc(name), _enc(key)))

    def hmget(self, name, keys, *args):
        return self._call("HMGET", (_enc(name), _names(keys, args)))

    def hkeys(self, name):
        return self._call("HKEYS", (_enc(name),))

    def hvals(self, name):
        return self._call("HVALS", (_enc(name),))

    def hsetnx(self, name, key, value):
        return self._call("HSETNX", (_enc(name), _enc(key), _enc(value)))

    def hstrlen(self, name, key):
        return self._call("HSTRLEN", (_enc(name), _enc(key)))

    # Why True: redis-py's deprecated HMSET answers OK where HSET counts new fields
    def hmset(self, name, mapping):
        if not mapping:
            raise RedisDataError("'hmset' with 'mapping' of length 0")
        return self.hset(name, mapping=mapping) is not None or True

    def hincrbyfloat(self, name, key, amount=1.0):
        return self._call("HINCRBYFLOAT", (_enc(name), _enc(key), _enc(amount)))

    def hset(self, name, key=None, value=None, mapping=None, items=None):
        pairs = []
        if key is not None:
            pairs.append((_enc(key), _enc(value)))
        if mapping:
            pairs.extend((_enc(k), _enc(v)) for k, v in mapping.items())
        if items:
            pairs.extend((_enc(k), _enc(v)) for k, v in items)
        if not pairs:
            raise RedisDataError("'hset' with no key value pairs")
        return self._call("HSET", (_enc(name), pairs))

    # Why a plain wrapper: one field, str or None.
    def hget(self, name, key):
        return self._call("HGET", (_enc(name), _enc(key)))

    # Why a plain wrapper: the part returns the dict.
    def hgetall(self, name):
        return self._call("HGETALL", (_enc(name),))

    # Why default 1: redis-py's signature.
    def hincrby(self, name, key, amount=1):
        return self._call("HINCRBY", (_enc(name), _enc(key), _enc(amount)))

    # Why varargs: HDEL removes several fields and counts them.
    def hdel(self, name, *keys):
        return self._call("HDEL", (_enc(name),) + tuple(_enc(k) for k in keys))

    # ---- sorted sets ----
    def zadd(self, name, mapping, nx=False, xx=False, ch=False, gt=False, lt=False):
        if not mapping:
            raise RedisDataError("ZADD requires at least one element/score pair")
        pairs = [(_enc(score), _enc(member)) for member, score in mapping.items()]
        return self._call("ZADD", (_enc(name), pairs), {"nx": bool(nx), "xx": bool(xx), "ch": bool(ch),
                                                         "gt": bool(gt), "lt": bool(lt)})

    # Why (name, amount, value): redis-py's argument order, which differs from ZADD's mapping.
    def zincrby(self, name, amount, value):
        return self._call("ZINCRBY", (_enc(name), _enc(amount), _enc(value)))

    # Why no bylex: ordering by the member text is outside the subset and fails as TypeError.
    def zrange(self, name, start, end, desc=False, withscores=False, byscore=False, offset=None, num=None):
        kwargs = {"desc": bool(desc), "withscores": bool(withscores)}
        if byscore:
            kwargs["byscore"] = True
        if offset is not None or num is not None:
            if offset is None or num is None:
                raise RedisDataError("``offset`` and ``num`` must both be specified.")
            if not byscore:
                raise ResponseError("syntax error, LIMIT is only supported in combination with either BYSCORE or BYLEX")
            kwargs.update(offset=_enc(offset), num=_enc(num))
        return self._call("ZRANGE", (_enc(name), _enc(start), _enc(end)), kwargs)

    # Why (start, num) together: LIMIT needs both
    def zrangebyscore(self, name, min, max, start=None, num=None, withscores=False):
        return self._call("ZRANGEBYSCORE", (_enc(name), _enc(min), _enc(max)), _limit(start, num, withscores))

    # Why max first: redis-py's order for this command
    def zrevrangebyscore(self, name, max, min, start=None, num=None, withscores=False):
        return self._call("ZREVRANGEBYSCORE", (_enc(name), _enc(max), _enc(min)), _limit(start, num, withscores))

    def zpopmin(self, name, count=None):
        return self._call("ZPOPMIN", (_enc(name),), {} if count is None else {"count": _enc(count)})

    def zpopmax(self, name, count=None):
        return self._call("ZPOPMAX", (_enc(name),), {} if count is None else {"count": _enc(count)})

    def zmscore(self, key, members):
        return self._call("ZMSCORE", (_enc(key), [_enc(m) for m in members]))

    def zremrangebyrank(self, name, min, max):
        return self._call("ZREMRANGEBYRANK", (_enc(name), _enc(min), _enc(max)))

    def zunionstore(self, dest, keys, aggregate=None):
        return self._zstore("ZUNIONSTORE", dest, keys, aggregate)

    def zinterstore(self, dest, keys, aggregate=None):
        return self._zstore("ZINTERSTORE", dest, keys, aggregate)

    # Why a dict may carry weights: redis-py's way to say WEIGHTS
    def _zstore(self, op, dest, keys, aggregate):
        weighted = isinstance(keys, dict)
        kwargs = {}
        if weighted:
            kwargs["weights"] = [_enc(w) for w in keys.values()]
        if aggregate:
            kwargs["aggregate"] = _enc(aggregate)
        return self._call(op, (_enc(dest), [_enc(k) for k in keys]), kwargs)

    # Why its own method: it is the common spelling in leaderboard code, and the trace shows ZREVRANGE.
    def zrevrange(self, name, start, end, withscores=False):
        return self._call("ZREVRANGE", (_enc(name), _enc(start), _enc(end)), {"withscores": bool(withscores)})

    # Why a plain wrapper: int or None.
    def zrank(self, name, value):
        return self._call("ZRANK", (_enc(name), _enc(value)))

    # Why a plain wrapper: int or None, from the high end.
    def zrevrank(self, name, value):
        return self._call("ZREVRANK", (_enc(name), _enc(value)))

    # Why a plain wrapper: float or None.
    def zscore(self, name, value):
        return self._call("ZSCORE", (_enc(name), _enc(value)))

    # Why a plain wrapper: the member count.
    def zcard(self, name):
        return self._call("ZCARD", (_enc(name),))

    # Why varargs: ZREM removes several members and counts them.
    def zrem(self, name, *values):
        return self._call("ZREM", (_enc(name),) + tuple(_enc(v) for v in values))

    # Why min and max as text: '(5' (exclusive) and '-inf' are valid bounds.
    def zremrangebyscore(self, name, min, max):
        return self._call("ZREMRANGEBYSCORE", (_enc(name), _enc(min), _enc(max)))

    # Why min and max as text: same bound syntax as zremrangebyscore.
    def zcount(self, name, min, max):
        return self._call("ZCOUNT", (_enc(name), _enc(min), _enc(max)))

    # ---- lists ----
    def lpush(self, name, *values):
        return self._call("LPUSH", (_enc(name),) + tuple(_enc(v) for v in values))

    # Why mirrors lpush: pushes to the tail, in argument order.
    def rpush(self, name, *values):
        return self._call("RPUSH", (_enc(name),) + tuple(_enc(v) for v in values))

    # Why count only when given: without it the reply is one item (or None), with it a list.
    def lpop(self, name, count=None):
        return self._call("LPOP", (_enc(name),), {} if count is None else {"count": _enc(count)})

    # Why mirrors lpop, from the tail.
    def rpop(self, name, count=None):
        return self._call("RPOP", (_enc(name),), {} if count is None else {"count": _enc(count)})

    # Why inclusive end: Redis' convention; -1 means the last item.
    def lrange(self, name, start, end):
        return self._call("LRANGE", (_enc(name), _enc(start), _enc(end)))

    # Why returns True: redis-py turns the OK reply into True.
    def ltrim(self, name, start, end):
        return self._call("LTRIM", (_enc(name), _enc(start), _enc(end)))

    # ---- lists, more ----
    def llen(self, name):
        return self._call("LLEN", (_enc(name),))

    def lindex(self, name, index):
        return self._call("LINDEX", (_enc(name), _enc(index)))

    def lset(self, name, index, value):
        return self._call("LSET", (_enc(name), _enc(index), _enc(value)))

    def lrem(self, name, count, value):
        return self._call("LREM", (_enc(name), _enc(count), _enc(value)))

    def linsert(self, name, where, refvalue, value):
        return self._call("LINSERT", (_enc(name), _enc(where), _enc(refvalue), _enc(value)))

    def lpushx(self, name, *values):
        return self._call("LPUSHX", (_enc(name),) + tuple(_enc(v) for v in values))

    def rpushx(self, name, *values):
        return self._call("RPUSHX", (_enc(name),) + tuple(_enc(v) for v in values))

    def lmove(self, first_list, second_list, src="LEFT", dest="RIGHT"):
        return self._call("LMOVE", (_enc(first_list), _enc(second_list), _enc(src), _enc(dest)))

    def rpoplpush(self, src, dst):
        return self._call("RPOPLPUSH", (_enc(src), _enc(dst)))

    # ---- sets ----
    def sadd(self, name, *values):
        return self._call("SADD", (_enc(name),) + tuple(_enc(v) for v in values))

    def srem(self, name, *values):
        return self._call("SREM", (_enc(name),) + tuple(_enc(v) for v in values))

    def sismember(self, name, value):
        return self._call("SISMEMBER", (_enc(name), _enc(value)))

    def smismember(self, name, values, *args):
        return self._call("SMISMEMBER", (_enc(name), _names(values, args)))

    def smembers(self, name):
        return self._call("SMEMBERS", (_enc(name),))

    def scard(self, name):
        return self._call("SCARD", (_enc(name),))

    def spop(self, name, count=None):
        return self._call("SPOP", (_enc(name),), {} if count is None else {"count": _enc(count)})

    def srandmember(self, name, number=None):
        return self._call("SRANDMEMBER", (_enc(name),), {} if number is None else {"number": _enc(number)})

    def smove(self, src, dst, value):
        return self._call("SMOVE", (_enc(src), _enc(dst), _enc(value)))

    def sinter(self, keys, *args):
        return self._call("SINTER", (_names(keys, args),))

    def sunion(self, keys, *args):
        return self._call("SUNION", (_names(keys, args),))

    def sdiff(self, keys, *args):
        return self._call("SDIFF", (_names(keys, args),))

    def sinterstore(self, dest, keys, *args):
        return self._call("SINTERSTORE", (_enc(dest), _names(keys, args)))

    def sunionstore(self, dest, keys, *args):
        return self._call("SUNIONSTORE", (_enc(dest), _names(keys, args)))

    def sdiffstore(self, dest, keys, *args):
        return self._call("SDIFFSTORE", (_enc(dest), _names(keys, args)))

    # ---- geo ----
    def geoadd(self, name, values, nx=False, xx=False, ch=False):
        if nx and xx:
            raise RedisDataError("GEOADD allows either 'nx' or 'xx', not both")
        if len(values) % 3:
            raise RedisDataError("GEOADD requires places with lon, lat and name values")
        points = [tuple(_enc(v) for v in values[i:i + 3]) for i in range(0, len(values), 3)]
        return self._call("GEOADD", (_enc(name), points), _flags(nx=nx, xx=xx, ch=ch))

    def geopos(self, name, *values):
        return self._call("GEOPOS", (_enc(name), [_enc(v) for v in values]))

    def geodist(self, name, place1, place2, unit=None):
        return self._call("GEODIST", (_enc(name), _enc(place1), _enc(place2)), {} if unit is None else {"unit": _enc(unit)})

    def geosearch(self, name, member=None, longitude=None, latitude=None, unit="m", radius=None, width=None,
                  height=None, sort=None, count=None, any=False, withcoord=False, withdist=False, withhash=False):
        given = {"member": member, "longitude": longitude, "latitude": latitude, "radius": radius, "width": width,
                 "height": height, "count": count, "sort": sort}
        kwargs = {k: _enc(v) for k, v in given.items() if v is not None}
        kwargs.update(unit=_enc(unit or "m"), **_flags(any=any, withcoord=withcoord, withdist=withdist, withhash=withhash))
        return self._call("GEOSEARCH", (_enc(name),), kwargs)

    def georadius(self, name, longitude, latitude, radius, unit=None, withdist=False, withcoord=False,
                  withhash=False, count=None, sort=None, any=False):
        kwargs = {k: _enc(v) for k, v in (("count", count), ("sort", sort)) if v is not None}
        kwargs.update(_flags(any=any, withcoord=withcoord, withdist=withdist, withhash=withhash))
        return self._call("GEORADIUS", (_enc(name), _enc(longitude), _enc(latitude), _enc(radius), _enc(unit or "m")), kwargs)

    def georadiusbymember(self, name, member, radius, unit=None, withdist=False, withcoord=False, withhash=False,
                          count=None, sort=None, any=False):
        kwargs = {k: _enc(v) for k, v in (("count", count), ("sort", sort)) if v is not None}
        kwargs.update(_flags(any=any, withcoord=withcoord, withdist=withdist, withhash=withhash))
        return self._call("GEORADIUSBYMEMBER", (_enc(name), _enc(member), _enc(radius), _enc(unit or "m")), kwargs)

    # ---- HyperLogLog and bitmaps ----
    def pfadd(self, name, *values):
        return self._call("PFADD", (_enc(name),) + tuple(_enc(v) for v in values))

    def pfcount(self, *sources):
        return self._call("PFCOUNT", tuple(_enc(n) for n in sources))

    def pfmerge(self, dest, *sources):
        return self._call("PFMERGE", (_enc(dest), [_enc(n) for n in sources]))

    # Why any true value is 1: redis-py's rule for the bit
    def setbit(self, name, offset, value):
        return self._call("SETBIT", (_enc(name), _enc(offset), "1" if value else "0"))

    def getbit(self, name, offset):
        return self._call("GETBIT", (_enc(name), _enc(offset)))

    def bitcount(self, key, start=None, end=None, mode=None):
        given = {k: _enc(v) for k, v in (("start", start), ("end", end), ("mode", mode)) if v is not None}
        if (start is None) != (end is None):
            raise RedisDataError("Both start and end must be specified")
        return self._call("BITCOUNT", (_enc(key),), given)

    def bitpos(self, key, bit, start=None, end=None, mode=None):
        if start is None and end is not None:
            raise RedisDataError("start argument is not set, when end is specified")
        given = {k: _enc(v) for k, v in (("start", start), ("end", end), ("mode", mode)) if v is not None}
        return self._call("BITPOS", (_enc(key), _enc(bit)), given)

    def bitop(self, operation, dest, *keys):
        return self._call("BITOP", (_enc(operation), _enc(dest), [_enc(k) for k in keys]))

    # ---- scripts, pipelines, transactions ----
    def eval(self, script, numkeys, *keys_and_args):
        return self._call("EVAL", (_enc(script), _enc(numkeys)) + tuple(_enc(a) for a in keys_and_args))

    def evalsha(self, sha, numkeys, *keys_and_args):
        return self._call("EVALSHA", (_enc(sha), _enc(numkeys)) + tuple(_enc(a) for a in keys_and_args))

    def script_load(self, script):
        return self._call("SCRIPT LOAD", (_enc(script),))

    def script_exists(self, *args):
        return self._call("SCRIPT EXISTS", tuple(_enc(a) for a in args))

    def register_script(self, script):
        return Script(self, _enc(script))

    def pipeline(self, transaction=True, shard_hint=None):
        return Pipeline(self._call, bool(transaction))

    def transaction(self, func, *watches, value_from_callable=False, shard_hint=None, watch_delay=None):
        """redis-py's retry loop: watch, let `func` queue its commands, EXEC, again when a watched key changed."""
        pipe = self.pipeline(True)
        while True:
            try:
                if watches:
                    pipe.watch(*watches)
                value = func(pipe)
                replies = pipe.execute()
                return value if value_from_callable else replies
            except WatchError:
                pass   # the other request has had its turn; try again


def _flags(**given):
    """Only the options that are set. Why: the trace and the script words then show what the reader wrote."""
    return {name: True for name, value in given.items() if value}


def _limit(start, num, withscores):
    if (start is None) != (num is None):
        raise RedisDataError("``start`` and ``num`` must both be specified")
    kwargs = {"withscores": bool(withscores)}
    if start is not None:
        kwargs.update(start=_enc(start), num=_enc(num))
    return kwargs


def _scan_options(match, count):
    return {k: _enc(v) for k, v in (("match", match), ("count", count)) if v is not None}


# Why the words of a command: redis-py names the failing command of a pipeline in its error
def _words(command):
    op, args, kwargs = command
    # Why: redis-py sends incr and decr as INCRBY and DECRBY, and its message shows what was sent
    if op in ("INCR", "DECR"):
        op, args = op + "BY", (*args, "1")
    words = [op]
    for a in args:
        for item in (a if isinstance(a, list) else [a]):
            words.extend(item if isinstance(item, tuple) else [item])
    for name, value in kwargs.items():
        if value is True:
            words.append(name.upper())
        elif value not in (None, False):
            words.extend((name.upper(), value))
    return " ".join(map(str, words))


class Script:
    """`register_script`: EVALSHA, and SCRIPT LOAD first when the server does not have it yet (as redis-py does)."""

    __slots__ = ("_client", "script", "sha")

    def __init__(self, client, script):
        self._client = client
        self.script = script
        self.sha = hashlib.sha1(script.encode("utf-8")).hexdigest()

    def __call__(self, keys=(), args=(), client=None):
        target = self._client if client is None else client
        words = tuple(keys) + tuple(args)
        # Why EVAL inside a pipeline: it is queued, so there is no answer to react to yet
        if isinstance(target, Pipeline):
            return target.eval(self.script, len(keys), *words)
        try:
            return target.evalsha(self.sha, len(keys), *words)
        except NoScriptError:
            target.script_load(self.script)
            return target.evalsha(self.sha, len(keys), *words)


class Pipeline(Redis):
    """redis-py's pipeline: commands are kept and sent in one trip; with a transaction they run as MULTI ... EXEC.

    Why after `watch()` and before `multi()` a command runs at once: that is how redis-py lets the caller read the
    watched values, and another request can change them in between.
    """

    __slots__ = ("_send", "_transaction", "_queue", "_watched", "_explicit")

    def __init__(self, send, transaction):
        super().__init__(self._take)
        self._send = send
        self._transaction = transaction
        self._queue, self._watched, self._explicit = [], {}, False

    # Why every command method of Redis ends here: a pipeline then has them all without listing them again
    def _take(self, op, args, kwargs=None):
        if self._watched and not self._explicit:
            return self._send(op, args, kwargs)
        self._queue.append((op, args, kwargs or {}))
        return self

    def watch(self, *names):
        if self._explicit:
            raise ResponseError("Cannot issue a WATCH after a MULTI")
        for key, version in self._send("WATCH", tuple(_enc(n) for n in names)).items():
            # Why not overwritten: Redis remembers a change since the first WATCH of a key
            self._watched.setdefault(key, version)
        return True

    def multi(self):
        if self._explicit:
            raise ResponseError("Cannot issue nested calls to MULTI")
        if self._queue:
            raise ResponseError("Commands without an initial WATCH have already been issued")
        self._explicit = True

    # Why no call to the server: a dropped connection forgets the watch, and nothing else can see it
    def reset(self):
        self._queue, self._watched, self._explicit = [], {}, False

    discard = reset

    def unwatch(self):
        self._watched = {}
        return True

    def execute(self, raise_on_error=True):
        queue, watched = self._queue, self._watched
        transaction = self._transaction or self._explicit
        self.reset()
        if not queue and not watched:
            return []
        if not transaction:
            replies = self._send("PIPELINE", (queue,))
        else:
            reply = self._send("EXEC", (queue, watched))
            if reply is None:
                raise WatchError("Watched variable changed.")
            if isinstance(reply, list):   # refused before anything ran
                number, error = reply[0]
                raise _annotated(error, number, queue)
            replies = reply["replies"]
        if raise_on_error:
            for number, item in enumerate(replies):
                if isinstance(item, ResponseError):
                    raise _annotated(item, number, queue)
        return replies

    def __enter__(self):
        return self

    def __exit__(self, kind, value, traceback):
        self.reset()
        return False

    def __len__(self):
        return len(self._queue)

    # Why always true: an empty pipeline must not read as "no pipeline"
    def __bool__(self):
        return True


def _annotated(error, number, queue):
    error.args = (f"Command # {number + 1} ({_words(queue[number])}) of pipeline caused error: {error.args[0]}",)
    return error


def make_redis_client(world):
    """The `redis` function of one world."""

    # Why checked at creation: a name that is not a cache on the canvas is a wiring mistake the reader should see at once.
    def redis(name):
        if not isinstance(name, str) or not world.has_part(name, "cache"):
            # Why ConnectionError at creation: redis-py connects lazily so the first command would fail; the same class
            # a refused connection gives is the nearest honest signal when the name does not exist.
            raise ConnectionError(f"Error connecting to {name!r}: there is no cache called {name!r} on the canvas")

        # Why the name is fixed in the closure: the object can only ever talk to its own part.
        def call(op, args, kwargs=None):
            return world.call_part(name, op, args, kwargs)

        return Redis(call)

    return redis
