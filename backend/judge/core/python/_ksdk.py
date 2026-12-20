# _ksdk: the `katta` SDK that reader code imports (JUDGE.md section 4). Each function is a thin layer that forwards to the JavaScript engine (the "bridge"),
# so the in-memory parts, the counts and the stack live outside Python, where reader code cannot touch them (JUDGE.md 6.1).
# Harness code, loaded by _krt and never as a reader module.
import copy
import json
import sys
import weakref
import dataclasses
import annotationlib

# Set by _krt.init(): the JavaScript function that sends one message to the engine and returns its answer, and the
# function that runs a function the engine asked for ("result or run-this", JUDGE.md 6.1).
_bridge = None
_run_nested = None


class _Abort(BaseException):
    # Why a BaseException: the engine ends a step (too many SDK calls, a broken protocol, a limit) and the reader's own
    # `except Exception` must not be able to swallow that and carry on.
    pass


class Record(dict):
    # Why a dict subclass with attribute access: JUDGE.md 3.1 says every record allows both item.price and item["price"].
    # Why fields win over dict methods: a record with a field called `items` (an Order's items) must answer order.items
    # with the list, not with dict.items; the methods stay reachable for records that have no such field.
    __slots__ = ()

    # a field wins over a dict method of the same name (see above); names with an underscore are never fields, so the dict's own machinery stays out of reach
    def __getattribute__(self, name):
        if name[:1] != '_':
            try:
                return dict.__getitem__(self, name)
            except KeyError:
                pass
        return dict.__getattribute__(self, name)

    # assigning an attribute stores a field, so `row.status = "paid"` and `row["status"] = "paid"` are the same
    def __setattr__(self, name, value):
        if name[:1] == '_':
            raise AttributeError("records have no private attributes")
        dict.__setitem__(self, name, value)

    # deleting an attribute deletes the field, and a missing one is an AttributeError like on any object
    def __delattr__(self, name):
        try:
            dict.__delitem__(self, name)
        except KeyError:
            raise AttributeError(name) from None

    def __hash__(self):
        # Why by value: JUDGE.md 6 says the SDK's records hash by value, so a set of records iterates in the same order
        # in the browser and on the server (the default hash would depend on a memory address).
        return hash(json.dumps(self, sort_keys=True, default=str))

    # shows the record under its own class name (a table or contract type), and a plain one as a plain dict
    def __repr__(self):
        name = type(self).__name__
        body = dict.__repr__(self)
        return body if name == 'Record' else name + '(' + body + ')'


def _loads(text):
    # Why object_hook=Record: everything that comes back from the engine (store rows, results of call, cache values,
    # messages, results of external services) is a record, so item.price and item["price"] both work.
    return json.loads(text, object_hook=Record)


def _default(obj):
    # Why only dataclasses: JUDGE.md 4 says values cross as JSON-like data. A dataclass instance is the one convenient
    # exception (it is plain data); anything else (set, datetime, Decimal, a custom class) fails loudly instead of
    # being stored as something that would not survive a network.
    if dataclasses.is_dataclass(obj) and not isinstance(obj, type):
        return dataclasses.asdict(obj)
    raise TypeError(type(obj).__name__ + " is not JSON-like; use str, int, float, bool, None, list or dict")


def _dumps(obj):
    # allow_nan=False because NaN and Infinity are not JSON and JavaScript would turn them into null silently
    return json.dumps(obj, default=_default, allow_nan=False, separators=(',', ':'))


class UserError(Exception):
    # Why: an expected failure the tests can check for (JUDGE.md 4): raise UserError("payment_failed") and a test can
    # expect {"error": "payment_failed"}.
    def __init__(self, code, message=None):
        Exception.__init__(self, code)
        self.code = code
        self.message = message if message is not None else str(code)


class HTTPException(UserError):
    # Why a UserError with a status: a server written like a small FastAPI app raises HTTPException(404, "not_found"), and a test
    # still matches it with {"error": "not_found"} (JUDGE.md 4). The detail is the error code; the status is checked against the
    # problem's endpoint (JUDGE.md 5.3.1). It crosses call() like a UserError does, and a reader's `except UserError` catches it.
    def __init__(self, status_code, detail=None):
        # Why checked here: a status that is not a number would reach the verdict as nonsense; saying it in Python names the line
        if isinstance(status_code, bool) or not isinstance(status_code, int) or not 100 <= status_code <= 599:
            raise ValueError("status_code must be a whole number from 100 to 599")
        UserError.__init__(self, detail if detail is not None else str(status_code))
        self.status_code = status_code
        self.detail = self.code


