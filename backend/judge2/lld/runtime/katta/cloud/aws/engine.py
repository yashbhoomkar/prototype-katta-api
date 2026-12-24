"""What every boto3 client of `katta.aws` is made from: the generated shape table (shapes.py), botocore's parameter
validation, modelled exceptions, paginators, waiters and the resource base.

Why one engine: a service then only says what each operation does; names, checks, errors and paging are the same code
for all of them, as in botocore.

A service module gives a `Service`:
    handlers  {method: fn(client, params) -> reply}   the operations the simulator answers (params already checked)
    refused   {method: why}                           run-time operations that cannot be modelled
    where     where management settings are made instead
    methods   {name: fn(client, ...)}                 boto3's extra client methods (upload_file, presigned URLs)
    prepare   fn(method, params)                      what boto3 does to a request before checking it (in place)
    resource  fn(client) -> the service resource      for boto3.resource(name)

Why closures and classes made per world: nothing kept on a client may lead to the world or a part.
"""

import base64
import datetime as _dt
import inspect
import json
from decimal import Decimal
from types import MappingProxyType, SimpleNamespace

from ... import errors as _katta
from ..common import management
from . import shapes
from .errors import ClientError, PaginationError, ParamValidationError, WaiterError

# Why botocore's words: the type names a ParamValidationError lists
_STR = ["<class 'str'>"]
_TYPES = {"s": ((str,), _STR), "i": ((int,), ["<class 'int'>"]),
          "f": ((float, Decimal, int), ["<class 'float'>", "<class 'decimal.Decimal'>", "<class 'int'>"]),
          "b": ((bool,), ["<class 'bool'>"])}
_BLOB = ["<class 'bytes'>", "<class 'bytearray'>", "file-like object"]
# Why kept across worlds: the parsed tables and signatures never change, and every test builds a new world
_PARSED, _SIGNATURES = {}, {}


def model(name):
    """The service's table from shapes.py, parsed once."""
    found = _PARSED.get(name)
    if found is None:
        found = _PARSED[name] = json.loads(shapes.SERVICES[name])
    return found


def _wrong(problems, name, value, valid):
    problems.append(f"Invalid type for parameter {name or 'input'}, value: {value}, type: {type(value)}, valid types: "
                    f"{', '.join(valid)}")


def _short(problems, name, what, value, low):
    problems.append(f"Invalid {what} for parameter {name}, value: {value}, valid min {what}: {low}")


def validate(table, at, value, name, problems):
    """botocore's ParamValidator over the compact table: every problem is collected, with its messages."""
    entry = table[at]
    kind = entry[0] if isinstance(entry, list) else entry
    low = entry[1] if isinstance(entry, list) and len(entry) == 2 and kind in "sifbtB" else None
    if kind in ("{", "u"):
        _, required, members = entry
        if not isinstance(value, dict):
            return _wrong(problems, name, value, ["<class 'dict'>"])
        where = name or "input"
        if kind == "u" and len(value) != 1:
            names = ", ".join(members)
            problems.append(f"Invalid number of parameters set for tagged union structure {where}. Can only set one of "
                            f"the following keys: {names}." if value else
                            f"Must set one of the following keys for tagged unionstructure {where}: {names}.")
        for member in required:
            if member not in value:
                problems.append(f'Missing required parameter in {where}: "{member}"')
        for key in value:
            if key not in members:
                problems.append(f'Unknown parameter in {where}: "{key}", must be one of: {", ".join(members)}')
        for key, item in value.items():
            if key in members:
                validate(table, members[key], item, f"{name}.{key}" if name else key, problems)
    elif kind == "d":
        return None   # Why: a document is free JSON; the service that reads it checks it
    elif kind == "l":
        if not isinstance(value, (list, tuple)):
            return _wrong(problems, name, value, ["<class 'list'>", "<class 'tuple'>"])
        if len(entry) > 2 and len(value) < entry[2]:
            _short(problems, name, "length", len(value), entry[2])
        for i, item in enumerate(value):
            validate(table, entry[1], item, f"{name}[{i}]", problems)
    elif kind == "m":
        if not isinstance(value, dict):
            return _wrong(problems, name, value, ["<class 'dict'>"])
        for key, item in value.items():
            if not isinstance(key, str):
                _wrong(problems, f"{name} (key: {key})", key, _STR)
            validate(table, entry[1], item, f"{name}.{key}", problems)
    elif kind == "B":
        if not isinstance(value, (bytes, bytearray, str)) and not hasattr(value, "read"):
            _wrong(problems, name, value, _BLOB)
    elif kind == "t":
        if not _is_time(value):
            _wrong(problems, name, value, ["<class 'datetime.datetime'>", "timestamp-string"])
    else:
        types, words = _TYPES[kind]
        if not isinstance(value, types):
            return _wrong(problems, name, value, words)
        if low is not None:
            size = len(value) if kind == "s" else value
            if size < low:
                _short(problems, name, "length" if kind == "s" else "value", size, low)


