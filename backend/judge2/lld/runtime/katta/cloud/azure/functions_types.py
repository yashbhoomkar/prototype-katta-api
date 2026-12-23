"""The objects `azure.functions` hands a function and takes back: requests, responses, messages, `Out`, `Context`.

Why this shape: names, constructors, properties and defaults are those of azure-functions 2.4.0 (read from the
installed package 2026-12-23), so a function body written for the real library reads them unchanged. They are plain
objects with no road to the world: the runtime (functions_host.py) fills them from what the parts hold.
"""

import base64
import collections
import datetime as _dt
import enum
import json
from types import MappingProxyType
from urllib.parse import parse_qsl


# ---- the enums the decorators take ---------------------------------------------------------------------------------
# Why each: the decorators' arguments are written with these names in the docs' code.
class AuthLevel(enum.Enum):
    """Who may call an HTTP function. Accepted and not checked: keys are not modelled."""

    FUNCTION = "function"
    ANONYMOUS = "anonymous"
    ADMIN = "admin"


class HttpMethod(enum.Enum):
    """The methods a route may name."""

    GET = "GET"
    POST = "POST"
    DELETE = "DELETE"
    HEAD = "HEAD"
    PATCH = "PATCH"
    PUT = "PUT"
    OPTIONS = "OPTIONS"
    QUERY = "QUERY"


class Cardinality(enum.Enum):
    """One message per run, or a list of them."""

    ONE = "ONE"
    MANY = "MANY"


class DataType(enum.Enum):
    """How the host would treat the raw value; accepted, changes nothing here."""

    UNDEFINED = 0
    STRING = 1
    BINARY = 2
    STREAM = 3


class AccessRights(enum.Enum):
    """Service Bus rights of a connection; accepted, changes nothing here."""

    MANAGE = "Manage"
    LISTEN = "Listen"


class BlobSource(enum.Enum):
    """Where a blob trigger would hear of new blobs."""

    EVENT_GRID = "EventGrid"
    LOGS_AND_CONTAINER_SCAN = "LogsAndContainerScan"


class CosmosDBChangeFeedMode(enum.Enum):
    """What a Cosmos DB change feed would carry."""

    LATEST_VERSION = "LatestVersion"
    ALL_VERSIONS_AND_DELETES = "AllVersionsAndDeletes"


class DeliveryMode(enum.Enum):
    """For connector triggers."""

    WEBHOOK = "webhook"
    PULL = "pull"


class McpPropertyType(enum.Enum):
    """For MCP tool triggers."""

    STRING = "string"
    INTEGER = "integer"
    FLOAT = "float"
    BOOLEAN = "boolean"
    OBJECT = "object"
    DATETIME = "datetime"


class PromptArgument:
    """For MCP prompt triggers: kept so the import resolves; the trigger itself is refused at build."""

    # Why the SDK's arguments: copied code constructs it before the build check can say the trigger is missing
    def __init__(self, name, description=None, required=False):
        self.name, self.description, self.required = name, description, required


# ---- output parameters ---------------------------------------------------------------------------------------------
class _OutOf:
    """`func.Out[str]`. Why an object of our own: the build check reads that the parameter is an output."""

    __slots__ = ("item",)

    # Why: the item type says whether a list of messages is meant
    def __init__(self, item):
        self.item = item


class Out:
    """An output binding's value: the function calls `set`, the runtime writes it after the function returns."""

    # Why slots and no world: the runtime reads it back; nothing else is needed
    def __init__(self):
        self._value = None

    # Why: annotations are written `func.Out[str]`
    def __class_getitem__(cls, item):
        return _OutOf(item)

    # Why: the SDK's way to give a value
    def set(self, val):
        self._value = val

    # Why: the SDK's way to read it back
    def get(self):
        return self._value


# ---- HTTP -----------------------------------------------------------------------------------------------------------
class _Headers:
    """A case-insensitive header map. Why our own: werkzeug is not in the sandbox, and only this much is used."""

    # Why pairs kept in order: a response may carry a name twice (add)
    def __init__(self, items=None):
        self._items = []
        for name, value in (items or {}).items():
            self.add(name, value)

    # Why: header lookup ignores case
    def __getitem__(self, key):
        low = str(key).lower()
        for name, value in self._items:
            if name.lower() == low:
                return value
        raise KeyError(key)

    # Why: `headers.get("x", default)` is how handlers read them
    def get(self, key, default=None):
        try:
            return self[key]
        except KeyError:
            return default

    # Why: a repeated header
    def getlist(self, key):
        low = str(key).lower()
        return [v for n, v in self._items if n.lower() == low]

    # Why: membership ignores case
    def __contains__(self, key):
        low = str(key).lower()
        return any(n.lower() == low for n, _ in self._items)

    # Why: a request's headers iterate as their lowercase names, as the SDK's do
    def __iter__(self):
        return iter([n for n, _ in self._items])

    # Why: len() as a mapping
    def __len__(self):
        return len(self._items)

    # Why: dict-style reading
    def keys(self):
        return [n for n, _ in self._items]

    # Why: dict-style reading
    def values(self):
        return [v for _, v in self._items]

    # Why: dict-style reading
    def items(self):
        return list(self._items)