class RemoteError(Exception):
    # Why: an exception raised inside another service reaches the caller as this, keeping the type and the frames, like
    # a 500 over a network; the reader's code cannot catch the callee's own exception class because it never crosses.
    def __init__(self, message, type_name='Exception', traceback=None):
        Exception.__init__(self, message)
        self.type_name = type_name
        self.remote_traceback = list(traceback or [])


# the exception classes below are the SDK's own: the engine names a failure by its class name and _error_from rebuilds it here, so reader code catches a real class (JUDGE.md 4)
class DuplicateKeyError(Exception):
    pass


class SchemaError(ValueError):
    pass


class ExternalError(Exception):
    pass


class ExternalTimeout(ExternalError):
    pass


class CallDepthError(RuntimeError):
    pass


class WiringError(Exception):
    pass


class KattaError(Exception):
    pass


class Unavailable(KattaError):
    # Why: a store or a cache that is down answers a real client library with an error, not with a value; the judge's `fail`
    # fault (JUDGE.md 5.3.1) raises this inside the reader's own code, so a retry or a fallback is really run. It is a plain
    # class made here by the harness, never by reader code; `except KattaError` catches it too.
    pass


class Timeout(KattaError):
    # Why: the same fault when the part does not answer in time; the judge also counts the wait against the request.
    pass


_ERRORS = {
    'DuplicateKeyError': DuplicateKeyError,
    'SchemaError': SchemaError,
    'ExternalError': ExternalError,
    'ExternalTimeout': ExternalTimeout,
    'CallDepthError': CallDepthError,
    'WiringError': WiringError,
    'AttributeError': AttributeError,
    'KattaError': KattaError,
    'Unavailable': Unavailable,
    'Timeout': Timeout,
    'ValueError': ValueError,  # Why: a bad argument the supervisor refuses (a cache ttl) is the reader's ValueError, as it would be in their own code
}


# turns the engine's error record into the exception to raise in the reader's code; an unknown class name falls back to KattaError
def _error_from(e):
    cls = e['cls']
    if cls == '_Abort':
        return _Abort()
    if cls == 'UserError':
        return UserError(e.get('code'), e.get('msg'))
    if cls == 'HTTPException':
        return HTTPException(e.get('status'), e.get('code'))
    if cls == 'RemoteError':
        return RemoteError(e.get('msg', ''), e.get('type', 'Exception'), e.get('traceback'))
    return _ERRORS.get(cls, KattaError)(e.get('msg', cls))


def _exchange(body):
    # Why a loop: JUDGE.md 6.1 "result or run-this". The engine answers either with a result, or with "run function f of
    # part X"; this code runs it, tells the engine what it returned, and the engine's next answer is the answer to the
    # original call. The engine therefore always knows which part is running.
    resp = _bridge(body)
    while True:
        r = _loads(resp)
        if 'run' in r:
            resp = _bridge(_run_nested(dict.__getitem__(r, 'run')))
            continue
        if 'e' in r:
            raise _error_from(r['e'])
        return r.get('r')


# one SDK operation: wrap it as a message, send it and return the engine's answer
def _send(op, a=None):
    return _exchange(_dumps({'t': 'sdk', 'op': op, 'a': a or {}}))


def _name(value, what):
    # Why a check here: a wrong type would reach the engine as a confusing message; saying it in Python names the line
    if not isinstance(value, str):
        raise TypeError(what + " must be a string, not " + type(value).__name__)
    return value


# a call to another part is a message to the engine, which checks the arrow and runs the callee (the "run this" answer of _exchange)
def call(service, fn, *args):
    return _send('call', {'svc': _name(service, 'the service'), 'fn': _name(fn, 'the function'), 'args': list(args)})


# a publish is a message to the engine, which checks the arrow and queues delivery
def publish(topic, msg):
    return _send('publish', {'topic': _name(topic, 'the topic'), 'msg': msg})


# ids come from the engine's seeded generator, so a run gives the same ids every time
def new_id():
    return _send('new_id')


# time comes from the engine's virtual clock, never from the host
def now():
    return _send('now')


def log(*args):
    # Why str() per argument and a cut: output is shown in visible tests only and the engine keeps at most 64 KB a run
    _send('log', {'text': ' '.join(str(a) for a in args)[:65536] + '\n'})