def _is_time(value):
    """A datetime, seconds since 1970, or ISO 8601 text, which is what botocore parses."""
    if isinstance(value, (_dt.date, int, float)):
        return True
    if not isinstance(value, str):
        return False
    try:
        _dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return False
    return True


# ---- paths ------------------------------------------------------------------------------------------------------------
def search(doc, expression):
    """The simple part of JMESPath that paginators, waiters and copied code use: a.b, a[0], a[-1], a[].b, x || y."""
    if "||" in expression:
        for piece in expression.split("||"):
            found = search(doc, piece.strip())
            if found:
                return found
        return None
    if any(c in expression for c in "?(){}*|&@"):
        raise ParamValidationError(f"the simulated client reads only simple paths (a.b[].c), not {expression!r}")
    many = False
    for piece in expression.split("."):
        key, _, index = piece.partition("[")
        if key:
            if many:
                doc = [d[key] for d in doc if isinstance(d, dict) and d.get(key) is not None]
            else:
                doc = doc.get(key) if isinstance(doc, dict) else None
        if not index:
            continue
        index = index[:-1]
        if not isinstance(doc, list):
            return None
        if index:
            at = int(index)
            doc = doc[at] if -len(doc) <= at < len(doc) else None
        else:
            if many:
                doc = [x for d in doc for x in (d if isinstance(d, list) else [d])]
            many = True
    return doc


# ---- clients ----------------------------------------------------------------------------------------------------------
class BaseClient:
    """A boto3 client. Subclassed once per service and world (`Service.client_class`)."""

    def __init__(self, meta):
        self.meta = meta

    def _error(self, code, message, status, operation):
        """One of the service's errors as the reader catches it."""
        response = {"Error": {"Code": code, "Message": message},
                    "ResponseMetadata": {"HTTPStatusCode": status, "RetryAttempts": 0}}
        return self._classes.get(code, ClientError)(response, operation)

    def close(self):
        pass

    # Why: `with closing(client)` and `with client:` both appear in copied code
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def _client_methods(spec, errors, sleep):
    """The methods that read the table. Why closures: the parsed table is shared by every world of the process, so no
    client may hold it for code to change."""
    pages, waiters, management_names = spec["pages"], spec["waiters"], spec["mgmt"]

    # Why: every management operation exists and says where the same thing is set here
    def _refuse(self, name, where, args, kwargs):
        return self._error("NotImplemented", f"{name} is a management operation: {where}", 501, management_names[name])

    def can_paginate(self, operation_name):
        return operation_name in pages

    def get_paginator(self, operation_name):
        if operation_name not in pages:
            raise errors.OperationNotPageableError(operation_name)
        return Paginator(getattr(self, operation_name), pages[operation_name])

    def get_waiter(self, waiter_name):
        config = waiters.get(waiter_name)
        if config is None:
            raise ValueError(f"Waiter does not exist: {waiter_name}")
        return Waiter(getattr(self, config[1]), config, sleep)

    return {"_refuse": _refuse, "can_paginate": can_paginate, "get_paginator": get_paginator, "get_waiter": get_waiter,
            "waiter_names": property(lambda self: sorted(waiters))}


def _exceptions(name, codes):
    """(`client.exceptions`, {code: class}): a class per modelled code, the ones katta.errors has where it has them."""
    classes, names = {}, {"ClientError": ClientError}
    for code, shape in codes.items():
        cls = getattr(_katta, shape, None)
        if not (isinstance(cls, type) and issubclass(cls, ClientError)):
            cls = type(shape, (ClientError,), {})
        classes[code] = names[shape] = cls

    def missing(self, attr):
        raise AttributeError(f"{type(self).__name__} object has no attribute {attr}. Valid exceptions are: "
                             f"{', '.join(sorted(n for n in names if n != 'ClientError'))}")

    return type(f"{name}Exceptions", (), {**names, "__getattr__": missing})(), classes