class _RequestHeaders(_Headers):
    """A request's headers: read only, names lowercased, as the SDK's HttpRequestHeaders."""

    # Why lowercased here: the SDK lowercases every name it is given
    def __init__(self, items):
        self._items = [(str(k).lower(), v) for k, v in (items or {}).items()]


class _ResponseHeaders(_Headers):
    """A response's headers: can be changed before it is returned, as werkzeug's Headers can."""

    # Why: `response.headers["Location"] = url`
    def __setitem__(self, key, value):
        self.remove(key)
        self._items.append((str(key), _header_text(value)))

    # Why: the SDK adds headers one by one
    def add(self, key, value, **kwargs):
        self._items.append((str(key), _header_text(value)))

    add_header = add

    # Why: a header can be taken away again
    def remove(self, key):
        low = str(key).lower()
        self._items = [(n, v) for n, v in self._items if n.lower() != low]

    __delitem__ = remove


# Why refused: a header is one line of text; a newline would forge another header
def _header_text(value):
    text = value if isinstance(value, str) else str(value)
    if "\n" in text or "\r" in text:
        raise ValueError("Header values must not contain newline characters.")
    return text


class _MultiDict:
    """Form fields: `form["name"]` is the first value, `getlist` all of them, as werkzeug's MultiDict."""

    # Why pairs: a field may be sent twice
    def __init__(self, pairs):
        self._pairs = pairs

    # Why: the first value wins
    def __getitem__(self, key):
        for name, value in self._pairs:
            if name == key:
                return value
        raise KeyError(key)

    # Why: the dict way
    def get(self, key, default=None, type=None):
        try:
            value = self[key]
        except KeyError:
            return default
        if type is None:
            return value
        try:
            return type(value)
        except ValueError:
            return default

    # Why: a field sent more than once
    def getlist(self, key):
        return [v for n, v in self._pairs if n == key]

    # Why: membership
    def __contains__(self, key):
        return any(n == key for n, _ in self._pairs)

    # Why: iterating a form lists its names once
    def __iter__(self):
        return iter(dict.fromkeys(n for n, _ in self._pairs))

    # Why: len() counts names
    def __len__(self):
        return len(dict.fromkeys(n for n, _ in self._pairs))

    # Why: dict-style reading
    def keys(self):
        return list(dict.fromkeys(n for n, _ in self._pairs))

    # Why: dict-style reading
    def items(self):
        return [(k, self[k]) for k in self.keys()]

    # Why: werkzeug's way to a plain dict
    def to_dict(self, flat=True):
        return {k: self[k] if flat else self.getlist(k) for k in self.keys()}


class FormFile:
    """An uploaded file of a multipart form: its name, type and bytes."""

    # Why: what code reads from werkzeug's FileStorage
    def __init__(self, name, filename, content_type, data):
        self.name, self.filename, self.content_type, self._data, self._pos = name, filename, content_type, data, 0
        self.mimetype = content_type.split(";")[0].strip()

    # Why: the way code reads an upload
    def read(self, size=-1):
        end = len(self._data) if size is None or size < 0 else self._pos + size
        out, self._pos = self._data[self._pos:end], min(end, len(self._data))
        return out