# ---- stores ----
# Why the objects below keep nothing on themselves: reader code can read any attribute that has no `__` in front, and
# write to anything it can read (`db('s')._tables['Orders'] = fake` would change the object every service copy shares, and
# the `_stores` cache below would keep it across restarts). So each SDK object has no attribute at all (`__slots__` with only the
# weak reference), its state lives in this table that only harness code can reach, and a name with an underscore is always
# an AttributeError. The methods are public API names; helpers are module functions, not methods.
_STATE = weakref.WeakKeyDictionary()


def _restore(floats, value):
    # Why remember the float fields: JSON has one number type, so 25.0 comes back from the engine as 25; a field
    # declared `float` is turned back into a float on the way out so reader code sees the type it declared.
    if not floats:
        return value
    if isinstance(value, list):
        for row in value:
            _restore(floats, row)
    elif isinstance(value, dict):
        for f in floats:
            v = dict.get(value, f)
            if type(v) is int:
                dict.__setitem__(value, f, float(v))
    return value


def _reader_line():
    # Why the nearest reader frame: the review hint for a full scan names the file and line of the find() call (JUDGE.md 5.6); the harness's own
    # frames are skipped, and the answer is plain data for the engine to check (it never trusts it)
    f = sys._getframe(1)
    while f is not None:
        name = f.f_code.co_filename
        if name.startswith('user/'):
            return [name[5:], f.f_lineno]
        f = f.f_back
    return None


def _table_do(table, op, *args):
    # Why a function and not a method: a method called _do would be an underscore attribute a reader could call
    store, _kind, name, floats, _ops = _STATE[table]
    msg = {'store': store, 'table': name, 'op': op, 'args': list(args)}
    # Why only find and find_one: they are the operations whose cost depends on an index, so they are the ones a hint can be about
    if op == 'find' or op == 'find_one':
        msg['at'] = _reader_line()
    return _restore(floats, _send('db', msg))


# the store family decides which operations a table has; this base answers any other with an AttributeError that lists the ones it does have
class _TableBase:
    __slots__ = ('__weakref__',)

    def __init__(self, store, kind, name, tdef, ops):
        # Why a tuple in _STATE: the table's name, kind and float fields are all it needs, and none is an attribute
        _STATE[self] = (store, kind, name, tuple(f['name'] for f in tdef['fields'] if f.get('type') == 'float'), ops)

    def __getattr__(self, op):
        # Why this message: JUDGE.md 3.2 says any other operation is an AttributeError naming the store kind
        store, kind, _name_, _floats, ops = _STATE[self]
        raise AttributeError(kind + " store '" + store + "' has no operation '" + op + "' (it has " + ', '.join(ops) + ")")


# the operations every store with tables has
class _BasicTable(_TableBase):
    __slots__ = ()

    def insert(self, row):
        return _table_do(self, 'insert', row)

    def get(self, key):
        return _table_do(self, 'get', key)

    def update(self, key, **fields):
        return _table_do(self, 'update', key, fields)

    def delete(self, key):
        return _table_do(self, 'delete', key)

    def find(self, **equals):
        return _table_do(self, 'find', equals)

    def find_one(self, **equals):
        return _table_do(self, 'find_one', equals)


# a transactional store also has update_if, the one conditional update (compare and set) the SDK offers
class _TransactionalTable(_BasicTable):
    __slots__ = ()

    def update_if(self, key, expect, **fields):
        return _table_do(self, 'update_if', key, expect, fields)


# a key-value store has only put, get and delete
class _KvTable(_TableBase):
    __slots__ = ()

    def put(self, row):
        return _table_do(self, 'put', row)

    def get(self, key):
        return _table_do(self, 'get', key)

    def delete(self, key):
        return _table_do(self, 'delete', key)


class _Transaction:
    # Why a context manager: `with db("x").transaction():` is all-or-nothing, and an exception inside must roll back
    # (JUDGE.md 5.3). The rollback happens in the engine's store, so nothing in Python can skip it.
    __slots__ = ('__weakref__',)

    def __init__(self, store):
        _STATE[self] = store

    def __enter__(self):
        _send('tx', {'store': _STATE[self], 'action': 'begin'})
        return self

    def __exit__(self, exc_type, exc, tb):
        _send('tx', {'store': _STATE[self], 'action': 'rollback' if exc_type is not None else 'commit'})
        return False