def _signature(service, method, members):
    """Why a real signature: help() and the coverage test read the parameter names, as boto3's docstrings list them."""
    found = _SIGNATURES.get((service, method))
    if found is None:
        make = inspect.Parameter
        found = _SIGNATURES[service, method] = inspect.Signature(
            [make("self", make.POSITIONAL_OR_KEYWORD),
             *(make(n, make.KEYWORD_ONLY, default=None) for n in members)])
    return found


def _checked(method, table, at, prepare, params):
    """The request as boto3 sends it, or ParamValidationError."""
    if prepare is not None:
        prepare(method, params)
    problems = []
    if at is not None:
        validate(table, at, params, "", problems)
    else:
        problems = [f'Unknown parameter in input: "{k}", must be one of: ' for k in params]
    if problems:
        raise ParamValidationError("\n".join(problems))
    return params


def _operation(service, method, wire, table, at, handler, prepare):
    """One client method: check the request as boto3 does, run it, give boto3's reply and errors."""
    def call(*args, **kwargs):
        client, rest = args[0], args[1:]
        if rest:
            raise TypeError(f"{method}() only accepts keyword arguments.")
        _checked(method, table, at, prepare, kwargs)
        try:
            reply = handler(client, kwargs)
        except ClientError as err:
            # Why made again: the class the client models, and boto3's operation name instead of the part's
            response = err.response
            code = response.get("Error", {}).get("Code")
            meta = {"RequestId": "KATTA", "HTTPHeaders": {}, **response.get("ResponseMetadata", {})}
            raise client._classes.get(code, ClientError)({**response, "ResponseMetadata": meta}, wire) from None
        meta = reply.get("ResponseMetadata") or {"HTTPStatusCode": 200, "RetryAttempts": 0}
        reply["ResponseMetadata"] = {"RequestId": "KATTA", "HTTPHeaders": {}, **meta}
        return reply

    call.__name__ = call.__qualname__ = method
    call.__signature__ = _signature(service, method, () if at is None else table[at][2])
    return call


class Service:
    """One AWS service in one world: its client class, built on first use."""

    def __init__(self, name, handlers, where, refused=None, methods=None, prepare=None, resource=None):
        self.name, self.resource = name, resource
        self._parts = (handlers, where, refused or {}, methods or {}, prepare)
        self._class = None

    def client_class(self, errors, sleep):
        """`errors`: the module's exception classes; `sleep`: the world's, for waiters."""
        if self._class is not None:
            return self._class
        handlers, where, refused, methods, prepare = self._parts
        name, spec = self.name, model(self.name)
        exceptions, classes = _exceptions(name.upper(), spec["errors"])
        cls = type(name.upper(), (BaseClient,), {"_classes": classes, "exceptions": exceptions,
                                                 **_client_methods(spec, errors, sleep)})
        for method, (wire, at) in spec["ops"].items():
            handler = handlers.get(method) or _unsupported(wire, refused[method], name)
            setattr(cls, method, _operation(name, method, wire, spec["shapes"], at, handler, prepare))

        # Why: presigned URLs check the request like a call, without sending it
        def _checked_params(self, method, params):
            return _checked(method, spec["shapes"], spec["ops"][method][1], prepare, params)

        cls._checked = _checked_params
        management(cls, " ".join(spec["mgmt"]), where)
        for method, fn in methods.items():
            setattr(cls, method, fn)
        self._class = cls
        return cls

    def meta(self, region, config, endpoint):
        """`client.meta`: what code reads about a client."""
        spec = model(self.name)
        names = {m: wire for m, (wire, _) in spec["ops"].items()}
        names.update(spec["mgmt"])
        return SimpleNamespace(region_name=region, config=config, partition="aws",
                               endpoint_url=endpoint or f"https://{self.name}.{region}.amazonaws.com",
                               service_model=SimpleNamespace(service_name=self.name, operation_names=sorted(names.values())),
                               method_to_api_mapping=names)


def _unsupported(wire, why, service):
    """A run-time operation the simulator cannot model: it says so instead of answering something made up."""
    def handler(client, params):
        raise client._error("NotImplemented", f"{wire} is not available in the simulated {service}: {why}", 501, wire)
    return handler


# ---- paginators -------------------------------------------------------------------------------------------------------
def _listed(value):
    return value if isinstance(value, list) else [] if value is None else [value]


