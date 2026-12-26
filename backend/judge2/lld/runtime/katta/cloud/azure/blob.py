"""`from katta.azure import BlobServiceClient`: azure-storage-blob's clients over the object-storage parts.

Why this shape: the class names, method names, arguments, returned objects and errors are the SDK's (12.31.1, and
learn.microsoft.com/python/api/azure-storage-blob, read 2026-12-23), so the docs' code runs with only its import
lines changed. A container is a bucket declared under `buckets:` in the part's file; an account URL, a connection
string or a credential is accepted and ignored. Each method is one call to the part (parts/blob_native.py).
"""

import base64
import csv
import enum
import hashlib
import hmac
import io
import json
import sqlite3
from urllib.parse import parse_qs, quote, unquote, urlsplit

from .common import ItemPaged, epoch, management, match_headers, options, refusal
from .errors import HttpResponse, HttpResponseError, ResourceNotFoundError, error

# Why one endpoint for every part: the reader never types it, it only has to round-trip through `.url` and back.
_ACCOUNT_URL = "https://katta.blob.core.windows.net"
# Why Azure's default, not S3's: a blob stored without a content type reads back so.
_DEFAULT_TYPE = "application/octet-stream"
# Why named groups: the same conditions are keyword options on most operations.
_COND = "lease etag match_condition if_modified_since if_unmodified_since if_tags_match_condition"
_SOURCE = "source_etag source_match_condition source_if_modified_since source_if_unmodified_since"
# Why accepted and unused: encryption keys, checksums, tiers, policies, concurrency and progress change nothing here.
_CPK = "cpk encryption_scope"
_UPLOAD = (f"{_COND} {_CPK} overwrite content_settings validate_content premium_page_blob_tier standard_blob_tier "
           "immutability_policy legal_hold maxsize_condition max_concurrency encoding progress_hook tags")
_DOWNLOAD = f"{_COND} cpk version_id validate_content max_concurrency progress_hook decompress"
_LEASE_COND = "etag match_condition if_modified_since if_unmodified_since if_tags_match_condition"
_SEQUENCE = "if_sequence_number_lte if_sequence_number_lt if_sequence_number_eq"
# Why here: the text every management call of these clients ends with
_WHERE = ("declare containers under `buckets:` in {part}.yaml; access, tiers, policies and versioning are settings "
          "of the part on the canvas or in that file")


class BlobType(str, enum.Enum):
    """The three kinds of blob."""

    BLOCKBLOB = "BlockBlob"
    PAGEBLOB = "PageBlob"
    APPENDBLOB = "AppendBlob"


class BlockState(str, enum.Enum):
    """Where commit_block_list looks for a block."""

    COMMITTED = "Committed"
    LATEST = "Latest"
    UNCOMMITTED = "Uncommitted"


class StandardBlobTier(str, enum.Enum):
    """Access tiers: recorded on the blob, they change no price or speed here."""

    ARCHIVE = "Archive"
    COOL = "Cool"
    COLD = "Cold"
    HOT = "Hot"


class PremiumPageBlobTier(str, enum.Enum):
    """Premium disk tiers: recorded only."""

    P4 = "P4"
    P6 = "P6"
    P10 = "P10"
    P15 = "P15"
    P20 = "P20"
    P30 = "P30"
    P40 = "P40"
    P50 = "P50"
    P60 = "P60"


class _Model:
    """A model of the SDK: attributes, also read like a dict (`props["name"]`). Why keyword construction: readers
    build several of these (ContentSettings, BlobBlock) themselves."""

    _fields = ()

    # Why every field exists: reading one the service did not send gives None, as in the SDK
    def __init__(self, **kwargs):
        for name in self._fields:
            setattr(self, name, kwargs.pop(name, None))
        if kwargs:
            raise TypeError(f"{type(self).__name__} got an unexpected keyword argument {next(iter(kwargs))!r}")

    # Why: the SDK's models are DictMixin: `props['size']` is common in samples
    def __getitem__(self, key):
        if key not in self._fields:
            raise KeyError(key)
        return getattr(self, key)

    # Why: `'etag' in props` must answer like the dict the model imitates
    def __contains__(self, key):
        return key in self._fields

    # Why: `dict(props)` needs the keys
    def keys(self):
        return list(self._fields)

    # Why: `.get()` with a default, as on a dict
    def get(self, key, default=None):
        return getattr(self, key) if key in self._fields else default

    # Why: a printed model should show its values, not an address
    def __repr__(self):
        return f"{type(self).__name__}({ {n: getattr(self, n) for n in self._fields} })"


class ContentSettings(_Model):
    """The HTTP headers stored with a blob."""

    _fields = ("content_type", "content_encoding", "content_language", "content_disposition", "cache_control",
               "content_md5")

    # Why positional: ContentSettings("image/png") is how the samples write it
    def __init__(self, content_type=None, content_encoding=None, content_language=None, content_disposition=None,
                 cache_control=None, content_md5=None):
        super().__init__(content_type=content_type, content_encoding=content_encoding,
                         content_language=content_language, content_disposition=content_disposition,
                         cache_control=cache_control, content_md5=content_md5)


class BlobBlock(_Model):
    """One block of a block list."""

    _fields = ("id", "state", "size")

    # Why `block_id`: the SDK's own argument name
    def __init__(self, block_id, state=BlockState.LATEST, size=None):
        super().__init__(id=block_id, state=state, size=size)


# Why: a blob's lease as properties report it, so code can ask whether a write would need the id
class LeaseProperties(_Model):
    _fields = ("status", "state", "duration")


# Why: what a copied blob remembers of its source; polling `copy.status` is how the docs wait for one
class CopyProperties(_Model):
    _fields = ("id", "source", "status", "progress", "completion_time", "status_description")


# Why: one model for head, download and listing answers, as the SDK has, so code reads them alike
class BlobProperties(_Model):
    _fields = ("name", "container", "snapshot", "version_id", "is_current_version", "blob_type", "metadata",
               "last_modified", "etag", "size", "content_range", "append_blob_committed_block_count",
               "is_append_blob_sealed", "page_blob_sequence_number", "server_encrypted", "copy", "content_settings",
               "lease", "blob_tier", "archive_status", "creation_time", "deleted", "tag_count", "tags", "has_legal_hold")


# Why: the SDK's model of a container, for code that reads its name, etag or lease
class ContainerProperties(_Model):
    _fields = ("name", "last_modified", "etag", "lease", "public_access", "metadata", "deleted", "version",
               "has_immutability_policy", "has_legal_hold")


# Why: list_page_ranges yields these: which bytes are written or cleared
class PageRange(_Model):
    _fields = ("start", "end", "cleared")


# Why: a tag search answers where a blob is, not its properties
class FilteredBlob(_Model):
    _fields = ("name", "container_name", "tags")


# Why: user-delegation SAS code passes this to generate_blob_sas
class UserDelegationKey(_Model):
    _fields = ("signed_oid", "signed_tid", "signed_start", "signed_expiry", "signed_service", "signed_version", "value")


