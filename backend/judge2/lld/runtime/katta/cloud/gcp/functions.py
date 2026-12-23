"""What Cloud Run functions code imports: `functions_framework`'s decorators, the Flask request and response its HTTP
functions use, and the CloudEvent its event functions get.

Why this shape: functions-framework 3.10.3 and the parts of Flask and cloudevents the docs' functions use (read
2026-12-23). The decorators only mark the function; functions_host.py runs it in the function part.
"""

import json
from urllib.parse import parse_qsl, urlencode

from ...parts.http_types import Headers, Response as _Wire
from . import common

# Why: how a marked function is found again in a file's module
ENTRY = "_katta_gcp_entry"
_UNSET = object()


# ---- functions_framework ----------------------------------------------------------------------------------------------
def http(func):
    """An HTTP function: `def f(request)`, returns what a Flask view may return."""
    setattr(func, ENTRY, ("http", None))
    return func


def cloud_event(func):
    """An event function: `def f(cloud_event)`."""
    setattr(func, ENTRY, ("cloud_event", None))
    return func


def typed(*args):
    """A typed function: the JSON body is turned into the input type with its from_dict, the return value back with
    to_dict. Used as `@typed` (the input type from the annotation) or `@typed(InputType)`."""
    # Why: `@typed` and `@typed(InputType)` end in the same mark
    def mark(func, kind=None):
        annotations = getattr(func, "__annotations__", {})
        given = kind or next((v for k, v in annotations.items() if k != "return"), None)
        if given is None:
            raise ValueError("Please provide either the typed decorator parameter or a type hint on the input")
        if not callable(getattr(given, "from_dict", None)):
            raise AttributeError("The type {decorator param or type hint} does not have the required method called "
                                 "'from_dict'.")
        setattr(func, ENTRY, ("typed", given))
        return func

    if len(args) == 1 and not callable(getattr(args[0], "from_dict", None)):
        return mark(args[0])
    return lambda func: mark(func, args[0] if args else None)


# ---- Flask's request ----------------------------------------------------------------------------------------------------
class MultiDict(dict):
    """request.args and request.form: a dict whose values can also be read with a type."""

    # Why: `request.args.get("n", 0, type=int)` is common Flask code
    def get(self, key, default=None, type=None):
        if key not in self:
            return default
        value = self[key]
        if type is not None:
            try:
                return type(value)
            except ValueError:
                return default
        return value

    # Why: forms are read this way; here a name holds one value
    def getlist(self, key, type=None):
        return [self.get(key, type=type)] if key in self else []

    # Why: copied code turns args into a plain dict
    def to_dict(self, flat=True):
        return dict(self) if flat else {k: [v] for k, v in self.items()}


class Request:
    """flask.Request, as far as an HTTP function reads it."""

    # Why: built once per run from what arrived
    def __init__(self, method, path, args, headers, body, remote_addr, host):
        self.method, self.path, self.data = method, path, body
        self.args = MultiDict(args)
        self.headers = headers
        self.remote_addr = remote_addr
        self.host = host
        self.query_string = urlencode(args).encode()
        self.cookies = {}
        self.files = MultiDict()

    # Why: code logs it and signs it
    @property
    def url(self):
        query = self.query_string.decode()
        return f"https://{self.host}{self.path}" + (f"?{query}" if query else "")

    # Why: code builds links from it
    @property
    def base_url(self):
        return f"https://{self.host}{self.path}"

    # Why: Flask's name for path and query
    @property
    def full_path(self):
        return f"{self.path}?{self.query_string.decode()}"

    # Why: how a function tells JSON from a form
    @property
    def content_type(self):
        return self.headers.get("content-type")

    # Why: the content type without its parameters
    @property
    def mimetype(self):
        return (self.content_type or "").split(";", 1)[0].strip().lower()

    # Why: size checks read it
    @property
    def content_length(self):
        return len(self.data)

    # Why: the guard before reading `json`
    @property
    def is_json(self):
        return self.mimetype == "application/json" or self.mimetype.endswith("+json")

    # Why: raw bytes for signature checks of webhooks
    def get_data(self, cache=True, as_text=False, parse_form_data=False):
        return self.data.decode("utf-8") if as_text else self.data

    def get_json(self, force=False, silent=False, cache=True):
        """The body as JSON. Why None or an error: Flask reads it only with a JSON content type, unless forced."""
        if not (force or self.is_json):
            if silent:
                return None
            raise Abort(415, "Did not attempt to load JSON data because the request Content-Type was not "
                             "'application/json'.")
        try:
            return json.loads(self.data)
        except ValueError:
            if silent:
                return None
            raise Abort(400, "Failed to decode JSON object") from None

    # Why: the shortest form in the samples
    @property
    def json(self):
        return self.get_json()

    # Why: posted forms arrive urlencoded here
    @property
    def form(self):
        if self.mimetype != "application/x-www-form-urlencoded":
            return MultiDict()
        return MultiDict(parse_qsl(self.data.decode("utf-8"), keep_blank_values=True))

    # Why: Flask's merge of query and form
    @property
    def values(self):
        return MultiDict({**self.args, **self.form})