# which table class a store family gets, and below the operation names it lists in the AttributeError for a missing one
_TABLE_CLASSES = {'transactional': _TransactionalTable, 'basic': _BasicTable, 'kv': _KvTable}
_OPS = {
    'transactional': ('insert', 'get', 'update', 'delete', 'find', 'find_one', 'update_if', 'transaction'),
    'basic': ('insert', 'get', 'update', 'delete', 'find', 'find_one'),
    'kv': ('put', 'get', 'delete'),
}


# the object db("name") returns: its tables as attributes, and transaction() on a transactional store
class _Store:
    __slots__ = ('__weakref__',)

    def __init__(self, name, info):
        # Why the tables are built here once: db() caches the store, so a table proxy is made once per store and scenario
        cls = _TABLE_CLASSES[info['family']]
        tables = {t: cls(name, info['kind'], t, tdef, _OPS[info['family']]) for t, tdef in info['tables'].items()}
        _STATE[self] = (name, info['kind'], info['family'], tables)

    def __getattr__(self, name):
        store, kind, family, tables = _STATE[self]
        # Why underscore names are refused before the table lookup: nothing with an underscore is part of the SDK
        if name[:1] != '_':
            if name in tables:
                return tables[name]
            if name == 'transaction' and family == 'transactional':
                return lambda: _Transaction(store)
            if name[:1].isupper():
                raise AttributeError("store '" + store + "' has no table '" + name + "' (it has " + ', '.join(tables) + ")")
        raise AttributeError(kind + " store '" + store + "' has no operation '" + name + "'; operations belong to its tables: db('" + store + "')." + (next(iter(tables), 'Table')) + "." + name + "(...)")


# db() caches the store object per scenario, so one use is not one bridge message; _reset empties it
_stores = {}


# opens a store once per scenario and returns the cached object after that
def db(store):
    _name(store, 'the store')
    s = _stores.get(store)
    if s is None:
        s = _stores[store] = _Store(store, _send('db_open', {'store': store}))
    return s


# ---- caches, externals ----

# the object cache("name") returns; get, set and delete are messages to the engine, which owns the real cache
class _CacheProxy:
    # Why no attribute: see _STATE
    __slots__ = ('__weakref__',)

    def __init__(self, name):
        _STATE[self] = name

    def get(self, key):
        return _send('cache', {'name': _STATE[self], 'op': 'get', 'key': key})

    def set(self, key, value, ttl=None):
        return _send('cache', {'name': _STATE[self], 'op': 'set', 'key': key, 'value': value, 'ttl': ttl})

    def delete(self, key):
        return _send('cache', {'name': _STATE[self], 'op': 'delete', 'key': key})


# a new proxy per call is fine: it holds only the name
def cache(name):
    return _CacheProxy(_name(name, 'the cache'))


# the object external("name") returns; any public attribute is a function of the outside service, sent to the engine as a call
class _ExternalProxy:
    # Why no attribute: see _STATE
    __slots__ = ('__weakref__',)

    def __init__(self, name):
        _STATE[self] = name

    def __getattr__(self, fn):
        if fn[:1] == '_':
            raise AttributeError("an external service has no attribute '" + fn + "'")
        name = _STATE[self]

        def invoke(*args):
            return _send('external', {'name': name, 'fn': fn, 'args': list(args)})
        return invoke


# a proxy for an outside service, which the engine answers from the problem's mock
def external(name):
    return _ExternalProxy(_name(name, 'the external service'))


def _reset():
    # Why: stores are cached per scenario (db() is one bridge call per store, not one per use); a new scenario is a new
    # world, and a restart (_krt.unload) also starts the proxies anew so nothing built before it is reused after it
    _stores.clear()


# ---- declarations made by the reader's files at import time ----

class _Load:
    # Why: what a file declares while it loads (tables, handlers, a Cache line...) is collected here and handed to the
    # engine as the result of the load, so no declaration needs a bridge message of its own.
    def __init__(self):
        self.tables = []
        self.handlers = []
        self.caches = []
        self.topics = []
        self.schedules = []


# where the file now loading collects its declarations; None outside a load, so a Cache(...) made in a function declares nothing
class _State:
    current = None


_state = _State()


# the @on("topic") decorator: records the function as the topic's handler while the file loads, and returns it unchanged
def on(topic):
    _name(topic, 'the topic')

    def mark(fn):
        if _state.current is not None:
            _state.current.handlers.append({'topic': topic, 'fn': fn.__name__})
        return fn
    return mark


def _route(path):
    # Why a function that does nothing to the function it is given: the route is read from the file's source by the compile stage
    # (JUDGE.md 5.1), so the run only has to accept the decorator and hand the function back as it was
    _name(path, 'the route path')

    def mark(fn):
        return fn
    return mark