class BlobPrefix:
    """A "folder" of walk_blobs: its name, and iterating it lists what is under it."""

    __slots__ = ("name", "prefix", "container", "delimiter", "_walk")

    # Why a function to walk: the listing of a folder is a new request made only when iterated
    def __init__(self, name, container, delimiter, walk):
        self.name = self.prefix = name
        self.container = container
        self.delimiter = delimiter
        self._walk = walk

    # Why: a folder is walked by iterating it, as in the SDK's hierarchy sample
    def __iter__(self):
        return iter(self._walk(self.name))


# Why one place: every listing and properties answer turns the part's facts into the SDK's object the same way
def _properties(facts, metadata=True, tags=False):
    state, duration = facts["lease"]
    settings = facts["settings"]
    return BlobProperties(
        name=facts["name"], container=facts["container"], snapshot=facts["snapshot"],
        blob_type=BlobType(facts["type"]), metadata=facts["metadata"] if metadata else None,
        last_modified=facts["last_modified"], etag=facts["etag"], size=facts["size"],
        append_blob_committed_block_count=facts["appends"], is_append_blob_sealed=facts["sealed"],
        page_blob_sequence_number=facts["sequence"], server_encrypted=True, copy=CopyProperties(**facts["copy"]),
        content_settings=ContentSettings(facts["content_type"], **settings), # Why Hot: a block blob nobody tiered shows the account's default tier
        blob_tier=facts["tier"] or ("Hot" if facts["type"] == "BlockBlob" else None),
        archive_status=facts.get("archive_status"),
        lease=LeaseProperties(status="locked" if state in ("leased", "breaking") else "unlocked", state=state,
                              duration=duration),
        deleted=False, tag_count=len(facts["tags"]) or None, tags=facts["tags"] if tags else None)


def _bytes(data, encoding=None, length=None):
    """What upload methods take (bytes, str, a file-like object or chunks) as the bytes sent."""
    if isinstance(data, str):
        data = data.encode(encoding or "utf-8")
    elif isinstance(data, (bytes, bytearray, memoryview)):
        data = bytes(data)
    elif hasattr(data, "read"):
        data = _bytes(data.read(), encoding)
    elif hasattr(data, "__iter__") and not isinstance(data, dict):
        data = b"".join(_bytes(chunk, encoding) for chunk in data)
    else:
        raise TypeError(f"Unsupported data type: {type(data)}")
    return data if length is None else data[:length]


# Why: a metadata name goes on the wire as a header and must be a C# identifier; the service refuses others
def _metadata(metadata):
    for name, value in (metadata or {}).items():
        if not (isinstance(name, str) and name.isascii() and name.isidentifier()):
            raise error(400, "InvalidMetadata", "The metadata specified is invalid. It has characters that are not "
                                                "permitted.")
        if not isinstance(value, str):
            # Why this class: the SDK calls a string method on the value before it sends anything
            raise AttributeError(f"{type(value).__name__!r} object has no attribute 'strip': metadata values are text")
    return metadata


# Why: every `lease=` takes the lease client or its id
def _lease_id(lease):
    return getattr(lease, "id", lease)


def _conditions(kw, lease="lease"):
    """The request's conditions from the SDK's keyword arguments, with the SDK's own rules for etag/match_condition."""
    if_match, if_none_match = match_headers(kw.get("etag"), kw.get("match_condition"))
    cond = {"if_match": if_match, "if_none_match": if_none_match, "lease": _lease_id(kw.get(lease)),
            "if_modified_since": epoch(kw.get("if_modified_since")),
            "if_unmodified_since": epoch(kw.get("if_unmodified_since")), "if_tags": kw.get("if_tags_match_condition")}
    return {k: v for k, v in cond.items() if v is not None}


# Why: the copy source has its own ETag and date conditions, under source_ names
def _source_conditions(kw):
    if_match, if_none_match = match_headers(kw.get("source_etag"), kw.get("source_match_condition"),
                                            ("source_match_condition", "source_etag"))
    cond = {"if_match": if_match, "if_none_match": if_none_match,
            "if_modified_since": epoch(kw.get("source_if_modified_since")),
            "if_unmodified_since": epoch(kw.get("source_if_unmodified_since"))}
    return {k: v for k, v in cond.items() if v is not None}


def _params(**values):
    """Only what was given. Why: the request then carries, and is priced as, what the generic client's call does."""
    return {k: v for k, v in values.items() if v is not None and v != {}}


def _settings(content_settings):
    """(content type, the other headers) of a ContentSettings or None."""
    if content_settings is None:
        return _DEFAULT_TYPE, {}
    other = {n: getattr(content_settings, n) for n in ContentSettings._fields[1:]}
    return content_settings.content_type or _DEFAULT_TYPE, {k: v for k, v in other.items() if v is not None}


def _written(reply):
    """The dict every write answers."""
    return {**reply, "version_id": None, "date": reply["last_modified"]}


def _from_url(url):
    """(container, blob, snapshot) of a blob URL, its SAS ignored."""
    parts = urlsplit(url)
    container, _, blob = parts.path.lstrip("/").partition("/")
    if not parts.netloc or not container:
        raise ValueError(f"Invalid URL: {url}")
    return unquote(container), unquote(blob), parse_qs(parts.query).get("snapshot", [None])[0]


class StorageStreamDownloader:
    """What download_blob returns. Why the bytes are here already: the part answered the whole range in that call."""

    __slots__ = ("name", "container", "size", "properties", "_data", "_encoding", "_pos")

    # Why the position: read(n) and chunks() walk the content once, as the stream does
    def __init__(self, data, properties, encoding):
        self.name, self.container = properties.name, properties.container
        self.size = len(data)
        self.properties = properties
        self._data, self._encoding, self._pos = data, encoding, 0

    # Why: the call most code makes: everything that is left
    def readall(self):
        return self.read()

    # Why text when an encoding was given: the SDK's download_blob(encoding=...) returns str
    def read(self, size=-1, *, chars=None):
        rest = self._data[self._pos:]
        if chars is not None:
            text = rest.decode(self._encoding or "utf-8")[:chars]
            self._pos += len(text.encode(self._encoding or "utf-8"))
            return text
        chunk = rest if size is None or size < 0 else rest[:size]
        self._pos += len(chunk)
        return chunk.decode(self._encoding) if self._encoding else chunk

    # Why: how the docs write a download into a stream they own
    def readinto(self, stream):
        rest = self._data[self._pos:]
        self._pos = len(self._data)
        stream.write(rest)
        return len(rest)

    # Why 4 MiB pieces: the SDK's chunk size
    def chunks(self):
        for at in range(0, len(self._data), 4 << 20):
            yield self._data[at:at + (4 << 20)]

    # Why: the older SDK name, still in much code
    def content_as_bytes(self, max_concurrency=1):
        return self._data

    # Why: the older SDK name for the text of a blob
    def content_as_text(self, max_concurrency=1, encoding="UTF-8"):
        return self._data.decode(encoding)


class DelimitedTextDialect(_Model):
    """The CSV layout of query_blob."""

    _fields = ("delimiter", "quotechar", "lineterminator", "escapechar", "has_header")


class DelimitedJsonDialect(_Model):
    """One JSON object a line, for query_blob."""

    _fields = ("delimiter",)


