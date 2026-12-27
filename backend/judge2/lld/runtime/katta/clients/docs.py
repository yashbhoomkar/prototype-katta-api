"""`docs(name)`: the reader's MongoDB collection, shaped like pymongo's Collection (24-FORMATS.md section 4.3).

Why the client encodes values and checks arguments: pymongo does both before sending (bson's InvalidDocument,
TypeError for a filter that is not a dict, ValueError for an update without `$` operators) and adds `_id` to the
reader's own dict on insert; the part receives only encoded values. The cursor is lazy like pymongo's: `.sort()`,
`.limit()` and `.skip()` change it until the first document is read, then it runs once.
"""

import itertools

from ..errors import ConfigurationError, InvalidOperation, OperationFailure, PyMongoError
from ..parts.docs_bson import encode, make_object_id_class

# Why named refusals: real Collection methods outside the subset (24 section 4.2 "Refused first") must say "not
# available here" instead of AttributeError, which reads as a typo. Code 115 is the server's CommandNotSupported.
_REFUSED = {"watch": "change streams", "drop_index": "dropping an index"}

# Why: pymongo's own message for a filter that is not a mapping
_FILTER_TYPE = "filter must be an instance of dict, bson.son.SON, or any other type that inherits from collections.Mapping"


class ReturnDocument:
    """pymongo.ReturnDocument: which version find_one_and_update returns (BEFORE is False, AFTER is True)."""

    BEFORE = False
    AFTER = True


class _ReadMode(tuple):
    """One of pymongo's read preference objects; only its mode name matters here.

    Why a tuple with nothing added: the five objects below live as long as the process and every world shares them. A
    reader may set attributes of any instance (sandbox/owned.py), so these must have none that can be set."""

    __slots__ = ()

    def __new__(cls, mode):
        return tuple.__new__(cls, (mode,))

    # Why pymongo's attribute name: `mongos_mode` is the string the server is sent. Why no setter: see above
    @property
    def mongos_mode(self):
        return self[0]


class ReadPreference:
    """pymongo.ReadPreference: which server of a replica set answers a read. Writes always go to the primary."""

    PRIMARY = _ReadMode("primary")
    PRIMARY_PREFERRED = _ReadMode("primaryPreferred")
    SECONDARY = _ReadMode("secondary")
    SECONDARY_PREFERRED = _ReadMode("secondaryPreferred")
    NEAREST = _ReadMode("nearest")


# Why: the mode names `docs(name, readPreference=...)` takes, as MongoClient does
_PREFERENCES = ("primary", "primaryPreferred", "secondary", "secondaryPreferred", "nearest")


# Why pymongo's values: `ASCENDING` and `DESCENDING` are 1 and -1, the numbers the server understands.
ASCENDING = 1
DESCENDING = -1


# Why: pymongo accepts None for 'every document' and refuses anything that is not a mapping
def _filter(value, enc):
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise TypeError(_FILTER_TYPE)
    return enc(value)


def _update_doc(value, enc):
    """pymongo's checks on an update document: a dict, not empty, every key a `$` operator."""
    if not isinstance(value, dict):
        raise TypeError("update must be an instance of dict, bson.son.SON, or any other type that inherits from collections.Mapping")
    if not value:
        raise ValueError("update cannot be empty")
    if not next(iter(value)).startswith("$"):
        raise ValueError("update only works with $ operators")
    return enc(value)


def _sort_spec(key_or_list, direction=None):
    """[(field, 1|-1)] from pymongo's two spellings: `sort("f", -1)` and `sort([("f", -1), ...])`."""
    if isinstance(key_or_list, str):
        pairs = [(key_or_list, ASCENDING if direction is None else direction)]
    elif isinstance(key_or_list, (list, tuple)):
        pairs = [(p, ASCENDING) if isinstance(p, str) else tuple(p) for p in key_or_list]
    elif isinstance(key_or_list, dict):
        pairs = list(key_or_list.items())
    else:
        raise TypeError("if no direction is specified, key_or_list must be an instance of list")
    for p in pairs:
        if len(p) != 2 or not isinstance(p[0], str) or p[1] not in (1, -1) or type(p[1]) is bool:
            raise ValueError("bad sort specification")
    return [tuple(p) for p in pairs]