# Why parsed by hand: werkzeug is not in the sandbox; these two encodings are what an HTTP trigger's form holds
def _parse_form(content_type, body):
    """(fields, files) of a urlencoded or multipart body; both empty for any other content type."""
    kind, _, options = content_type.partition(";")
    kind = kind.strip().lower()
    if kind == "application/x-www-form-urlencoded":
        return parse_qsl(body.decode("utf-8", errors="replace"), keep_blank_values=True), []
    fields, files = [], []
    if kind != "multipart/form-data" or "boundary=" not in options:
        return fields, files
    boundary = options.split("boundary=", 1)[1].split(";")[0].strip().strip('"')
    if not boundary:
        return fields, files
    for part in (b"\r\n" + body).split(b"\r\n--" + boundary.encode("latin-1"))[1:]:
        head, found, data = part.partition(b"\r\n\r\n")
        if not found:
            continue
        headers = {}
        for line in head.decode("utf-8", errors="replace").split("\r\n"):
            name, _, value = line.partition(":")
            if value:
                headers[name.strip().lower()] = value.strip()
        named = {}
        for item in headers.get("content-disposition", "").split(";")[1:]:
            key, _, value = item.partition("=")
            named[key.strip().lower()] = value.strip().strip('"')
        if "name" not in named:
            continue
        if "filename" in named:
            files.append((named["name"], FormFile(named["name"], named["filename"],
                                                  headers.get("content-type", "application/octet-stream"), data)))
        else:
            fields.append((named["name"], data.decode("utf-8", errors="replace")))
    return fields, files


class HttpRequest:
    """One HTTP request, as azure.functions.HttpRequest."""

    # Why the SDK's arguments: tests of copied code build one themselves
    def __init__(self, method, url, *, headers=None, params=None, route_params=None, body=b""):
        self._method, self._url = method, url
        self._headers = _RequestHeaders(headers or {})
        self._params = MappingProxyType(dict(params or {}))
        self._route_params = MappingProxyType(dict(route_params or {}))
        self._body = body
        self._form = None

    url = property(lambda self: self._url)
    method = property(lambda self: self._method.upper())
    headers = property(lambda self: self._headers)
    params = property(lambda self: self._params)
    route_params = property(lambda self: self._route_params)

    # Why: the raw bytes
    def get_body(self):
        return self._body

    # Why the SDK's error text: `except ValueError` around it is the docs' pattern
    def get_json(self):
        try:
            return json.loads(self._body.decode("utf-8"))
        except ValueError:
            raise ValueError("HTTP request does not contain valid JSON data") from None

    # Why parsed once, on first use: most requests have no form
    def _parsed(self):
        if self._form is None:
            fields, files = _parse_form(self._headers.get("content-type", ""), self._body)
            self._form = (_MultiDict(fields), _MultiDict(files))
        return self._form

    form = property(lambda self: self._parsed()[0])
    files = property(lambda self: self._parsed()[1])


class HttpResponse:
    """What an HTTP function returns, as azure.functions.HttpResponse."""

    # Why these defaults: 200, text/plain and utf-8, the SDK's own
    def __init__(self, body=None, *, status_code=None, headers=None, mimetype=None, charset=None):
        status_code = 200 if status_code is None else getattr(status_code, "value", status_code)
        self._status = status_code
        self._mimetype = "text/plain" if mimetype is None else mimetype
        self._charset = "utf-8" if charset is None else charset
        self._headers = _ResponseHeaders()
        for name, value in (headers or {}).items():
            self._headers.add(name, value)
        if body is None:
            self._body = b""
        elif isinstance(body, str):
            self._body = body.encode(self._charset)
        elif isinstance(body, (bytes, bytearray)):
            self._body = bytes(body)
        else:
            raise TypeError(f"response is expected to be either of str, bytes, or bytearray, got "
                            f"{type(body).__name__}")

    status_code = property(lambda self: self._status)
    mimetype = property(lambda self: self._mimetype)
    charset = property(lambda self: self._charset)
    headers = property(lambda self: self._headers)

    # Why: the SDK's way to read the body back
    def get_body(self):
        return self._body


# ---- messages -------------------------------------------------------------------------------------------------------
# Why: the SDK's to_dict writes times as ISO text and bytes as text or base64
def _plain(value):
    if isinstance(value, (_dt.datetime, _dt.date)):
        return value.isoformat()
    if isinstance(value, _dt.timedelta):
        return value.total_seconds()
    if isinstance(value, bytes):
        try:
            return value.decode("utf-8")
        except UnicodeDecodeError:
            return {"__encoding": "base64", "value": base64.b64encode(value).decode("ascii")}
    if isinstance(value, dict):
        return {k: _plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain(v) for v in value]
    return value


class _Binding:
    """to_dict and to_json of the SDK's binding objects, from the names each class lists."""

    _FIELDS = ()

    # Why one walk: every message type differs only in its names
    def to_dict(self):
        out = {name: _plain(getattr(self, name)) for name in self._FIELDS}
        if hasattr(self, "get_body"):
            out["body"] = _plain(self.get_body())
        return out

    # Why: the SDK's JSON form
    def to_json(self):
        return json.dumps(self.to_dict())