class BlobQueryReader:
    """What query_blob returns: the matching records."""

    __slots__ = ("name", "container", "_records", "_separator")

    # Why records kept apart: records() hands them one at a time
    def __init__(self, name, container, records, separator):
        self.name, self.container = name, container
        self._records, self._separator = records, separator

    # Why: the whole result, each record ended as the service ends it
    def readall(self):
        return b"".join(r + self._separator for r in self._records)

    # Why: record by record, for code that handles each row
    def records(self):
        return iter(self._records)

    # Why: the same result into a stream of the reader's
    def readinto(self, stream):
        data = self.readall()
        stream.write(data)
        return len(data)


def _csv_format(dialect):
    """csv's arguments for a DelimitedTextDialect, the SDK's defaults where it says nothing. Why refused: csv knows
    only line ends as record separators, and another one would read as one long record."""
    ends = None if dialect is None else dialect.lineterminator
    if ends not in (None, "", "\n", "\r\n"):
        raise error(400, "InvalidQueryExpression", "Only a line end can be the record separator here")
    said = {} if dialect is None else {"delimiter": dialect.delimiter, "quotechar": dialect.quotechar,
                                       "escapechar": dialect.escapechar}
    return {"delimiter": ",", "quotechar": '"', **{k: v for k, v in said.items() if v}}


def _csv_record(values, form):
    """One output record. Why csv here too: a value holding the delimiter or a quote must stay one value."""
    out = io.StringIO()
    csv.writer(out, lineterminator="", **form).writerow("" if v is None else v for v in values)
    return out.getvalue().encode()


def _query(data, expression, input_dialect, output_dialect):
    """Query Blob Contents: the SQL subset over one CSV or JSON-lines blob. Why SQLite in memory: the runtime already
    uses it, and it reads the same SELECT ... FROM BlobStorage. Only reading is allowed, and no recursion."""
    text = data.decode("utf-8")
    as_json = isinstance(input_dialect, DelimitedJsonDialect)
    if as_json:
        records = [json.loads(line) for line in text.splitlines() if line.strip()]
        columns = list(dict.fromkeys(k for r in records for k in r))
        values = [[r.get(c) for c in columns] for r in records]
    else:
        form = _csv_format(input_dialect)
        # Why newline="": the reader itself finds the record ends, so a line end inside quotes stays in its field
        try:
            values = [row for row in csv.reader(io.StringIO(text, newline=""), **form) if row]
        except (csv.Error, TypeError) as err:
            raise error(400, "InvalidQueryExpression", f"The blob could not be read as CSV: {err}") from None
        header = input_dialect is not None and input_dialect.has_header and values
        width = max(map(len, values), default=1)
        columns = values.pop(0) if header else [f"_{i + 1}" for i in range(width)]
        values = [(v + [None] * len(columns))[:len(columns)] for v in values]
    db = sqlite3.connect(":memory:")
    try:
        names = ", ".join('"%s"' % c.replace('"', '""') for c in columns or ["_1"])
        db.execute(f"CREATE TABLE BlobStorage ({names})")
        db.executemany(f"INSERT INTO BlobStorage VALUES ({', '.join('?' * len(columns))})", values)
        db.set_authorizer(lambda action, *a: sqlite3.SQLITE_OK if action in (
            sqlite3.SQLITE_SELECT, sqlite3.SQLITE_READ, sqlite3.SQLITE_FUNCTION) else sqlite3.SQLITE_DENY)
        try:
            found = db.execute(expression)
            out = found.fetchall()
        except sqlite3.Error as err:
            raise error(400, "InvalidQueryExpression", f"The query could not be run: {err}") from None
        as_json_out = isinstance(output_dialect, DelimitedJsonDialect) or (output_dialect is None and as_json)
        if as_json_out:
            keys = [d[0] for d in found.description]
            return [json.dumps(dict(zip(keys, r))).encode() for r in out]
        # Why the input's layout by default: the service answers as the blob is written
        form = _csv_format(input_dialect if output_dialect is None else output_dialect)
        return [_csv_record(r, form) for r in out]
    finally:
        db.close()


class _Client:
    """What the four clients share. Why `_io` on a per-world subclass: (find, parts, call, new id), closures only."""

    __slots__ = ()
    account_name = "katta"
    api_version = "2025-11-05"

    # Why: the SDK's clients are context managers and are closed after use; nothing is held here
    def close(self):
        return None

    # Why: `with BlobServiceClient...() as client:` is how the samples open one
    def __enter__(self):
        return self

    # Why: nothing to release, and no error is swallowed
    def __exit__(self, *args):
        return None

    # Why: the message names the part whose file declares the container, when the client knows one
    def _refuse(self, method, where, args, kwargs):
        name = getattr(self, "container_name", None) or (args[0] if args else kwargs.get("name"))
        name = getattr(name, "name", name)
        part = self._io[0](name) if isinstance(name, str) else None
        return refusal(method, where, part, part is not None)

    # Why: resolved at the first call, as the SDK: making a client for a missing container is no error
    def _container_part(self, container):
        part = self._io[0](container)
        if part is None:
            raise error(404, "ContainerNotFound", "The specified container does not exist.")
        return part

    # Why: every container or blob call takes this road, so the bucket is always filled in
    def _send(self, container, op, params):
        return self._io[2](self._container_part(container), f"az.{op}", (), {"Bucket": container, **params})

    # Why the first Azure part: an account-wide fact is one request to the storage account
    def _account(self):
        return self._io[2](self._io[1]()[0], "az.account", (), {})

    # Why: all three clients have it in the SDK
    def get_account_information(self, **kwargs):
        return self._account()


# Why: the SDK's account client: where the docs' code starts
class BlobServiceClient(_Client):
    __slots__ = ("url", "credential")

    # Why any URL and credential: nothing connects
    def __init__(self, account_url=_ACCOUNT_URL, credential=None, **kwargs):
        self.url = account_url
        self.credential = credential or self._credential()

    # Why: the quickstart's way in; the string is ignored, there is no secret here
    @classmethod
    def from_connection_string(cls, conn_str, credential=None, **kwargs):
        return cls(_ACCOUNT_URL, credential)

    # Why: makes a client without a request, as the SDK does
    @options()
    def get_container_client(self, container):
        return self._types[1](self.url, getattr(container, "name", container))

    # Why: the shortcut from the account to one blob, also without a request
    @options("snapshot version_id")
    def get_blob_client(self, container, blob, snapshot=None, *, version_id=None):
        return self._types[2](self.url, getattr(container, "name", container), getattr(blob, "name", blob),
                              snapshot=snapshot, version_id=version_id)

    # Why: searches the whole account, so each Azure storage part is asked
    @options("results_per_page")
    def find_blobs_by_tags(self, filter_expression, **kw):
        # Why: one page of the search
        def fetch(token):
            found = [f for part in self._io[1]()
                     for f in self._io[2](part, "az.find", (), {"Where": filter_expression})["items"]]
            return _page(found, token, kw.get("results_per_page"), _filtered)
        return ItemPaged(fetch)

    # Why: nothing is configured from code, so the answer is the empty setup
    @options()
    def get_service_properties(self):
        self._account()
        return {"analytics_logging": None, "hour_metrics": None, "minute_metrics": None, "cors": [],
                "target_version": None, "delete_retention_policy": None, "static_website": None}

    # Why: replication is not simulated: always live
    @options()
    def get_service_stats(self):
        self._account()
        return {"geo_replication": {"status": "live", "last_sync_time": None}}

    # Why: code that signs URLs without an account key asks for one first
    @options("delegated_user_tid")
    def get_user_delegation_key(self, key_start_time, key_expiry_time, **kw):
        self._account()
        return UserDelegationKey(signed_oid="katta", signed_tid=kw.get("delegated_user_tid") or "katta",
                                 signed_start=key_start_time, signed_expiry=key_expiry_time, signed_service="b",
                                 signed_version=self.api_version, value="a2F0dGEtZGVsZWdhdGlvbi1rZXk=")