def _projection(value):
    """pymongo accepts a list of field names as an inclusion projection."""
    if value is None:
        return None
    if isinstance(value, (list, tuple)):
        return {f: 1 for f in value}
    if not isinstance(value, dict):
        raise TypeError("projection must be an instance of dict, a list of field names")
    return dict(value)


# ---- results: pymongo's result classes -----------------------------------------------------------------------------

class InsertOneResult:
    """pymongo's InsertOneResult."""

    __slots__ = ("inserted_id", "acknowledged")

    # Why acknowledged is always True: the simulated server always acknowledges (write concern 1).
    def __init__(self, inserted_id):
        self.inserted_id = inserted_id
        self.acknowledged = True


class InsertManyResult:
    """pymongo's InsertManyResult."""

    __slots__ = ("inserted_ids", "acknowledged")

    # Why: same shape as pymongo; the ids are in document order
    def __init__(self, inserted_ids):
        self.inserted_ids = inserted_ids
        self.acknowledged = True


class UpdateResult:
    """pymongo's UpdateResult: matched, modified (really changed) and the upserted id or None."""

    __slots__ = ("matched_count", "modified_count", "upserted_id", "acknowledged")

    # Why from the part's counts: the part knows what really changed (setting a field to its value is not a change).
    def __init__(self, reply):
        self.matched_count = reply["matched"]
        self.modified_count = reply["modified"]
        self.upserted_id = reply["upserted_id"]
        self.acknowledged = True

    # Why: pymongo's raw_result is the server's reply, which some code logs
    @property
    def raw_result(self):
        out = {"n": self.matched_count + (1 if self.upserted_id is not None else 0), "nModified": self.modified_count,
               "ok": 1.0, "updatedExisting": self.matched_count > 0}
        if self.upserted_id is not None:
            out["upserted"] = self.upserted_id
        return out


class DeleteResult:
    """pymongo's DeleteResult."""

    __slots__ = ("deleted_count", "acknowledged")

    # Why: the count is the part's
    def __init__(self, n):
        self.deleted_count = n
        self.acknowledged = True


# ---- sessions and transactions ---------------------------------------------------------------------------------------

class _Transaction:
    """What start_transaction() gives back: the `with` block commits, or aborts when it raises."""

    __slots__ = ("_session",)

    def __init__(self, session):
        self._session = session

    def __enter__(self):
        return self

    def __exit__(self, kind, error, trace):
        if self._session.in_transaction:
            if kind is None:
                self._session.commit_transaction()
            else:
                self._session.abort_transaction()
        return False


class ClientSession:
    """pymongo's ClientSession. Why nothing is sent until an operation runs: the driver does the same."""

    __slots__ = ("_next", "_state", "_number", "_parts", "_wait", "_ended")

    def __init__(self, numbers):
        self._next = numbers
        self._state, self._number, self._parts, self._wait, self._ended = "none", 0, {}, False, False

    @property
    def in_transaction(self):
        return self._state == "in"

    def start_transaction(self, read_concern=None, write_concern=None, read_preference=None, max_commit_time_ms=None):
        if self._state == "in":
            raise InvalidOperation("Transaction already in progress")
        self._state, self._number, self._parts = "in", self._next(), {}
        return _Transaction(self)

    # Why pymongo's rules: a commit may be asked twice, an abort may not
    def commit_transaction(self):
        if self._state == "none":
            raise InvalidOperation("No transaction started")
        if self._state == "aborted":
            raise InvalidOperation("Cannot call commitTransaction after calling abortTransaction")
        self._state = "committed"
        # Why sent every time: after a commit that failed (AutoReconnect) the retry must reach the server; a part that
        # has committed already answers a repeat with nothing to do
        for run in self._parts.values():
            run("txn.commit", {"txn": self._number})

    def abort_transaction(self):
        if self._state == "none":
            raise InvalidOperation("No transaction started")
        if self._state == "committed":
            raise InvalidOperation("Cannot call abortTransaction after calling commitTransaction")
        if self._state == "aborted":
            raise InvalidOperation("Cannot call abortTransaction twice")
        self._state = "aborted"
        for run in self._parts.values():
            run("txn.abort", {"txn": self._number})

    # Why a limit of tries and not 120 seconds: simulated time does not pass while the callback fails
    def with_transaction(self, callback, read_concern=None, write_concern=None, read_preference=None,
                         max_commit_time_ms=None):
        for attempt in range(1, 101):
            self.start_transaction()
            # Why: a retry loop waits for the other transaction rather than spinning on its lock
            self._wait = True
            try:
                result = callback(self)
                if self.in_transaction:
                    self.commit_transaction()
                return result
            except Exception as error:
                if self.in_transaction:
                    self.abort_transaction()
                if not (isinstance(error, PyMongoError) and error.has_error_label("TransientTransactionError")) \
                        or attempt == 100:
                    raise
            finally:
                self._wait = False

    def end_session(self):
        if self._state == "in":
            self.abort_transaction()
        self._ended = True

    def __enter__(self):
        return self

    def __exit__(self, kind, error, trace):
        self.end_session()
        return False