class Paginator:
    """botocore's Paginator: the same operation again with the token of the page before."""

    def __init__(self, method, config):
        self._method = method
        # Why tuples: the config is the shared table's
        self._inputs, self._outputs = tuple(_listed(config[0])), tuple(_listed(config[1]))
        self._limit, self._results, self._more = config[2], tuple(_listed(config[3])), config[4]

    def paginate(self, **kwargs):
        settings = kwargs.pop("PaginationConfig", {})
        most = settings.get("MaxItems")
        size = settings.get("PageSize")
        if size is not None:
            if self._limit is None:
                raise PaginationError("PageSize parameter is not supported for the pagination interface for this "
                                      "operation.")
            kwargs[self._limit] = int(size)
        return PageIterator(self, kwargs, None if most is None else int(most), settings.get("StartingToken"))


class PageIterator:
    """The pages of one paginate() call; iterating asks for them one by one."""

    def __init__(self, paginator, params, most, start):
        self._p, self._params, self._most, self._start = paginator, params, most, start
        self.resume_token = None

    def __iter__(self):
        p, params = self._p, dict(self._params)
        skip, total, before = 0, 0, None
        if self._start is not None:
            try:
                token = json.loads(base64.b64decode(self._start))
                skip = token.pop("boto_truncate_amount", 0)
                params.update({k: v for k, v in token.items() if v is not None})
            except (ValueError, AttributeError, TypeError):
                raise ParamValidationError(f"Bad starting token: {self._start}") from None
        first = p._results[0]
        while True:
            page = p._method(**params)
            items = search(page, first)
            if skip:
                if isinstance(items, list):
                    del items[:skip]
            count = len(items) if isinstance(items, list) else 0
            if self._most is not None and total + count > self._most:
                keep = self._most - total
                del items[keep:]
                # Why the request's own tokens: resuming asks for this page again and skips what was handed out
                self._resume({k: params.get(k) for k in p._inputs}, keep + skip)
                yield page
                return
            yield page
            total, skip = total + count, 0
            if p._more is not None and not page.get(p._more):
                return
            token = [search(page, out) for out in p._outputs]
            if all(t in (None, "") for t in token):
                return
            if self._most is not None and total == self._most:
                self._resume(dict(zip(p._inputs, token)), None)
                return
            if token == before:
                raise PaginationError(f"The same next token was received twice: {token}")
            before = token
            params.update({k: v for k, v in zip(p._inputs, token) if v not in (None, "")})

    def _resume(self, token, skip):
        if skip:
            token["boto_truncate_amount"] = skip
        self.resume_token = base64.b64encode(json.dumps(token).encode()).decode()

    def search(self, expression):
        for page in self:
            found = search(page, expression)
            if isinstance(found, list):
                yield from found
            else:
                yield found

    def build_full_result(self):
        """Every page's result lists as one reply."""
        out = {}
        for page in self:
            for key in self._p._results:
                found = search(page, key)
                if found is None:
                    continue
                at = out
                *path, last = key.split(".")
                for piece in path:
                    at = at.setdefault(piece, {})
                if isinstance(found, list):
                    at.setdefault(last, []).extend(found)
                elif isinstance(found, (int, float, str)):
                    at[last] = at.get(last, type(found)()) + found
        if self.resume_token is not None:
            out["NextToken"] = self.resume_token
        return out


# ---- waiters ----------------------------------------------------------------------------------------------------------
def _matches(acceptor, response):
    """(whether the acceptor's condition holds, botocore's words for it)."""
    matcher, expected, _, argument = acceptor
    failed = response.get("Error", {}).get("Code") if "Error" in response else None
    if matcher == "status":
        return (response.get("ResponseMetadata", {}).get("HTTPStatusCode") == expected,
                f"Matched expected HTTP status code: {expected}")
    if matcher == "error":
        held = (failed is not None) == expected if isinstance(expected, bool) else failed == expected
        return held, f"Matched expected service error code: {expected}"
    if failed is not None:
        return False, ""
    found = search(response, argument)
    if matcher == "path":
        return found == expected, f'For expression "{argument}" we matched expected path: "{expected}"'
    if not isinstance(found, list) or not found:
        return False, ""
    if matcher == "pathAll":
        return (all(f == expected for f in found),
                f'For expression "{argument}" all members matched excepted path: "{expected}"')
    return (expected in found,
            f'For expression "{argument}" we matched expected path: "{expected}" at least once')


