"""`redis(name)`: the reader's cache client, shaped like redis-py with `decode_responses=True` (24-FORMATS.md 2.3).

Why the client encodes arguments itself: redis-py turns every value into text before sending (an int becomes "5") and
refuses types it cannot send (None, bool); the same refusal here makes a reader's mistake show up as it would in
production. The cache part then works on text only, exactly like a server.
"""

import datetime as _dt

from ..errors import ConnectionError, RedisDataError, ResponseError
from ..parts.cache import REFUSED

# Why a table: redis-py methods for commands outside the subset exist, so a reader's call must fail with a message
# that says "not available here" (not AttributeError, which would read as a typo).
_REFUSED_METHODS = {
    "pipeline": "PIPELINE", "transaction": "MULTI", "multi": "MULTI", "watch": "WATCH", "keys": "KEYS", "scan": "SCAN",
    "scan_iter": "SCAN", "eval": "EVAL", "evalsha": "EVALSHA", "script_load": "SCRIPT", "flushall": "FLUSHALL",
    "flushdb": "FLUSHDB", "config_get": "CONFIG", "config_set": "CONFIG", "pubsub": "SUBSCRIBE",
    "publish": "PUBLISH", "subscribe": "SUBSCRIBE", "xadd": "XADD", "xread": "XREAD", "xrange": "XRANGE",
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

    # ---- hashes ----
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

    # Why only desc and withscores: the other options (by score, by lex, limit) are outside the subset and fail as TypeError.
    def zrange(self, name, start, end, desc=False, withscores=False):
        return self._call("ZRANGE", (_enc(name), _enc(start), _enc(end)),
                          {"desc": bool(desc), "withscores": bool(withscores)})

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