class MongoClient:
    """The client behind `docs(name)`: `db.client.start_session()`."""

    __slots__ = ("_numbers",)

    def __init__(self, numbers):
        self._numbers = numbers

    def start_session(self, causal_consistency=None, default_transaction_options=None, snapshot=False):
        return ClientSession(self._numbers)


# ---- the request classes of bulk_write -------------------------------------------------------------------------------

class _Request:
    __slots__ = ("_kind", "_args")

    def __init__(self, kind, args):
        self._kind, self._args = kind, args


class InsertOne(_Request):
    def __init__(self, document):
        super().__init__("insert_one", {"document": document})


class UpdateOne(_Request):
    def __init__(self, filter, update, upsert=False, array_filters=None):
        super().__init__("update_one", {"filter": filter, "update": update, "upsert": upsert,
                                        "array_filters": array_filters})


class UpdateMany(_Request):
    def __init__(self, filter, update, upsert=False, array_filters=None):
        super().__init__("update_many", {"filter": filter, "update": update, "upsert": upsert,
                                         "array_filters": array_filters})


class ReplaceOne(_Request):
    def __init__(self, filter, replacement, upsert=False):
        super().__init__("replace_one", {"filter": filter, "replacement": replacement, "upsert": upsert})


class DeleteOne(_Request):
    def __init__(self, filter):
        super().__init__("delete_one", {"filter": filter})


class DeleteMany(_Request):
    def __init__(self, filter):
        super().__init__("delete_many", {"filter": filter})


class BulkWriteResult:
    """pymongo's BulkWriteResult."""

    __slots__ = ("inserted_count", "matched_count", "modified_count", "deleted_count", "upserted_count",
                 "acknowledged")

    def __init__(self, reply):
        self.inserted_count = reply["inserted"]
        self.matched_count = reply["matched"]
        self.modified_count = reply["modified"]
        self.deleted_count = reply["deleted"]
        self.upserted_count = reply["upserted"]
        self.acknowledged = True


# Why: a replacement is a whole document; a "$" key means an update was meant
def _replacement(value, enc):
    if not isinstance(value, dict):
        raise TypeError("replacement must be an instance of dict, bson.son.SON, or any other type that inherits from collections.Mapping")
    if value and str(next(iter(value))).startswith("$"):
        raise ValueError("replacement can not include $ operators")
    return enc(value)