class QueueMessage(_Binding):
    """A Queue Storage message, as azure.functions.QueueMessage."""

    _FIELDS = ("id", "pop_receipt", "dequeue_count", "expiration_time", "insertion_time", "time_next_visible")

    # Why the SDK's arguments plus none: readers build one to set on an output
    def __init__(self, *, id=None, body=None, pop_receipt=None):
        self._id, self._pop_receipt = id, pop_receipt
        if body is not None and not isinstance(body, (str, bytes, bytearray)):
            raise TypeError(f"response is expected to be either of str, bytes, or bytearray, got "
                            f"{type(body).__name__}")
        self._body = b"" if body is None else body.encode("utf-8") if isinstance(body, str) else bytes(body)
        self._dequeue_count = self._expiration_time = self._insertion_time = self._time_next_visible = None

    id = property(lambda self: self._id)
    pop_receipt = property(lambda self: self._pop_receipt)
    dequeue_count = property(lambda self: self._dequeue_count)
    expiration_time = property(lambda self: self._expiration_time)
    insertion_time = property(lambda self: self._insertion_time)
    time_next_visible = property(lambda self: self._time_next_visible)

    # Why: the content
    def get_body(self):
        return self._body

    # Why: the samples' way for JSON
    def get_json(self):
        return json.loads(self._body)


# Why one list: the SDK's ServiceBusMessage properties, in its order
_BUS_FIELDS = ("application_properties content_type correlation_id dead_letter_error_description dead_letter_reason "
               "dead_letter_source delivery_count enqueued_sequence_number enqueued_time_utc expires_at_utc "
               "expiration_time label locked_until lock_token message_id partition_key reply_to "
               "reply_to_session_id scheduled_enqueue_time scheduled_enqueue_time_utc sequence_number session_id "
               "state subject time_to_live to transaction_partition_key user_properties metadata").split()


class ServiceBusMessage(_Binding):
    """A Service Bus message as a trigger gives it, as azure.functions.ServiceBusMessage."""

    _FIELDS = tuple(_BUS_FIELDS)

    # Why every property set here: what the queue holds is all there is; the rest reads None, as in the SDK
    def __init__(self, *, body=None, content_type=None, correlation_id=None, **fields):
        self._body = b"" if body is None else body.encode("utf-8") if isinstance(body, str) else bytes(body)
        for name in _BUS_FIELDS:
            setattr(self, name, fields.get(name))
        self.content_type, self.correlation_id = content_type, correlation_id
        self.application_properties = self.application_properties or {}
        self.user_properties = self.application_properties

    # Why: the content
    def get_body(self):
        return self._body


class EventHubEvent(_Binding):
    """One event of an event hub, as azure.functions.EventHubEvent."""

    _FIELDS = ("partition_key", "sequence_number", "offset", "enqueued_time", "iothub_metadata")

    # Why the SDK's arguments: built by the trigger from the stored record
    def __init__(self, *, body, trigger_metadata=None, enqueued_time=None, partition_key=None, sequence_number=None,
                 offset=None, iothub_metadata=None):
        self._body, self.enqueued_time, self.partition_key = body, enqueued_time, partition_key
        self.sequence_number, self.offset, self.iothub_metadata = sequence_number, offset, iothub_metadata
        self.metadata = trigger_metadata

    # Why: the content
    def get_body(self):
        return self._body


class KafkaEvent(_Binding):
    """One Kafka record, as azure.functions.KafkaEvent."""

    _FIELDS = ("key", "offset", "partition", "topic", "timestamp", "headers")

    # Why the SDK's arguments: built by the trigger from the stored record
    def __init__(self, *, body, trigger_metadata=None, key=None, offset=None, partition=None, topic=None,
                 timestamp=None, headers=None):
        self._body, self.key, self.offset, self.partition = body, key, offset, partition
        self.topic, self.timestamp, self.headers, self.metadata = topic, timestamp, headers, trigger_metadata

    # Why: the content
    def get_body(self):
        return self._body


class EventGridEvent(_Binding):
    """An Event Grid schema event, as azure.functions.EventGridEvent."""

    _FIELDS = ("id", "topic", "subject", "event_type", "event_time", "data_version")

    # Why the SDK's arguments
    def __init__(self, *, id, data, topic, subject, event_type, event_time, data_version):
        self.id, self._data, self.topic, self.subject = id, data, topic, subject
        self.event_type, self.event_time, self.data_version = event_type, event_time, data_version

    # Why: the event's payload
    def get_json(self):
        return self._data

    # Why: the SDK puts the payload under `data`
    def to_dict(self):
        return {**super().to_dict(), "data": _plain(self._data)}