# Why: one tag-search row as the SDK's object
def _filtered(row):
    return FilteredBlob(container_name=row[0], name=row[1], tags=row[2])


# Why: a result already in hand, cut into the reader's page size
def _page(found, token, size, make):
    start = int(token or 0)
    end = len(found) if size is None else start + size
    return [make(f) for f in found[start:end]], (str(end) if end < len(found) else None)


# Why: the SDK's container client: the upload, download, list and batch calls
class ContainerClient(_Client):
    __slots__ = ("account_url", "container_name", "credential")

    # Why the SDK's argument order: (account_url, container_name, credential)
    def __init__(self, account_url, container_name, credential=None, **kwargs):
        if not container_name:
            raise ValueError("Please specify a container name.")
        self.account_url = account_url
        self.container_name = getattr(container_name, "name", container_name)
        self.credential = credential or self._credential()

    # Why: the docs' other way in; the string is ignored
    @classmethod
    def from_connection_string(cls, conn_str, container_name, credential=None, **kwargs):
        return cls(_ACCOUNT_URL, container_name, credential)

    # Why: code that stores a container URL opens it again with this
    @classmethod
    def from_container_url(cls, container_url, credential=None, **kwargs):
        return cls(_ACCOUNT_URL, _from_url(container_url)[0], credential)

    # Why: readers log it and pass it on
    @property
    def url(self):
        return f"{_ACCOUNT_URL}/{quote(self.container_name)}"

    # Why: container-level operations need only the container's name
    def _call(self, op, params):
        return self._send(self.container_name, op, params)

    # Why: no request: the blob may not exist yet
    @options("snapshot version_id")
    def get_blob_client(self, blob, snapshot=None, *, version_id=None):
        return self._types[2](self.account_url, self.container_name, getattr(blob, "name", blob), snapshot=snapshot,
                              version_id=version_id)

    # Why: the SDK returns the blob's client here, unlike BlobClient.upload_blob
    @options(_UPLOAD)
    def upload_blob(self, name, data, blob_type=BlobType.BLOCKBLOB, length=None, metadata=None, **kwargs):
        client = self.get_blob_client(name)
        client.upload_blob(data, blob_type, length, metadata, **kwargs)
        return client

    # Why: one line for what the blob's client does
    @options(_DOWNLOAD)
    def download_blob(self, blob, offset=None, length=None, *, encoding=None, **kwargs):
        return self.get_blob_client(blob).download_blob(offset, length, encoding=encoding, **kwargs)

    # Why: one line for what the blob's client does
    @options(f"{_COND} version_id access_tier_if_modified_since access_tier_if_unmodified_since")
    def delete_blob(self, blob, delete_snapshots=None, **kwargs):
        self.get_blob_client(blob).delete_blob(delete_snapshots, **kwargs)

    # Why each blob its own request: the service runs and bills a batch delete operation by operation
    @options(f"{_COND} delete_snapshots raise_on_any_failure")
    def delete_blobs(self, *blobs, **kwargs):
        return self._batch(blobs, kwargs, lambda client, one: client.delete_blob(
            one.pop("delete_snapshots", kwargs.get("delete_snapshots")),
            **{**{k: v for k, v in kwargs.items() if k in _COND.split()}, **one}))

    # Why: tiering jobs call it; the tier is recorded on each blob
    @options("if_tags_match_condition raise_on_any_failure rehydrate_priority")
    def set_standard_blob_tier_blobs(self, standard_blob_tier, *blobs, **kwargs):
        return self._batch(blobs, kwargs, lambda client, one: client._tier(
            standard_blob_tier or one.get("blob_tier"), one.get("lease")))

    # Why: the same batch for premium disks
    @options("if_tags_match_condition raise_on_any_failure")
    def set_premium_page_blob_tier_blobs(self, premium_page_blob_tier, *blobs, **kwargs):
        return self._batch(blobs, kwargs, lambda client, one: client._tier(
            premium_page_blob_tier or one.get("blob_tier"), one.get("lease")))

    def _batch(self, blobs, kwargs, act):
        """One operation per blob (a name, a dict or a BlobProperties); the answers, or PartialBatchErrorException."""
        if len(blobs) > 256:
            raise error(400, "ExceedsMaxBatchRequestCount", "The batch operation exceeds maximum number of allowed "
                                                            "subrequests.")
        done, failed = [], False
        for blob in blobs:
            one = dict(blob) if isinstance(blob, dict) else {"name": getattr(blob, "name", blob)}
            client = self.get_blob_client(one.pop("name"), one.pop("snapshot", None))
            # Why renamed: the batch's dict says `lease_id` where the blob's own call says `lease`
            lease = one.pop("lease_id", None)
            if lease is not None:
                one["lease"] = lease
            try:
                act(client, one)
                done.append(HttpResponse(202))
            except HttpResponseError as err:
                failed = True
                done.append(HttpResponse(err.status_code, err.error_code))
        if failed and kwargs.get("raise_on_any_failure", True):
            partial = PartialBatchErrorException("There is a partial failure in the batch operation.", None, done)
            # Why: the batch request itself was accepted
            partial.status_code = 202
            raise partial
        return iter(done)

    # Why: the common way to check a container and its lease
    @options("lease")
    def get_container_properties(self, **kw):
        facts = self._call("container", _params(LeaseId=_lease_id(kw.get("lease"))))
        state = facts["lease"][0]
        return ContainerProperties(name=facts["name"], etag=facts["etag"], last_modified=facts["last_modified"],
                                   metadata={}, lease=LeaseProperties(
                                       status="locked" if state in ("leased", "breaking") else "unlocked", state=state))

    # Why: asked before uploading in much code
    @options()
    def exists(self):
        try:
            self._call("container", {})
        except ResourceNotFoundError:
            return False
        return True

    def _list(self, prefix, include, results_per_page, delimiter, start_from, end_before, make):
        """The paged listing behind list_blobs, list_blob_names and walk_blobs."""
        include = [include] if isinstance(include, str) else list(include or ())
        show = {"metadata": "metadata" in include, "tags": "tags" in include}

        # Why: one page is one request, priced when it is reached
        def fetch(token):
            reply = self._call("list", _params(Prefix=prefix, MaxKeys=results_per_page, ContinuationToken=token,
                                               Delimiter=delimiter, StartFrom=start_from, EndBefore=end_before,
                                               Snapshots=("snapshots" in include) or None))
            # Why prefixes first: the SDK's walk gives each page's folders before its blobs
            found = sorted(reply["items"], key=lambda x: "prefix" not in x) if delimiter else reply["items"]
            items = [make(x) if "prefix" in x else make(_properties(x, **show)) for x in found]
            return items, reply["next"]
        return ItemPaged(fetch)

    # Why: the plain listing: every blob under a prefix, metadata only when included
    @options("results_per_page response_format start_from end_before")
    def list_blobs(self, name_starts_with=None, include=None, **kw):
        return self._list(name_starts_with, include, kw.get("results_per_page"), None, kw.get("start_from"),
                          kw.get("end_before"), lambda blob: blob)

    # Why: names only, for code that needs no properties
    @options("name_starts_with results_per_page response_format start_from end_before")
    def list_blob_names(self, **kw):
        return self._list(kw.get("name_starts_with"), None, kw.get("results_per_page"), None, kw.get("start_from"),
                          kw.get("end_before"), lambda blob: blob.name)

    # Why: the folder view: names up to the delimiter become prefixes
    @options("results_per_page response_format start_from end_before")
    def walk_blobs(self, name_starts_with=None, include=None, delimiter="/", **kw):
        # Why: a prefix entry becomes an iterable folder, a blob stays itself
        def make(item):
            if isinstance(item, dict):
                return BlobPrefix(item["prefix"], self.container_name, delimiter,
                                  lambda prefix: self.walk_blobs(prefix, include, delimiter, **kw))
            return item
        return self._list(name_starts_with, include, kw.get("results_per_page"), delimiter, kw.get("start_from"),
                          kw.get("end_before"), make)

    # Why: the search kept to this container
    @options("results_per_page")
    def find_blobs_by_tags(self, filter_expression, **kw):
        # Why: one page of the search
        def fetch(token):
            found = self._call("find", {"Where": filter_expression})["items"]
            return _page(found, token, kw.get("results_per_page"), _filtered)
        return ItemPaged(fetch)

    # Why: locks the container against deletion, as the SDK offers
    @options("if_modified_since if_unmodified_since")
    def acquire_lease(self, lease_duration=-1, lease_id=None, **kwargs):
        lease = self._types[3](self, lease_id)
        lease.acquire(lease_duration, **kwargs)
        return lease

    # Why: a container lease names no blob
    def _lease(self, params):
        return self._call("lease", params)