class Waiter:
    """botocore's Waiter: polls (real calls, the delay on the world's clock) until the state holds or it gives up."""

    def __init__(self, method, config, sleep):
        self._method, self._sleep = method, sleep
        self.name, _, delay, attempts, acceptors = config
        self._acceptors = tuple(tuple(a) for a in acceptors)
        self.config = SimpleNamespace(delay=delay, max_attempts=attempts)

    def wait(self, **kwargs):
        settings = kwargs.pop("WaiterConfig", {})
        delay = settings.get("Delay", self.config.delay)
        attempts = settings.get("MaxAttempts", self.config.max_attempts)
        matched = None
        for attempt in range(1, max(attempts, 1) + 1):
            try:
                response = self._method(**kwargs)
            except ClientError as err:
                response = err.response
            state = "waiting"
            for acceptor in self._acceptors:
                held, words = _matches(acceptor, response)
                if held:
                    state, matched = acceptor[2], words
                    break
            else:
                if "Error" in response:
                    raise WaiterError(self.name, f"An error occurred ({response['Error'].get('Code', 'Unknown')}): "
                                                 f"{response['Error'].get('Message', 'Unknown')}", response)
            if state == "success":
                return
            if state == "failure":
                raise WaiterError(self.name, f"Waiter encountered a terminal failure state: {matched}", response)
            if attempt >= attempts:
                break
            self._sleep(delay)
        raise WaiterError(self.name, "Max attempts exceeded" if matched is None else
                          f"Max attempts exceeded. Previously accepted state: {matched}", response)


# ---- resources --------------------------------------------------------------------------------------------------------
class Resource:
    """A boto3 resource: identifiers, `meta.client`, and attributes read from `load()` on first use.

    A subclass says `_service`, `_identifiers` (their names) and `_attributes` {attribute: key of the loaded data}; the
    client is bound per world as `_client`.
    """

    _identifiers, _attributes, _service = (), MappingProxyType({}), ""

    def __init__(self, *args, data=None, **kwargs):
        names = self._identifiers
        if len(args) > len(names):
            raise TypeError(f"{type(self).__name__}() takes {len(names)} identifiers")
        given = dict(zip(names, args), **kwargs)
        for name in names:
            if given.get(name) is None:
                raise ValueError(f"Required parameter {name} not set")
            setattr(self, name, given.pop(name))
        if given:
            raise ValueError(f"Unknown keyword argument: {next(iter(given))}")
        self.meta = SimpleNamespace(client=self._client, data=data, service_name=self._service)

    # Why on first use: boto3 makes no request until an attribute is read
    def __getattr__(self, name):
        key = self._attributes.get(name)
        if key is None:
            raise AttributeError(f"'{self._service}.{type(self).__name__}' object has no attribute '{name}'")
        if self.meta.data is None:
            self.load()
        return self.meta.data.get(key)

    def load(self):
        raise AttributeError(f"{type(self).__name__} has no load()")

    def reload(self):
        self.meta.data = None
        self.load()

    def get_available_subresources(self):
        return []

    def __repr__(self):
        inside = ", ".join(f"{n}={getattr(self, n)!r}" for n in self._identifiers)
        return f"{self._service}.{type(self).__name__}({inside})"

    def __eq__(self, other):
        return type(other).__name__ == type(self).__name__ and \
            all(getattr(self, n) == getattr(other, n, None) for n in self._identifiers)

    def __hash__(self):
        return hash((type(self).__name__, *(getattr(self, n) for n in self._identifiers)))


class Collection:
    """A boto3 collection (`bucket.objects.all()`): a paginated listing turned into resources.

    `pages(params, page_size)` yields one list of resources per request. `actions` {name: fn(items, kwargs)} are the
    batch actions, run page by page.
    """

    def __init__(self, pages, actions=None, params=None, limit=None, size=None):
        self._pages, self._actions = pages, actions or {}
        self._params, self._limit, self._size = params or {}, limit, size

    def _with(self, **changes):
        now = {"params": self._params, "limit": self._limit, "size": self._size, **changes}
        return Collection(self._pages, self._actions, **now)

    def all(self):
        return self._with()

    def filter(self, **kwargs):
        return self._with(params={**self._params, **kwargs})

    def limit(self, count):
        return self._with(limit=count)

    def page_size(self, count):
        return self._with(size=count)

    def pages(self):
        left = self._limit
        for page in self._pages(dict(self._params), self._size):
            if left is not None:
                page = page[:left]
                left -= len(page)
            yield page
            if left == 0:
                return

    def __iter__(self):
        for page in self.pages():
            yield from page

    def __getattr__(self, name):
        action = self._actions.get(name)
        if action is None:
            raise AttributeError(f"the collection has no action {name!r}")

        def run(*args, **kwargs):
            if args:
                raise TypeError(f"{name}() only accepts keyword arguments.")
            return [action(page, kwargs) for page in self.pages() if page]

        return run