class _App:
    # Why no attribute at all (`__slots__ = ()`): `app` is one object every service copy shares, so a write such as `app.get = f`
    # must fail by itself, like on the other SDK objects (see the stores above)
    __slots__ = ()

    def get(self, path):
        return _route(path)

    def post(self, path):
        return _route(path)

    def put(self, path):
        return _route(path)

    def patch(self, path):
        return _route(path)

    def delete(self, path):
        return _route(path)


app = _App()


# a cache file declares its settings by making one Cache(...); a wrong setting is a ValueError in the reader's own code
class Cache:
    def __init__(self, ttl_seconds=None, eviction='lru', max_items=None):
        if ttl_seconds is not None and (isinstance(ttl_seconds, bool) or not isinstance(ttl_seconds, (int, float)) or ttl_seconds <= 0):
            raise ValueError("ttl_seconds must be a positive number or None")
        if eviction not in ('lru', 'lfu', 'fifo'):
            raise ValueError("eviction must be 'lru', 'lfu' or 'fifo'")
        if max_items is not None and (isinstance(max_items, bool) or not isinstance(max_items, int) or max_items <= 0):
            raise ValueError("max_items must be a positive whole number or None")
        self.ttl_seconds = ttl_seconds
        self.eviction = eviction
        self.max_items = max_items
        if _state.current is not None:
            _state.current.caches.append({'ttl_seconds': ttl_seconds, 'eviction': eviction, 'max_items': max_items})


# a topic file declares its delivery rule by making one Topic(...)
class Topic:
    def __init__(self, delivery='at_least_once', ordered_by=None):
        if delivery not in ('at_least_once', 'at_most_once', 'exactly_once'):
            raise ValueError("delivery must be 'at_least_once', 'at_most_once' or 'exactly_once'")
        if ordered_by is not None and not isinstance(ordered_by, str):
            raise ValueError("ordered_by must be a field name")
        self.delivery = delivery
        self.ordered_by = ordered_by
        if _state.current is not None:
            _state.current.topics.append({'delivery': delivery, 'ordered_by': ordered_by})


# a schedule file declares how often it runs and which function by making one Every(...): exactly one unit of time and a (service, function) pair
class Every:
    def __init__(self, seconds=None, minutes=None, hours=None, days=None, call=None):
        parts = [(seconds, 1), (minutes, 60), (hours, 3600), (days, 86400)]
        given = [(v, m) for v, m in parts if v is not None]
        if len(given) != 1 or isinstance(given[0][0], bool) or not isinstance(given[0][0], (int, float)) or given[0][0] <= 0:
            raise ValueError("Every needs exactly one of seconds, minutes, hours or days, a positive number")
        if not (isinstance(call, (tuple, list)) and len(call) == 2 and all(isinstance(c, str) for c in call)):
            raise ValueError('Every needs call=("service", "function")')
        self.every_seconds = given[0][0] * given[0][1]
        self.service, self.fn = call
        if _state.current is not None:
            _state.current.schedules.append({'every_seconds': self.every_seconds, 'service': call[0], 'fn': call[1]})


class _Field:
    # Why markers: `id: str = key()` says which field is the key, index or unique without any extra syntax.
    __slots__ = ('kind',)

    def __init__(self, kind):
        self.kind = kind


# marks the field that identifies a row; a table needs exactly one
def key():
    return _Field('key')


# marks a field the store keeps an index on, so find() on it is cheap (JUDGE.md 3.2)
def index():
    return _Field('index')


# marks a field whose value may not repeat across rows
def unique():
    return _Field('unique')


# tells "no default" from a default of None
_MISSING = object()


def _type_name(tp):
    # Why a name: the table's declared types are shown in messages and a float field is restored from JSON's number
    if isinstance(tp, type):
        return tp.__name__
    origin = getattr(tp, '__origin__', None)
    if isinstance(origin, type):
        return origin.__name__
    return getattr(tp, '__forward_arg__', None) or str(tp)


