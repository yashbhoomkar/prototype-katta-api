"""`coordination(name)`: the reader's client of a coordination service, shaped like the python-etcd3 client
(`put`, `get`, `replace`, `transaction`, `lease`, `lock`, `watch_once`). Why etcd's and not kazoo (ZooKeeper): its
model is plain keys with versions, one transaction for compare-and-set and a lease with a time to live, which is what a
design answer says; kazoo's sessions and znodes are a tree to learn first. Leader election is `election(name)`, after
etcd's election API, which python-etcd3 does not wrap. Errors have python-etcd3's names."""

from ..errors import InvalidArgumentError, LockNotAcquiredError, WatchTimedOut
from .managed import factory


def _key(key):
    """A key as text. Why str or bytes: the library takes both."""
    if isinstance(key, bytes):
        key = key.decode("utf-8")
    if not isinstance(key, str) or not key:
        raise InvalidArgumentError("a key is non-empty text or bytes")
    return key


def _value(value):
    """A value as bytes, which is how etcd keeps and returns it."""
    if isinstance(value, str):
        return value.encode("utf-8")
    if isinstance(value, (bytes, bytearray)):
        return bytes(value)
    raise InvalidArgumentError(f"a value is text or bytes, not {type(value).__name__}: write numbers with str()")


def _lease_id(lease):
    if lease is None or type(lease) is int:
        return lease
    if isinstance(lease, Lease):
        return lease.id
    raise InvalidArgumentError("lease is what client.lease(ttl) returned")


class ResponseHeader:
    __slots__ = ("revision",)

    def __init__(self, revision):
        self.revision = revision


class KVMetadata:
    __slots__ = ("key", "create_revision", "mod_revision", "version", "lease_id", "response_header")

    def __init__(self, row):
        key, _, self.create_revision, self.mod_revision, self.version, self.lease_id, revision = row
        self.key = key.encode("utf-8")
        self.response_header = ResponseHeader(revision)


def _pair(row):
    return row[1], KVMetadata(row)


class PutResponse:
    __slots__ = ("header",)

    def __init__(self, revision):
        self.header = ResponseHeader(revision)


class DeleteResponse:
    __slots__ = ("deleted", "header")

    def __init__(self, deleted, revision):
        self.deleted, self.header = deleted, ResponseHeader(revision)


class Compare:
    """One test of a transaction: `client.transactions.version("k") == 3`."""

    __slots__ = ("_target", "_key", "test")

    def __init__(self, target, key, test=None):
        self._target, self._key, self.test = target, _key(key), test

    def _is(self, op, want):
        want = _value(want) if self._target == "value" else want
        if self._target != "value" and type(want) is not int:
            raise InvalidArgumentError("a version or a revision is compared with a whole number")
        return Compare(self._target, self._key, (self._target, self._key, op, want))

    def __eq__(self, want):
        return self._is("==", want)

    def __ne__(self, want):
        return self._is("!=", want)

    def __lt__(self, want):
        return self._is("<", want)

    def __gt__(self, want):
        return self._is(">", want)

    __hash__ = None


class Op:
    """One write or read inside a transaction."""

    __slots__ = ("spec",)

    def __init__(self, spec):
        self.spec = spec


class Transactions:
    """`client.transactions`: the builders of a transaction's tests and operations."""

    __slots__ = ()

    def value(self, key):
        return Compare("value", key)

    def version(self, key):
        return Compare("version", key)

    def create(self, key):
        return Compare("create", key)

    def mod(self, key):
        return Compare("mod", key)

    def put(self, key, value, lease=None):
        return Op(("put", _key(key), _value(value), _lease_id(lease)))

    def get(self, key):
        return Op(("get", _key(key)))

    def delete(self, key):
        return Op(("delete", _key(key), False))

    # Why both spellings: python-etcd3 names these in lower case; code written here before used the class names
    Value, Version, Create, Mod, Put, Get, Delete = value, version, create, mod, put, get, delete


class Lease:
    __slots__ = ("_call", "id", "ttl")

    def __init__(self, call, lid, ttl):
        self._call, self.id, self.ttl = call, lid, ttl

    def refresh(self):
        """Give the lease its whole time again; raises if it has run out."""
        return self._call("lease_refresh", self.id)

    def revoke(self):
        self._call("lease_revoke", self.id)

    @property
    def remaining_ttl(self):
        return self._call("lease_info", self.id)[1]

    @property
    def granted_ttl(self):
        return self._call("lease_info", self.id)[0]

    @property
    def keys(self):
        return [k.encode("utf-8") for k in self._call("lease_info", self.id)[2]]