class Cursor:
    """pymongo's Cursor: options until the first read, then one request to the part and iteration over the batch.

    Why one request for the whole result (pymongo fetches in batches of 101 and more): the trace then shows one hop
    per find, which is what the meter prices; the batch size is a driver detail the reader never sees.
    """

    __slots__ = ("_run", "_kw", "_docs", "_pos")

    # Why the options live in a dict: they are sent as they are when the cursor runs.
    def __init__(self, run, kw):
        self._run = run
        self._kw = kw
        self._docs = None
        self._pos = 0

    # Why: pymongo refuses to change a cursor once it has returned documents
    def _option(self):
        if self._docs is not None:
            raise InvalidOperation("cannot set options after executing query")

    # Why: pymongo's chaining: each option returns the cursor
    def sort(self, key_or_list, direction=None):
        self._option()
        self._kw["sort"] = _sort_spec(key_or_list, direction)
        return self

    # Why: 0 means no limit, as in pymongo
    def limit(self, limit):
        self._option()
        if type(limit) is not int:
            raise TypeError("limit must be an integer")
        self._kw["limit"] = abs(limit)  # Why abs: pymongo reads a negative limit as "this many, one batch"
        return self

    # Why: pymongo refuses a negative skip in the client
    def skip(self, skip):
        self._option()
        if type(skip) is not int:
            raise TypeError("skip must be an integer")
        if skip < 0:
            raise ValueError("skip must be >= 0")
        self._kw["skip"] = skip
        return self

    # Why: a server-side time limit; the part raises ExecutionTimeout when the query takes longer
    def max_time_ms(self, max_time_ms):
        self._option()
        if max_time_ms is not None and type(max_time_ms) is not int:
            raise TypeError("max_time_ms must be an integer or None")
        # Why refused here: pymongo checks the value client-side; a negative limit never reaches the server.
        if max_time_ms is not None and max_time_ms < 0:
            raise ValueError("max_time_ms must be greater than or equal to 0")
        self._kw["max_time_ms"] = max_time_ms
        return self

    # Why: pymongo's rewind lets the same query run again
    def rewind(self):
        self._docs = None
        self._pos = 0
        return self

    # Why: the cursor runs once, on the first read
    def _fetch(self):
        if self._docs is None:
            self._docs = self._run("find", self._kw)
        return self._docs

    # Why: a cursor is its own iterator, as in pymongo
    def __iter__(self):
        return self

    # Why: documents in result order; StopIteration at the end
    def __next__(self):
        docs = self._fetch()
        if self._pos >= len(docs):
            raise StopIteration
        doc = docs[self._pos]
        self._pos += 1
        return doc

    # Why: pymongo's Cursor.next() is the same as next(cursor)
    def next(self):
        return self.__next__()

    # Why: pymongo 4.9's to_list, the short way to read a whole result
    def to_list(self, length=None):
        docs = self._fetch()
        end = len(docs) if length is None else min(len(docs), self._pos + length)
        out = docs[self._pos:end]
        self._pos = end
        return out