class EventGridOutputEvent(EventGridEvent):
    """What an Event Grid output sends."""

    _FIELDS = ("id", "subject", "event_type", "event_time", "data_version")

    # Why no topic: the output's binding names it
    def __init__(self, *, id, data, subject, event_type, event_time, data_version):
        super().__init__(id=id, data=data, topic=None, subject=subject, event_type=event_type,
                         event_time=event_time, data_version=data_version)


class CloudEvent(_Binding):
    """A CloudEvents 1.0 event as a trigger gives it, as azure.functions.CloudEvent."""

    _FIELDS = ("id", "source", "type", "specversion", "subject", "time", "datacontenttype", "dataschema")

    # Why the SDK's arguments
    def __init__(self, *, id, source, type, specversion, data, time=None, subject=None, datacontenttype=None,
                 dataschema=None, **extensions):
        self.id, self.source, self.type, self.specversion = id, source, type, specversion
        self._data, self.time, self.subject = data, time, subject
        self.datacontenttype, self.dataschema, self.extension_attrs = datacontenttype, dataschema, extensions

    # Why: the event's payload
    def get_json(self):
        return self._data

    # Why: the SDK puts the payload under `data`
    def to_dict(self):
        return {**super().to_dict(), "data": _plain(self._data), "extension_attrs": _plain(self.extension_attrs)}


class TimerRequest(_Binding):
    """What a timer trigger is given, as azure.functions.TimerRequest."""

    _FIELDS = ("past_due", "schedule_status", "schedule")

    # Why the SDK's arguments
    def __init__(self, *, past_due=False, schedule_status=None, schedule=None):
        self.past_due = past_due
        self.schedule_status = schedule_status or {}
        self.schedule = schedule or {}


class InputStream:
    """A blob given to a function: read it, or look at its name and size."""

    # Why the SDK's names: `myblob.name`, `myblob.length`, `myblob.read()`
    def __init__(self, *, data=b"", name=None, uri=None, length=None, blob_properties=None, metadata=None):
        self._data, self._pos = data, 0
        self.name, self.uri, self.length = name, uri, length
        self.blob_properties, self.metadata = blob_properties, metadata

    # Why: the file-like read
    def read(self, size=-1):
        end = len(self._data) if size is None or size < 0 else self._pos + size
        out, self._pos = self._data[self._pos:end], min(end, len(self._data))
        return out

    read1 = read

    # Why: the file-like questions libraries ask
    def readable(self):
        return True

    # Why: as above
    def seekable(self):
        return False

    # Why: as above
    def writable(self):
        return False


class Document(collections.UserDict):
    """A Cosmos DB document: a dict, as azure.functions.Document."""

    # Why: the SDK's builders
    @classmethod
    def from_dict(cls, dct):
        return cls(dict(dct))

    # Why: the SDK's builders
    @classmethod
    def from_json(cls, json_data):
        return cls.from_dict(json.loads(json_data))

    # Why: the SDK's forms
    def to_dict(self):
        return dict(self)

    # Why: the SDK's forms
    def to_json(self):
        return json.dumps(dict(self))


class DocumentList(collections.UserList):
    """What a Cosmos DB input binding gives."""

    # Why: the SDK's form
    def to_dict(self):
        return [d.to_dict() for d in self]


class SqlRow(Document):
    """A row of a SQL input binding, or one to write through an output."""


class SqlRowList(DocumentList):
    """What a SQL input binding gives."""


# ---- context --------------------------------------------------------------------------------------------------------
class TraceContext:
    """The distributed-tracing fields: derived from the invocation id, so they are stable per seed."""

    # Why: code logs them
    def __init__(self, trace_parent):
        self.trace_parent, self.trace_state, self.attributes = trace_parent, "", {}


class RetryContext:
    """Where a retried run is in its retry policy."""

    # Why the SDK's names
    def __init__(self, retry_count, max_retry_count, exception=None):
        self.retry_count, self.max_retry_count, self.exception = retry_count, max_retry_count, exception


class _Storage:
    """`context.thread_local_storage`: a place to keep attributes (there are no threads here)."""


class Context:
    """`context: func.Context`."""

    # Why these names: the SDK's abstract Context lists them
    def __init__(self, invocation_id, function_name, retry_context):
        self.invocation_id, self.function_name, self.retry_context = invocation_id, function_name, retry_context
        self.function_directory = "/home/site/wwwroot"
        self.thread_local_storage = _Storage()
        self.thread_local_storage.invocation_id = invocation_id
        digits = invocation_id.replace("-", "")
        self.trace_context = TraceContext(f"00-{digits}-{digits[:16]}-01")