class Lock:
    """A lock is a key made only if absent, on a lease: a holder that dies loses it when the lease runs out.

    `acquire` cannot sit and watch for a release, as nothing else runs inside one call. It waits only for the holder's
    lease to run out, when that is within `timeout`; else the timeout passes and it returns False."""

    __slots__ = ("_client", "key", "ttl", "_lease", "_token")

    def __init__(self, client, name, ttl):
        self._client, self.key, self.ttl = client, "/locks/" + _key(name), ttl
        self._lease, self._token = None, None

    def acquire(self, timeout=10):
        if self._try():
            return True
        if not timeout:
            return False
        meta = self._client.get(self.key)[1]
        left = self._client._call("lease_info", meta.lease_id)[1] if meta and meta.lease_id else None
        # Why this wait: only the holder's lease running out can free the lock while this call runs
        free = left is not None and left < timeout
        try:
            self._client._call("watch_once", self.key, False, None, left + 1 if free else timeout)
        except WatchTimedOut:
            pass
        return free and self._try()

    def _try(self):
        """Take the lock now, on a lease granted now. Why not one granted before a wait: it could run out while
        waiting, and the lock would be taken on a lease that is already gone."""
        lease = self._client.lease(self.ttl)
        token = f"{self.key}#{lease.id}".encode("utf-8")
        won = self._client.put_if_not_exists(self.key, token, lease)
        if won:
            self._lease, self._token = lease, token
        else:
            lease.revoke()
        return won

    def release(self):
        """True if this holder still had the lock; never takes it from a new holder."""
        if self._token is None:
            return False
        held, _ = self._client.transaction([self._client.transactions.value(self.key) == self._token],
                                           [self._client.transactions.delete(self.key)], [])
        self._token = None
        return held

    def refresh(self):
        if self._lease is None:
            raise LockNotAcquiredError("refresh a lock that is held")
        return self._lease.refresh()

    def is_acquired(self):
        return self._token is not None and self._client.get(self.key)[0] == self._token

    def __enter__(self):
        # Why raising: the library goes on without the lock here, which would hide the race the reader is guarding
        if not self.acquire():
            raise LockNotAcquiredError(f"{self.key} is held by someone else")
        return self

    def __exit__(self, *exc):
        self.release()
        return False


class Election:
    """One candidate in an election: the leader is whoever made the election's key first, for as long as its lease
    lives. Call `refresh` (keep the lease alive) more often than every `ttl` seconds."""

    __slots__ = ("_client", "_key", "ttl", "_lease")

    def __init__(self, client, name, ttl):
        self._client, self._key, self.ttl = client, "/elections/" + _key(name), ttl
        self._lease = None

    def campaign(self, value):
        """True if this candidate is now the leader. It does not wait to become one: ask again later."""
        lease = self._client.lease(self.ttl)
        if self._client.put_if_not_exists(self._key, value, lease):
            self._lease = lease
            return True
        lease.revoke()
        return False

    def leader(self):
        """The leader's value, or None when there is none."""
        return self._client.get(self._key)[0]

    def is_leader(self):
        if self._lease is None:
            return False
        meta = self._client.get(self._key)[1]
        return meta is not None and meta.lease_id == self._lease.id

    def refresh(self):
        if self._lease is None:
            raise LockNotAcquiredError("only a candidate that won keeps a lease alive")
        return self._lease.refresh()

    def resign(self):
        if self._lease is not None:
            self._lease.revoke()
            self._lease = None


class WatchEvent:
    __slots__ = ("key", "value", "mod_revision", "version")

    def __init__(self, key, value, revision, version):
        self.key, self.value, self.mod_revision, self.version = key.encode("utf-8"), value, revision, version


class PutEvent(WatchEvent):
    __slots__ = ()


class DeleteEvent(WatchEvent):
    __slots__ = ()


class CoordinationClient:
    __slots__ = ("_call",)
    transactions = Transactions()

    def __init__(self, call):
        self._call = call

    def put(self, key, value, lease=None):
        return PutResponse(self._call("put", _key(key), _value(value), _lease_id(lease)))

    def get(self, key):
        """(value, metadata), or (None, None) when there is no such key."""
        row = self._call("get", _key(key))
        return (None, None) if row is None else _pair(row)

    def get_prefix(self, key_prefix):
        return [_pair(row) for row in self._call("get_prefix", _key(key_prefix))]

    def delete(self, key):
        return self._call("delete", _key(key), False)[0] == 1

    def delete_prefix(self, prefix):
        return DeleteResponse(*self._call("delete", _key(prefix), True))

    def transaction(self, compare, success=None, failure=None):
        """(succeeded, replies): all of `compare` is tested and one list of operations runs, in one step."""
        tests = []
        for c in compare:
            if not isinstance(c, Compare) or c.test is None:
                raise InvalidArgumentError('compare holds tests such as client.transactions.version("k") == 1')
            tests.append(c.test)
        branches = []
        for ops in (success, failure):
            if any(not isinstance(o, Op) for o in ops or ()):
                raise InvalidArgumentError("success and failure hold client.transactions.put, get or delete")
            branches.append([o.spec for o in ops or ()])
        passed, replies = self._call("txn", tests, *branches)
        return passed, [[_pair(row) for row in r] if isinstance(r, list) else r for r in replies]

    def put_if_not_exists(self, key, value, lease=None):
        return self.transaction([self.transactions.version(key) == 0],
                                [self.transactions.put(key, value, lease)])[0]

    def replace(self, key, initial_value, new_value):
        """Compare-and-set on the value: True if it was `initial_value` and is now `new_value`."""
        return self.transaction([self.transactions.value(key) == initial_value],
                                [self.transactions.put(key, new_value)])[0]

    def lease(self, ttl):
        return Lease(self._call, self._call("lease_grant", ttl), ttl)

    def lock(self, name, ttl=60):
        return Lock(self, name, ttl)

    def election(self, name, ttl=60):
        return Election(self, name, ttl)

    def watch_once(self, key, timeout=None, start_revision=None):
        return self._watch(_key(key), False, start_revision, timeout)

    def watch_prefix_once(self, key_prefix, timeout=None, start_revision=None):
        return self._watch(_key(key_prefix), True, start_revision, timeout)

    def _watch(self, key, prefix, start, timeout):
        kind, k, value, revision, version = self._call("watch_once", key, prefix, start, timeout)
        return (PutEvent if kind == "put" else DeleteEvent)(k, value, revision, version)

    def watch(self, key, **options):
        raise InvalidArgumentError("a watch that keeps running is not simulated: poll with get, or use "
                                   "watch_once(key, start_revision=...)")

    add_watch_callback = watch


def make_coordination_client(world):
    return factory(world, "coordination-service", "coordination", CoordinationClient)