class Collection:
    """pymongo's Collection. `name` is the collection, `database` the part that holds it."""

    __slots__ = ("_bind", "_run", "_enc", "_make_id", "name", "full_name", "_database")

    # Why closures only: nothing reachable from the object leads to the part or the world. Why `bind`: with_options
    # gives the same collection with another read preference
    def __init__(self, bind, enc, make_id, database, name, preference=None, owner=None):
        self._database = owner
        self._bind = bind
        self._run = bind(preference)
        self._enc = enc
        self._make_id = make_id
        self.name = name
        self.full_name = f"{database}.{name}"

    # Why pymongo's check: with_options takes a ReadPreference object, not its name
    def with_options(self, read_preference=None):
        if read_preference is None:
            return self
        if not isinstance(read_preference, _ReadMode):
            raise TypeError(f"{read_preference!r} is not valid for read_preference. See pymongo.read_preferences for "
                            "valid options.")
        database = self.full_name[:-len(self.name) - 1]
        return Collection(self._bind, self._enc, self._make_id, database, self.name, read_preference.mongos_mode,
                          self._database)

    # Why a method for names that do not exist: refused pymongo methods must say "not available here".
    def __getattr__(self, name):
        what = _REFUSED.get(name)
        if what is not None:
            # Why: raised on call, so hasattr() stays true as with pymongo, and the error appears where it was used
            def refused(*args, **kwargs):
                raise OperationFailure(f"{name}() is not available in the simulated document database: {what} is "
                                       "outside the subset", code=115)
            return refused
        raise AttributeError(f"the simulated collection has no method {name!r}")

    def _new_doc(self, document):
        """pymongo's insert preparation: a dict, given an `_id` in the reader's own dict when it has none."""
        if not isinstance(document, dict):
            raise TypeError("document must be an instance of dict, bson.son.SON, bson.raw_bson.RawBSONDocument, or a "
                            "type that inherits from collections.MutableMapping")
        if "_id" not in document:
            document["_id"] = self._make_id()
        encoded = self._enc(document)
        # Why `_id` first: the server stores `_id` as the first field, and a find returns it first.
        return {"_id": encoded["_id"], **{k: v for k, v in encoded.items() if k != "_id"}}

    @property
    def database(self):
        return self._database()

    # Why one door for every operation: an operation inside a transaction says so, and the session learns which
    #   databases it must commit
    def _call(self, op, kw, session, run=None):
        run = run or self._run
        if session is not None:
            if not isinstance(session, ClientSession):
                raise ValueError("'session' argument must be a ClientSession or None.")
            if session._ended:
                raise InvalidOperation("Cannot use ended session")
            if session.in_transaction:
                session._parts.setdefault(self.full_name[:-len(self.name) - 1], self._run)
                kw["txn"], kw["txn_wait"] = session._number, session._wait
        return run(op, kw)

    def _filtered(self, filter, **more):
        return {"filter": _filter(filter, self._enc), **more}

    # Why: pymongo's insert_one: one document, its _id set in the reader's dict
    def insert_one(self, document, session=None):
        return InsertOneResult(self._call("insert_one", {"document": self._new_doc(document)}, session))

    # Why: pymongo's insert_many: a non-empty list, each given an _id
    def insert_many(self, documents, ordered=True, session=None):
        if isinstance(documents, dict) or not hasattr(documents, "__iter__"):
            raise TypeError("documents must be a non-empty list")
        docs = [self._new_doc(d) for d in documents]
        if not docs:
            raise TypeError("documents must be a non-empty list")
        return InsertManyResult(self._call("insert_many", {"documents": docs, "ordered": bool(ordered)}, session))

    # Why: pymongo's find: options may be given here or chained on the cursor
    def find(self, filter=None, projection=None, skip=0, limit=0, sort=None, max_time_ms=None, session=None):
        kw = {"filter": _filter(filter, self._enc), "projection": _projection(projection)}
        cur = Cursor(lambda op, args: self._call(op, args, session), kw)
        if skip:
            cur.skip(skip)
        if limit:
            cur.limit(limit)
        if sort is not None:
            cur.sort(sort)
        if max_time_ms is not None:
            cur.max_time_ms(max_time_ms)
        return cur

    # Why: pymongo's find_one, a find with limit 1 that returns the document or None
    def find_one(self, filter=None, *args, **kwargs):
        # Why a non-dict filter means `_id`: pymongo's find_one(oid) is find_one({"_id": oid}).
        if filter is not None and not isinstance(filter, dict):
            filter = {"_id": filter}
        for doc in self.find(filter, *args, **kwargs).limit(1):
            return doc
        return None

    # Why: pymongo's count_documents: the filter is required, skip and limit optional
    def count_documents(self, filter, skip=0, limit=0, session=None):
        return self._call("count_documents", self._filtered(filter, skip=skip, limit=limit), session)

    # Why the same operation with no filter: the server reads the count it keeps, which here is exact
    def estimated_document_count(self):
        return self._call("count_documents", {"filter": {}, "skip": 0, "limit": 0}, None)

    # Why: update_one and update_many share their checks and the result class
    def _update_args(self, filter, update, upsert, array_filters):
        kw = self._filtered(filter, update=_update_doc(update, self._enc), upsert=bool(upsert), make_id=self._make_id)
        if array_filters is not None:
            kw["array_filters"] = self._enc(array_filters)
        return kw

    # Why: pymongo's update_one
    def update_one(self, filter, update, upsert=False, array_filters=None, session=None):
        return UpdateResult(self._call("update_one", self._update_args(filter, update, upsert, array_filters), session))

    # Why: pymongo's update_many
    def update_many(self, filter, update, upsert=False, array_filters=None, session=None):
        return UpdateResult(self._call("update_many", self._update_args(filter, update, upsert, array_filters), session))

    def replace_one(self, filter, replacement, upsert=False, session=None):
        kw = self._filtered(filter, replacement=_replacement(replacement, self._enc), upsert=bool(upsert),
                            make_id=self._make_id)
        return UpdateResult(self._call("replace_one", kw, session))

    # Why: the options the find_one_and_ calls share
    def _one_args(self, filter, projection, sort, **more):
        kw = self._filtered(filter, projection=_projection(projection), **more)
        if sort is not None:
            kw["sort"] = _sort_spec(sort)
        return kw

    # Why: pymongo's atomic claim: BEFORE (default) or AFTER version, optional sort and upsert
    def find_one_and_update(self, filter, update, projection=None, sort=None, upsert=False,
                            return_document=ReturnDocument.BEFORE, array_filters=None, session=None):
        kw = self._one_args(filter, projection, sort, update=_update_doc(update, self._enc), upsert=bool(upsert),
                            return_after=bool(return_document), make_id=self._make_id)
        if array_filters is not None:
            kw["array_filters"] = self._enc(array_filters)
        return self._call("find_one_and_update", kw, session)

    def find_one_and_replace(self, filter, replacement, projection=None, sort=None, upsert=False,
                             return_document=ReturnDocument.BEFORE, session=None):
        kw = self._one_args(filter, projection, sort, replacement=_replacement(replacement, self._enc),
                            upsert=bool(upsert), return_after=bool(return_document), make_id=self._make_id)
        return self._call("find_one_and_replace", kw, session)

    def find_one_and_delete(self, filter, projection=None, sort=None, session=None):
        return self._call("find_one_and_delete", self._one_args(filter, projection, sort), session)

    # Why: pymongo's delete_one
    def delete_one(self, filter, session=None):
        return DeleteResult(self._call("delete_one", self._filtered(filter), session))

    # Why: pymongo's delete_many
    def delete_many(self, filter, session=None):
        return DeleteResult(self._call("delete_many", self._filtered(filter), session))

    def distinct(self, key, filter=None, session=None):
        if not isinstance(key, str):
            raise TypeError("key must be an instance of str")
        return self._call("distinct", self._filtered(filter, key=key), session)

    # Why a list that can be iterated once or many times is enough: the reader loops over a CommandCursor
    def aggregate(self, pipeline, session=None):
        if not isinstance(pipeline, (list, tuple)):
            raise TypeError("pipeline must be a list")
        stages = [self._enc(stage) for stage in pipeline]
        return iter(self._call("aggregate", {"pipeline": stages}, session))

    def bulk_write(self, requests, ordered=True, session=None):
        if not isinstance(requests, (list, tuple)):
            raise TypeError("requests must be a list")
        operations = []
        for request in requests:
            if not isinstance(request, _Request):
                raise TypeError(f"{request!r} is not a valid request")
            args = request._args
            if request._kind == "insert_one":
                kw = {"document": self._new_doc(args["document"])}
            elif request._kind.startswith("delete"):
                kw = self._filtered(args["filter"])
            elif request._kind == "replace_one":
                kw = self._filtered(args["filter"], replacement=_replacement(args["replacement"], self._enc),
                                    upsert=bool(args["upsert"]), make_id=self._make_id)
            else:
                kw = self._update_args(args["filter"], args["update"], args["upsert"], args["array_filters"])
            operations.append((request._kind, kw))
        if not operations:
            raise InvalidOperation("No operations to execute")
        reply = self._call("bulk_write", {"operations": operations, "ordered": bool(ordered)}, session)
        return BulkWriteResult(reply)

    def drop(self, session=None):
        self._call("drop", {}, session)

    # Why: pymongo's create_index: a field or a list of (field, direction), unique and TTL options
    def create_index(self, keys, unique=False, name=None, expireAfterSeconds=None, session=None):
        kw = {"keys": _sort_spec(keys), "unique": bool(unique), "name": name}
        if expireAfterSeconds is not None:
            if type(expireAfterSeconds) is not int or expireAfterSeconds < 0:
                raise OperationFailure("TTL index 'expireAfterSeconds' option must be a non-negative number", code=67)
            kw["ttl"] = expireAfterSeconds
        return self._call("create_index", kw, session)