# ---- Flask's responses --------------------------------------------------------------------------------------------------
class Abort(Exception):
    """flask.abort: ends the function with an error status."""

    # Why: `abort(code, text)` carries both to the response
    def __init__(self, code, description=None):
        super().__init__(code, description)
        self.code, self.description = code, description

    # Why: the message the error page would show
    def __str__(self):
        return f"{self.code} {self.description or ''}".strip()


class Response:
    """flask.Response."""

    # Why: Flask's argument order, since views call it positionally
    def __init__(self, response=None, status=None, headers=None, mimetype=None, content_type=None):
        self.status_code = 200 if status is None else int(str(status).split()[0])
        self.headers = Headers(headers)
        if content_type or mimetype:
            self.headers["content-type"] = content_type or mimetype
        elif "content-type" not in self.headers:
            self.headers["content-type"] = "text/html; charset=utf-8"
        self.data = response.encode("utf-8") if isinstance(response, str) else response or b""

    # Why: tests and callers of make_response read the body back
    def get_data(self, as_text=False):
        return self.data.decode("utf-8") if as_text else self.data

    # Why: a response may be changed after jsonify
    def set_data(self, value):
        self.data = value.encode("utf-8") if isinstance(value, str) else value

    # Why: reading back what jsonify wrote
    def get_json(self, force=False, silent=False):
        return json.loads(self.data)

    # Why: session-like functions set one
    def set_cookie(self, key, value="", **kwargs):
        self.headers["set-cookie"] = f"{key}={value}"


# Why: the usual way a function returns JSON with headers of its own
def jsonify(*args, **kwargs):
    if args and kwargs:
        raise TypeError("app.json.response() takes either args or kwargs, not both")
    value = args[0] if len(args) == 1 else list(args) if args else kwargs
    # Why sorted keys and the newline: Flask's JSON provider writes them
    text = json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n"
    return Response(text, mimetype="application/json")


# Why: to change the status or headers before returning
def make_response(*args):
    if not args:
        return Response()
    return to_response(args[0] if len(args) == 1 else args)


# Why: the usual early exit of a view
def abort(status, description=None):
    raise Abort(status, description)


def to_response(value):
    """What an HTTP function returned as a flask Response, by Flask's rules; anything else is an error."""
    status = headers = None
    if isinstance(value, tuple):
        if len(value) == 3:
            value, status, headers = value
        elif len(value) == 2:
            value, second = value
            status, headers = (None, second) if isinstance(second, (dict, list, Headers)) else (second, None)
        else:
            raise TypeError("The view function did not return a valid response tuple.")
    if isinstance(value, (dict, list)):
        value = jsonify(value)
    elif isinstance(value, (str, bytes, bytearray)):
        value = Response(bytes(value) if isinstance(value, bytearray) else value)
    if not isinstance(value, Response):
        raise TypeError("The view function did not return a valid response. The return type must be a string, dict, "
                        f"list, tuple with headers or status, or Response, but it was {type(value).__name__}.")
    if status is not None:
        value.status_code = int(str(status).split()[0])
    for name, text in (headers.items() if hasattr(headers, "items") else headers or ()):
        value.headers[name] = text
    return value


def wire(response):
    """A flask Response as the front parts carry it."""
    return _Wire(response.data, response.status_code, response.headers.to_dict())


# ---- CloudEvents --------------------------------------------------------------------------------------------------------
class CloudEvent:
    """cloudevents.http.CloudEvent: attributes read like a dict, and `data`."""

    # Why: cloudevents' argument order: attributes, then data
    def __init__(self, attributes, data=None):
        self._attributes = {"specversion": "1.0", **attributes}
        if "id" not in self._attributes:
            self._attributes["id"] = str(self._new_id())
        for name in ("type", "source"):
            if name not in self._attributes:
                raise ValueError(f"Missing required attribute: {name!r}")
        self.data = data

    # Why: `cloud_event["type"]` is how the samples read it
    def __getitem__(self, key):
        return self._attributes[key]

    # Why: optional attributes such as subject
    def get(self, key, default=None):
        return self._attributes.get(key, default)

    # Why: to ask whether an optional attribute is there
    def __contains__(self, key):
        return key in self._attributes

    # Why: iterating it lists the attribute names, like a dict
    def __iter__(self):
        return iter(self._attributes)

    # Why: the SDK's way to get all of them
    def get_attributes(self):
        return dict(self._attributes)

    # Why: functions print the event they got
    def __repr__(self):
        return f"{{'attributes': {self._attributes}, 'data': {self.data!r}}}"


def build(new_id):
    """{name: module} of `functions_framework` and `flask` for one world."""
    event = type("CloudEvent", (CloudEvent,), {"_new_id": staticmethod(new_id), "__doc__": CloudEvent.__doc__})
    framework = common.namespace("functions_framework", {"http": http, "cloud_event": cloud_event, "typed": typed})
    flask = common.namespace("flask", {"jsonify": jsonify, "make_response": make_response, "abort": abort,
                                       "Response": Response, "Request": Request})
    return {"functions_framework": framework, "flask": flask, "CloudEvent": event}