class PartialBatchErrorException(HttpResponseError):
    """Some operations of a batch failed; `parts` holds every answer."""

    # Why the SDK's arguments: (message, response, parts)
    def __init__(self, message, response, parts):
        super().__init__(message, response)
        self.parts = parts


# Why: the SDK's client for one blob: everything about its content and state
class BlobClient(_Client):
    __slots__ = ("account_url", "container_name", "blob_name", "snapshot", "version_id", "credential")

    # Why the SDK's argument order: (account_url, container_name, blob_name, snapshot, credential)
    def __init__(self, account_url, container_name, blob_name, snapshot=None, credential=None, version_id=None,
                 **kwargs):
        if not (container_name and blob_name):
            raise ValueError("Please specify a container name and blob name.")
        self.account_url = account_url
        self.container_name = getattr(container_name, "name", container_name)
        self.blob_name = str(blob_name).strip("/")
        self.snapshot = snapshot.get("snapshot") if isinstance(snapshot, dict) else snapshot
        self.version_id = version_id
        self.credential = credential or self._credential()

    # Why: the docs' other way in; the string is ignored
    @classmethod
    def from_connection_string(cls, conn_str, container_name, blob_name, snapshot=None, credential=None, **kwargs):
        return cls(_ACCOUNT_URL, container_name, blob_name, snapshot, credential)

    # Why: code that stored a blob URL opens it again with this
    @classmethod
    def from_blob_url(cls, blob_url, credential=None, snapshot=None, **kwargs):
        container, blob, taken = _from_url(blob_url)
        return cls(_ACCOUNT_URL, container, blob, snapshot or taken, credential)

    # Why: copy calls and links are made from it, so it must parse back
    @property
    def url(self):
        tail = "" if self.snapshot is None else f"?snapshot={self.snapshot}"
        return f"{_ACCOUNT_URL}/{quote(self.container_name)}/{quote(self.blob_name, safe='~/')}{tail}"

    # Why: one place for the version refusal and for dropping what was not given
    def _call(self, op, version_id=None, **params):
        if version_id or self.version_id:
            # Why not found: versioning cannot be turned on in the simulated storage, so no version exists
            raise error(404, "BlobNotFound", "The specified blob does not exist (versioning is off).")
        return self._send(self.container_name, op, {"Key": self.blob_name, **_params(**params)})

    # ---- whole blobs --------------------------------------------------------------------------------------------
    @options(_UPLOAD)
    def upload_blob(self, data, blob_type=BlobType.BLOCKBLOB, length=None, metadata=None, **kw):
        kind = BlobType(blob_type)
        overwrite = kw.get("overwrite", False)
        cond = _conditions(kw)
        # Why only when no condition was given: the SDK adds If-None-Match "*" exactly then
        if not overwrite and kind != BlobType.APPENDBLOB and not cond.keys() - {"lease"}:
            cond["if_none_match"] = "*"
        content_type, settings = _settings(kw.get("content_settings"))
        body = _bytes(data, kw.get("encoding"), length)
        reply = self._call("put", Body=body, ContentType=content_type, Metadata=_metadata(metadata), Cond=cond,
                           Settings=settings, Tags=kw.get("tags"), Tier=kw.get("standard_blob_tier"),
                           Type=None if kind == BlobType.BLOCKBLOB else kind.value,
                           Append=(kind == BlobType.APPENDBLOB and not overwrite) or None,
                           MaxSize=kw.get("maxsize_condition"))
        return _written(reply)

    # Why: a whole blob or a byte range
    @options(_DOWNLOAD)
    def download_blob(self, offset=None, length=None, *, encoding=None, **kw):
        if length is not None and offset is None:
            raise ValueError("Offset value must not be None if length is set.")
        reply = self._call("get", kw.get("version_id"), Snapshot=self.snapshot, Offset=offset, Length=length,
                           Cond=_conditions(kw))
        data = reply.pop("Body")
        return StorageStreamDownloader(data, _properties(reply, tags=False), encoding)

    # Why: size, ETag, metadata and lease without the content
    @options(f"{_COND} cpk version_id")
    def get_blob_properties(self, **kw):
        return _properties(self._call("head", kw.get("version_id"), Snapshot=self.snapshot, Cond=_conditions(kw)))

    # Why: a HEAD that answers no instead of raising
    @options("version_id")
    def exists(self, **kw):
        try:
            self._call("head", kw.get("version_id"), Snapshot=self.snapshot)
        except ResourceNotFoundError:
            return False
        return True

    # Why: unlike S3, deleting what is not there is an error
    @options(f"{_COND} version_id access_tier_if_modified_since access_tier_if_unmodified_since")
    def delete_blob(self, delete_snapshots=None, **kw):
        self._call("delete", kw.get("version_id"), Snapshot=self.snapshot, DeleteSnapshots=delete_snapshots,
                   Cond=_conditions(kw))

    # Why a head: without soft delete (off by default) nothing deleted comes back; an existing blob is left as it is
    @options()
    def undelete_blob(self):
        self._call("head")

    # ---- metadata, headers, tags, tiers, snapshots ----------------------------------------------------------------
    @options(f"{_COND} {_CPK}")
    def set_blob_metadata(self, metadata=None, **kw):
        return _written(self._send(self.container_name, "update", {
            "Key": self.blob_name, "Metadata": dict(_metadata(metadata) or {}), **_params(Cond=_conditions(kw))}))

    # Why: replaces all the headers: one left out is cleared
    @options(_COND)
    def set_http_headers(self, content_settings=None, **kw):
        content_type, settings = _settings(content_settings)
        return _written(self._send(self.container_name, "update", {
            "Key": self.blob_name, "Settings": settings, "ContentType": content_type,
            **_params(Cond=_conditions(kw))}))

    # Why: tags are read apart from properties
    @options(f"{_COND} version_id")
    def get_blob_tags(self, **kw):
        return self._call("tags", kw.get("version_id"), Cond=_conditions(kw))["tags"]

    # Why: tags change no ETag
    @options(f"{_COND} version_id validate_content")
    def set_blob_tags(self, tags=None, **kw):
        return _written(self._send(self.container_name, "update", {
            "Key": self.blob_name, "Tags": dict(tags or {}), **_params(Cond=_conditions(kw))}))

    # Why: the batch tier calls go through each blob, and a leased one is written only with its lease
    def _tier(self, tier, lease=None):
        self._call("update", Tier=getattr(tier, "value", tier), Cond=_params(lease=_lease_id(lease)))

    # Why a run-time call: archiving code moves single blobs, and an archived one cannot be read until rehydrated
    @options("lease if_tags_match_condition version_id rehydrate_priority")
    def set_standard_blob_tier(self, standard_blob_tier, **kw):
        self._tier(standard_blob_tier, kw.get("lease"))

    # Why: keeps the current content under a name that later writes leave alone
    @options(f"{_COND} {_CPK}")
    def create_snapshot(self, metadata=None, **kw):
        return self._call("snapshot", Metadata=metadata, Cond=_conditions(kw))

    # ---- copy ---------------------------------------------------------------------------------------------------
    def _source(self, url, offset=None, length=None, cond=None):
        """The bytes and facts a "from URL" operation reads: a blob of a container on the canvas."""
        container, blob, snapshot = _from_url(url)
        part = self._io[0](container)
        if part is None:
            raise error(404, "CannotVerifyCopySource", "The source must be a blob of a container of your design.")
        return self._io[2](part, "az.get", (), {"Bucket": container, "Key": blob, **_params(
            Snapshot=snapshot, Offset=offset, Length=length, Cond=cond)})

    def _copy(self, url, metadata, tags, tier, cond, source_cond, content_settings=None, properties=True):
        """Within one part one request; from another part the bytes are read, then written. `properties`: whether the
        source's metadata and HTTP headers come along (Put Blob From URL, x-ms-copy-source-blob-properties)."""
        container, blob, snapshot = _from_url(url)
        if self._io[0](container) == self._container_part(self.container_name):
            reply = self._call("copy", SourceBucket=container, SourceKey=blob, SourceSnapshot=snapshot, Url=url,
                               Metadata=metadata, Tags=tags, Tier=tier, Cond=cond, SourceCond=source_cond,
                               SourceProperties=None if properties else False)
        else:
            source = self._source(url, cond=source_cond)
            if properties:
                kept = {"ContentType": source["content_type"], "Settings": source["settings"],
                        "Metadata": metadata or source["metadata"]}
            else:
                kept = {"ContentType": _DEFAULT_TYPE, "Metadata": metadata}
            reply = self._call("put", Body=source["Body"], Tags=tags, Cond=cond, Tier=tier, **kept)
            reply.update(copy_id="copy-across-parts", copy_status="success")
        if content_settings is not None:
            content_type, settings = _settings(content_settings)
            reply.update(self._call("update", Settings=settings, ContentType=content_type))
        return reply

    # Why: a server-side copy: the reader's code carries no bytes
    @options(f"{_COND} {_SOURCE} tags destination_lease requires_sync standard_blob_tier premium_page_blob_tier "
             "source_authorization source_token_intent rehydrate_priority seal_destination_blob immutability_policy "
             "legal_hold source_lease source_if_tags_match_condition cpk encryption_scope")
    def start_copy_from_url(self, source_url, metadata=None, incremental_copy=False, **kw):
        reply = self._copy(source_url, metadata, kw.get("tags"), kw.get("standard_blob_tier"),
                           _conditions(kw, "destination_lease"), _source_conditions(kw))
        return {k: reply[k] for k in ("copy_id", "copy_status", "etag", "last_modified")}

    # Why always refused: a copy is complete when start_copy_from_url returns
    @options("lease")
    def abort_copy(self, copy_id, **kw):
        self._call("head")
        raise error(409, "NoPendingCopyOperation", "There is currently no pending copy operation.")

    # Why: the copy that answers when it is done
    @options(f"{_COND} {_SOURCE} {_CPK} overwrite include_source_blob_properties tags source_content_md5 "
             "destination_lease content_settings source_cpk standard_blob_tier source_authorization "
             "source_token_intent metadata")
    def upload_blob_from_url(self, source_url, **kw):
        cond = _conditions(kw, "destination_lease")
        if not kw.get("overwrite", False) and not cond.keys() - {"lease"}:
            cond["if_none_match"] = "*"
        reply = self._copy(source_url, kw.get("metadata"), kw.get("tags"), kw.get("standard_blob_tier"), cond,
                           _source_conditions(kw), kw.get("content_settings"),
                           kw.get("include_source_blob_properties", True))
        return _written({k: reply[k] for k in ("etag", "last_modified")})

    # ---- block blobs ----------------------------------------------------------------------------------------------
    @options(f"{_CPK} validate_content lease encoding")
    def stage_block(self, block_id, data, length=None, **kw):
        return self._call("stage", BlockId=str(block_id), Body=_bytes(data, kw.get("encoding"), length),
                          Cond=_conditions(kw))

    # Why: assembles a large blob from other blobs
    @options(f"{_CPK} lease source_content_md5 source_cpk source_authorization source_token_intent")
    def stage_block_from_url(self, block_id, source_url, source_offset=None, source_length=None, **kw):
        data = self._source(source_url, source_offset, source_length)["Body"]
        return self._call("stage", BlockId=str(block_id), Body=data, Cond=_conditions(kw))

    # Why: makes the staged blocks the blob, atomically
    @options(f"{_COND} {_CPK} tags validate_content immutability_policy legal_hold standard_blob_tier")
    def commit_block_list(self, block_list, content_settings=None, metadata=None, **kw):
        blocks = [(b.id, BlockState(b.state).value) if isinstance(b, BlobBlock) else (str(b), "Latest")
                  for b in block_list]
        content_type, settings = _settings(content_settings)
        return _written(self._send(self.container_name, "commit", {
            "Key": self.blob_name, "Blocks": blocks, "ContentType": content_type,
            **_params(Metadata=metadata, Settings=settings, Tags=kw.get("tags"), Cond=_conditions(kw),
                      Tier=kw.get("standard_blob_tier"))}))

    # Why: a resumed upload asks which blocks it already has
    @options("lease if_tags_match_condition")
    def get_block_list(self, block_list_type="committed", **kw):
        reply = self._call("blocks", Which=str(getattr(block_list_type, "value", block_list_type)).lower(),
                           Cond=_conditions(kw))
        return ([BlobBlock(b, BlockState.COMMITTED, n) for b, n in reply["committed"]],
                [BlobBlock(b, BlockState.UNCOMMITTED, n) for b, n in reply["uncommitted"]])

    # ---- append blobs ---------------------------------------------------------------------------------------------
    @options(f"{_COND} {_CPK} tags immutability_policy legal_hold")
    def create_append_blob(self, content_settings=None, metadata=None, **kw):
        content_type, settings = _settings(content_settings)
        return _written(self._call("put", Body=b"", ContentType=content_type, Metadata=metadata, Settings=settings,
                                   Type="AppendBlob", Cond=_conditions(kw), Tags=kw.get("tags")))

    # Why: the append blob's one write: logs and event files
    @options(f"{_COND} {_CPK} validate_content maxsize_condition appendpos_condition encoding")
    def append_block(self, data, length=None, **kw):
        return _written(self._send(self.container_name, "append", {
            "Key": self.blob_name, "Body": _bytes(data, kw.get("encoding"), length),
            **_params(AppendPosition=kw.get("appendpos_condition"), MaxSize=kw.get("maxsize_condition"),
                      Cond=_conditions(kw))}))

    # Why: appends another blob's bytes
    @options(f"{_COND} {_SOURCE} {_CPK} source_content_md5 maxsize_condition appendpos_condition source_cpk "
             "source_authorization source_token_intent")
    def append_block_from_url(self, copy_source_url, source_offset=None, source_length=None, **kw):
        data = self._source(copy_source_url, source_offset, source_length, _source_conditions(kw))["Body"]
        return _written(self._send(self.container_name, "append", {
            "Key": self.blob_name, "Body": data,
            **_params(AppendPosition=kw.get("appendpos_condition"), MaxSize=kw.get("maxsize_condition"),
                      Cond=_conditions(kw))}))

    # Why: closes a finished log against more appends
    @options("appendpos_condition lease etag match_condition if_modified_since if_unmodified_since")
    def seal_append_blob(self, **kw):
        return _written(self._call("seal", AppendPosition=kw.get("appendpos_condition"), Cond=_conditions(kw)))

    # ---- page blobs -----------------------------------------------------------------------------------------------
    @options(f"{_COND} {_CPK} immutability_policy legal_hold")
    def create_page_blob(self, size, content_settings=None, metadata=None, premium_page_blob_tier=None, tags=None,
                         sequence_number=None, **kw):
        content_type, settings = _settings(content_settings)
        return _written(self._call("put", Body=b"", ContentType=content_type, Metadata=metadata, Settings=settings,
                                   Type="PageBlob", Size=size, Cond=_conditions(kw), Tags=tags,
                                   Tier=getattr(premium_page_blob_tier, "value", premium_page_blob_tier),
                                   Sequence=sequence_number))

    # Why: writing and clearing are one request with or without a body
    def _page(self, offset, length, data, kw):
        return _written(self._send(self.container_name, "page", {
            "Key": self.blob_name, "Offset": offset, "Length": length,
            **_params(Body=data, Cond=_conditions(kw),
                      **{f"Sequence_{n}": kw.get(f"if_sequence_number_{n}") for n in ("lte", "lt", "eq")})}))

    # Why: random writes into a page blob
    @options(f"{_COND} {_CPK} {_SEQUENCE} validate_content encoding")
    def upload_page(self, page, offset, length, **kw):
        return self._page(offset, length, _bytes(page, kw.get("encoding")), kw)

    # Why: frees pages
    @options(f"{_COND} {_CPK} {_SEQUENCE}")
    def clear_page(self, offset, length, **kw):
        return self._page(offset, length, None, kw)

    # Why: pages copied from another blob
    @options(f"{_COND} {_SOURCE} {_CPK} {_SEQUENCE} source_content_md5 source_cpk source_authorization "
             "source_token_intent")
    def upload_pages_from_url(self, source_url, offset, length, source_offset, **kw):
        data = self._source(source_url, source_offset, length, _source_conditions(kw))["Body"]
        return self._page(offset, length, data, kw)

    # Why: the three range calls are one request with different shapes
    def _ranges(self, offset, length, previous, kw):
        if length is not None and offset is None:
            raise ValueError("Offset value must not be None if length is set.")
        previous = previous.get("snapshot") if isinstance(previous, dict) else previous
        reply = self._call("ranges", Offset=offset, Length=length, Previous=previous, Cond=_conditions(kw),
                           Snapshot=self.snapshot)
        # Why end - 1: the service's ranges include their last byte
        return tuple([{"start": a, "end": b - 1} for a, b in reply[k]] for k in ("ranges", "cleared"))

    # Why: which bytes hold data
    @options(_COND)
    def get_page_ranges(self, offset=None, length=None, previous_snapshot_diff=None, **kw):
        return self._ranges(offset, length, previous_snapshot_diff, kw)

    # Why: the paged form of get_page_ranges
    @options(f"{_COND} results_per_page")
    def list_page_ranges(self, *, offset=None, length=None, previous_snapshot=None, **kw):
        # Why: one page of ranges
        def fetch(token):
            written, cleared = self._ranges(offset, length, previous_snapshot, kw)
            found = sorted([(r["start"], r["end"], False) for r in written]
                           + [(r["start"], r["end"], True) for r in cleared])
            return _page(found, token, kw.get("results_per_page"),
                         lambda r: PageRange(start=r[0], end=r[1], cleared=r[2]))
        return ItemPaged(fetch)

    # Why: incremental backup: what changed since a snapshot URL
    @options("lease etag match_condition if_modified_since if_unmodified_since")
    def get_page_range_diff_for_managed_disk(self, previous_snapshot_url, offset=None, length=None, **kw):
        return self._ranges(offset, length, _from_url(previous_snapshot_url)[2], kw)

    # Why: a page blob grows or shrinks
    @options(f"{_COND} premium_page_blob_tier")
    def resize_blob(self, size, **kw):
        return _written(self._call("resize", Size=size, Cond=_conditions(kw)))

    # ---- query and lease --------------------------------------------------------------------------------------------
    @options(f"{_COND} cpk")
    def query_blob(self, query_expression, on_error=None, blob_format=None, output_format=None, **kw):
        reply = self._call("query", Snapshot=self.snapshot, Cond=_conditions(kw))
        records = _query(reply["Body"], query_expression, blob_format, output_format)
        return BlobQueryReader(self.blob_name, self.container_name, records, b"\n")

    # Why: a lock other writers must respect
    @options("if_modified_since if_unmodified_since etag match_condition if_tags_match_condition")
    def acquire_lease(self, lease_duration=-1, lease_id=None, **kwargs):
        lease = self._types[3](self, lease_id)
        lease.acquire(lease_duration, **kwargs)
        return lease

    # Why: a blob lease carries the blob's name
    def _lease(self, params):
        return self._call("lease", **params)