class Database:
    """pymongo's Database: `db["orders"]`, `db.orders` or `db.get_collection("orders")`."""

    __slots__ = ("_collection", "name", "client")

    # Why a factory: the database hands out collections of its own part only.
    def __init__(self, collection, name, client=None):
        self.client = client
        self._collection = collection
        self.name = name

    # Why: the collection names pymongo refuses are refused here too
    def get_collection(self, name):
        if not isinstance(name, str) or not name or "$" in name:
            raise TypeError("name must be an instance of str without '$'")
        return self._collection(name)

    # Why: `db['orders']`, pymongo's item form
    def __getitem__(self, name):
        return self.get_collection(name)

    # Why only for plain names: `db.orders` is pymongo's attribute form; underscores stay errors, as in pymongo.
    def __getattr__(self, name):
        if name.startswith("_"):
            raise AttributeError(name)
        return self.get_collection(name)


def make_docs_client(world):
    """The `docs` function of one world and its helpers (ObjectId, ReturnDocument, ReadPreference, ASCENDING, DESCENDING).

    `docs("orders")` is the collection called orders: the part whose file declares it, or the only document part
    when none declares it (MongoDB makes a collection on first write). `docs("orders_db")` names the part itself and
    gives a Database.
    """
    datetime_cls = world.sandbox.facade_attr("datetime", "datetime")
    object_id = make_object_id_class(world.clock, world.rand.stream("bson:objectid"))
    parts = world.parts_of_kind("document-database")
    # Why one counter for the world: two sessions must never share a transaction number
    numbers = itertools.count(1)
    client = MongoClient(lambda: next(numbers))

    # Why built once: the declared collections never change during a world, so a name resolves with one lookup.
    owners = {}
    for part_name, part in parts:
        for cname in part.collections:
            owners.setdefault(cname, []).append(part_name)

    # Why: values are encoded with the reader's own datetime class, so a date read back is the reader's type
    def enc(value):
        return encode(value, datetime_cls)

    # Why: one collection object per call, bound to its part and name
    def collection_of(part_name, cname, wait_ms, preference):
        def bind(mode):
            # Why the part is fixed in the closure: a collection can only ever reach its own database.
            def run(op, kw):
                kw["collection"] = cname
                if wait_ms is not None:
                    kw["serverSelectionTimeoutMS"] = wait_ms
                # Why only reads, and only when stated: writes go to the primary, and a design that states nothing
                #   sends what it always sent
                if mode is not None and op in ("find", "count_documents"):
                    kw["read_preference"] = mode
                return world.call_part(part_name, op, (), kw)
            return run
        return Collection(bind, enc, object_id, part_name, cname, preference, lambda: database_of(part_name, wait_ms, preference))

    def database_of(part_name, wait_ms, preference):
        return Database(lambda cname: collection_of(part_name, cname, wait_ms, preference), part_name, client)

    # Why: a collection name, or a database (part) name for pymongo's db['collection'] form
    # Why serverSelectionTimeoutMS: pymongo's name for how long a call waits for a server before it gives up, so code
    # that must answer before its caller gives up can say so.
    def docs(name, serverSelectionTimeoutMS=None, readPreference=None):
        if not isinstance(name, str) or not name:
            raise TypeError("name must be an instance of str")
        wait_ms = serverSelectionTimeoutMS
        if wait_ms is not None:
            # Why pymongo's checks: a number of milliseconds, not below 0
            if type(wait_ms) not in (int, float):
                raise TypeError("serverSelectionTimeoutMS must be an int or a float")
            if not 0 <= wait_ms < float("inf"):
                raise ValueError("serverSelectionTimeoutMS must be 0 or more")
        # Why ValueError: MongoClient's own for a name it does not know
        if readPreference is not None and readPreference not in _PREFERENCES:
            raise ValueError(f"Not a valid read preference. Must be one of: {', '.join(_PREFERENCES)}")
        if any(p == name for p, _ in parts):
            return database_of(name, wait_ms, readPreference)
        found = owners.get(name)
        if found and len(found) > 1:
            raise ConfigurationError(f"collection {name!r} is declared in two document databases ({', '.join(found)}); "
                                     f"use docs(<database>)[{name!r}]")
        if found:
            return collection_of(found[0], name, wait_ms, readPreference)
        if len(parts) == 1:
            return collection_of(parts[0][0], name, wait_ms, readPreference)
        raise ConfigurationError(f"there is no document database with a collection called {name!r} on the canvas"
                                 if parts else f"there is no document database on the canvas for {name!r}")

    return docs, {"ObjectId": object_id, "ReturnDocument": ReturnDocument, "ReadPreference": ReadPreference,
                  "ASCENDING": ASCENDING, "DESCENDING": DESCENDING, "InsertOne": InsertOne, "UpdateOne": UpdateOne,
                  "UpdateMany": UpdateMany, "ReplaceOne": ReplaceOne, "DeleteOne": DeleteOne, "DeleteMany": DeleteMany}