class Table(Record):
    # Why a Record subclass: JUDGE.md 3.2 says "a table is the reader's own class; insert takes a record or a dict with
    # its fields", so Orders(id=..., ...) builds a row that checks its fields.
    __slots__ = ()

    # runs when the reader defines a table: reads the fields, the one key and the indexes from the class body and reports them with the load's tables
    def __init_subclass__(cls, **kw):
        super().__init_subclass__(**kw)
        annotations = {}
        for base in reversed(cls.__mro__):
            if base is not Table and base is not Record and issubclass(base, Table):
                annotations.update(annotationlib.get_annotations(base, format=annotationlib.Format.FORWARDREF))
        fields, keys, indexes, uniques = [], [], [], []
        for name, tp in annotations.items():
            raw = _MISSING
            for base in cls.__mro__:
                if name in base.__dict__:
                    raw = base.__dict__[name]
                    break
            f = {'name': name, 'type': _type_name(tp), 'hasDefault': False, 'default': None}
            if isinstance(raw, _Field):
                {'key': keys, 'index': indexes, 'unique': uniques}[raw.kind].append(name)
            elif raw is not _MISSING:
                f['hasDefault'] = True
                f['default'] = raw
            fields.append(f)
        if len(keys) != 1:
            raise SchemaError("table " + cls.__name__ + " needs exactly one key() field, it has " + str(len(keys)))
        cls._katta_def = {'name': cls.__name__, 'fields': fields, 'key': keys[0], 'indexes': indexes, 'unique': uniques}
        if _state.current is not None:
            _state.current.tables.append(cls._katta_def)

    def __init__(self, *args, **kw):
        dict.__init__(self, *args, **kw)
        missing = []
        for f in type(self)._katta_def['fields']:
            if f['name'] not in self:
                if f['hasDefault']:
                    # Why a copy per row: a list/dict/set default stored as-is is one object shared by every row, so
                    # `row.tags.append(...)` on one row would change them all (and survive in the class). Defaults are plain values.
                    dict.__setitem__(self, f['name'], copy.deepcopy(f['default']))
                else:
                    missing.append(f['name'])
        if missing:
            raise TypeError(type(self).__name__ + " is missing " + ', '.join(missing))


# ---- the problem's record types (the `contract` module) ----

def _make_record_type(name, fields, registry=None):
    # Why generated classes: JUDGE.md 3.1 says "building one (Order(...)) checks the problem's required fields"; the
    # field list comes from the judge file, so the classes are made when a submission starts.
    # Why the declared types are kept: a record built from plain data (a call argument, or Order(items=[{...}])) turns
    # its fields into the declared record types too, so order.items[0] is an OrderItem and not a bare Record.
    # `registry` is the table of the problem's record types, read when a record is built (the types refer to each other).
    required = tuple(fields)
    declared = dict(fields)

    def __init__(self, *args, **kw):
        dict.__init__(self, *args, **kw)
        missing = [f for f in required if f not in self]
        if missing:
            raise TypeError(name + " is missing " + ', '.join(missing))
        if registry is not None:
            _convert_fields(self, declared, registry)
    return type(name, (Record,), {'__init__': __init__, '__slots__': (), '_katta_fields': required, '_katta_types': declared, '__module__': 'contract'})


def _convert_fields(rec, declared, types):
    # Why a new value per field: a list the reader passed in is the reader's own and is not changed behind its back
    for f, tstr in declared.items():
        v = dict.get(rec, f, _MISSING)
        if v is not _MISSING and isinstance(v, (dict, list)):
            dict.__setitem__(rec, f, _convert(v, tstr, types))


# the three spellings of "or None", so a field declared one way converts like the others
def _optional_inner(tstr):
    # the spellings of "or None": Optional[X], optional[X], X | None
    for pre in ('Optional[', 'optional['):
        if tstr.startswith(pre) and tstr.endswith(']'):
            return tstr[len(pre):-1].strip()
    if tstr.endswith('| None'):
        return tstr[:-6].strip()
    return None


def _convert(value, tstr, types):
    # Why: JUDGE.md 3.1 says the harness turns each contract argument into the problem's type (items arrives as a list
    # of OrderItem). It goes all the way down: list[...], optional types, and the fields of a record whose declared
    # types are records or lists of them. Unknown or builtin type names pass the value through.
    tstr = tstr.strip()
    inner = _optional_inner(tstr)
    if inner is not None:
        return value if value is None else _convert(value, inner, types)
    if tstr.startswith('list[') and tstr.endswith(']') and isinstance(value, list):
        inner = tstr[5:-1]
        return [_convert(v, inner, types) for v in value]
    cls = types.get(tstr)
    if cls is not None and isinstance(value, dict):
        if type(value) is cls:
            return value  # already built as this type, so its fields were converted when it was built
        rec = Record.__new__(cls)
        dict.__init__(rec, value)
        _convert_fields(rec, cls._katta_types, types)
        return rec
    return value