class BlobLeaseClient:
    """A lease on a blob or a container: `.id` is what writes pass as `lease=`."""

    __slots__ = ("_client", "id", "etag", "last_modified")

    # Why the id from the world's seed: the same test gives the same ids
    def __init__(self, client, lease_id=None):
        self._client = client
        self.id = str(lease_id or self._new_id())
        self.etag = self.last_modified = None

    # Why: `with blob.acquire_lease() as lease:` holds it for the block
    def __enter__(self):
        return self

    # Why release on the way out: the SDK's lease client does
    def __exit__(self, *args):
        self.release()

    # Why: every lease action sends the id and keeps the answer's version
    def _do(self, action, kw, **more):
        reply = self._client._lease({"Action": action, "LeaseId": self.id, **more, **_params(Cond=_conditions(kw))})
        self.etag, self.last_modified = reply["etag"], reply["last_modified"]
        return reply

    # Why: also used to take a released lease again
    @options(_LEASE_COND)
    def acquire(self, lease_duration=-1, **kw):
        self._do("acquire", kw, Duration=lease_duration)

    # Why: keeps a short lease while the work goes on
    @options(_LEASE_COND)
    def renew(self, **kw):
        self._do("renew", kw)

    # Why: frees the blob at once
    @options(_LEASE_COND)
    def release(self, **kw):
        self._do("release", kw)

    # Why: hands the lease to another holder's id
    @options(_LEASE_COND)
    def change(self, proposed_lease_id, **kw):
        self._do("change", kw, Proposed=proposed_lease_id)
        self.id = proposed_lease_id

    # Why: ends somebody else's lease; returns the seconds left of it
    @options("if_modified_since if_unmodified_since if_tags_match_condition")
    def break_lease(self, lease_break_period=None, **kw):
        more = {} if lease_break_period is None else {"Period": lease_break_period}
        return self._do("break", kw, **more)["time"]


# ---- SAS ---------------------------------------------------------------------------------------------------------
class _Permissions:
    """Why a string of letters: a SAS token names permissions so, in the service's order."""

    _letters = ()

    # Why keywords: BlobSasPermissions(read=True, write=True)
    def __init__(self, *args, **kwargs):
        given = [name for name, _ in self._letters]
        values = {**dict(zip(given, args)), **kwargs}
        unknown = set(values) - set(given)
        if unknown:
            raise TypeError(f"{type(self).__name__} got an unexpected keyword argument {sorted(unknown)[0]!r}")
        for name in given:
            setattr(self, name, bool(values.get(name, False)))

    # Why: the SAS carries the letters
    def __str__(self):
        return "".join(letter for name, letter in self._letters if getattr(self, name))


# Why: what a blob SAS may allow
class BlobSasPermissions(_Permissions):
    _letters = (("read", "r"), ("write", "w"), ("delete", "d"), ("delete_previous_version", "x"), ("tag", "t"),
                ("add", "a"), ("create", "c"), ("permanent_delete", "y"), ("move", "m"), ("execute", "e"),
                ("set_immutability_policy", "i"))


# Why: what a container SAS may allow
class ContainerSasPermissions(_Permissions):
    _letters = (("read", "r"), ("write", "w"), ("delete", "d"), ("list", "l"), ("delete_previous_version", "x"),
                ("tag", "t"), ("add", "a"), ("create", "c"), ("permanent_delete", "y"), ("move", "m"),
                ("execute", "e"), ("set_immutability_policy", "i"), ("filter_by_tags", "f"))


def _sas(resource, path, account_key, user_delegation_key, permission, expiry, start, policy_id, ip):
    """The query string of a shared access signature. Why signed for real (HMAC-SHA256) though nothing checks it: it
    is deterministic and looks and changes as the SDK's does."""
    key = account_key or getattr(user_delegation_key, "value", None)
    if not key:
        raise ValueError("Either user_delegation_key or account_key must be provided.")
    if not policy_id and (permission is None or expiry is None):
        raise ValueError("'permission' and 'expiry' must be provided when not using a stored access policy.")

    # Why: a SAS writes times in this one form, and a string is taken as given
    def moment(value):
        return None if value is None else value if isinstance(value, str) else value.strftime("%Y-%m-%dT%H:%M:%SZ")

    fields = [("st", moment(start)), ("se", moment(expiry)), ("sp", None if permission is None else str(permission)),
              ("sip", ip), ("si", policy_id), ("sv", "2025-11-05"), ("sr", resource)]
    fields = [(k, v) for k, v in fields if v is not None]
    signed = "\n".join([path] + [v for _, v in fields])
    signature = base64.b64encode(hmac.new(str(key).encode(), signed.encode(), hashlib.sha256).digest()).decode()
    return "&".join(f"{k}={quote(str(v), safe='')}" for k, v in fields + [("sig", signature)])


# Why: the helper the docs use to hand out a link to one blob
def generate_blob_sas(account_name, container_name, blob_name, snapshot=None, account_key=None,
                      user_delegation_key=None, permission=None, expiry=None, start=None, policy_id=None, ip=None,
                      **kwargs):
    return _sas("bs" if snapshot else "b", f"/blob/{account_name}/{container_name}/{blob_name}", account_key,
                user_delegation_key, permission, expiry, start, policy_id, ip)


# Why: the same for a whole container
def generate_container_sas(account_name, container_name, account_key=None, user_delegation_key=None, permission=None,
                           expiry=None, start=None, policy_id=None, ip=None, **kwargs):
    return _sas("c", f"/blob/{account_name}/{container_name}", account_key, user_delegation_key, permission, expiry,
                start, policy_id, ip)


# ---- the management operations -------------------------------------------------------------------------------------
management(BlobServiceClient, "create_container delete_container list_containers set_service_properties "
                              "undelete_container", _WHERE)
management(ContainerClient, "create_container delete_container get_container_access_policy "
                            "set_container_access_policy set_container_metadata", _WHERE)
management(BlobClient, "delete_immutability_policy set_immutability_policy set_legal_hold set_premium_page_blob_tier "
                       "set_sequence_number", _WHERE)


def build(find, parts, call, new_id, credential):
    """The clients of one world. Why subclasses per world: the road to the parts is a class attribute, and the reader
    cannot change a class they did not write."""
    io = (find, parts, call)
    classes = []
    for base in (BlobServiceClient, ContainerClient, BlobClient):
        classes.append(type(base.__name__, (base,), {"__slots__": (), "_io": io,
                                                     "_credential": staticmethod(credential)}))
    lease = type("BlobLeaseClient", (BlobLeaseClient,), {"__slots__": (), "_new_id": staticmethod(new_id)})
    classes.append(lease)
    for cls in classes[:3]:
        cls._types = tuple(classes)
    return {cls.__name__: cls for cls in classes}


# Why one list: these need no world, so every world hands out the same objects
PLAIN = (BlobType, BlockState, StandardBlobTier, PremiumPageBlobTier, ContentSettings, BlobBlock, BlobProperties,
         ContainerProperties, BlobPrefix, PageRange, FilteredBlob, UserDelegationKey, StorageStreamDownloader,
         DelimitedTextDialect, DelimitedJsonDialect, BlobQueryReader, BlobSasPermissions, ContainerSasPermissions,
         generate_blob_sas, generate_container_sas, PartialBatchErrorException)
