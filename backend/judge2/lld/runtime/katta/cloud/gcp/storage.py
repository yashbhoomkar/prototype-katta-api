"""`from katta.gcp import storage`: google-cloud-storage's Client, Bucket and Blob over the object-storage parts.

Why this shape: class names, method names, arguments, returned objects, preconditions and errors are the SDK's
(google-cloud-storage 3.18.2, read 2026-12-23), so the docs' code runs with only its import lines changed. A bucket is
one declared under `buckets:` in the part's file. Each request is one call to the part (parts/blob_gcs.py).
"""

import base64
import datetime as _dt
import hashlib
import json
from urllib.parse import quote, urlsplit

from . import common, errors

_URL = "https://storage.googleapis.com"
# Why these: what code may set on a blob and send with patch, update or an upload
_WRITABLE = ("content_type", "metadata", "content_encoding", "content_disposition", "content_language",
             "cache_control", "custom_time", "storage_class", "temporary_hold", "event_based_hold")
_READ_ONLY = ("generation", "metageneration", "size", "etag", "md5_hash", "updated", "time_created",
              "component_count", "soft_delete_time", "hard_delete_time")
# Why the SDK's default: BlobReader asks for this much at a time
_CHUNK = 40 * 1024 * 1024
# Why 604800: a V4 signature lasts at most seven days; 1000: the most requests one batch holds
_V4_MAX_S, _BATCH_MAX = 604_800, 1000
_WHERE = ("declare buckets under `buckets:` in {part}.yaml; access, lifecycle, website, logging, notifications and "
          "retention are settings of the part on the canvas or in that file")
_NO_FILES = "there are no files here: use download_as_bytes() / upload_from_string() (or a file object of your own)"


def _cond(**given):
    """The request's preconditions, only those given. Why sets for ETags: the SDK takes one string or a set."""
    out = {}
    for name, value in given.items():
        if value is not None:
            out[name] = ({value} if isinstance(value, str) else set(value)) if "etag" in name else int(value)
    return out


def _params(**values):
    """Only what was given. Why: the request then carries, and is priced as, what it says."""
    return {k: v for k, v in values.items() if v is not None and v != {} and v is not False}


def _data(data):
    if isinstance(data, str):
        return data.encode("utf-8")
    if isinstance(data, (bytes, bytearray, memoryview)):
        return bytes(data)
    raise TypeError(f"data must be bytes or str, not {type(data).__name__}")


def _from_uri(uri):
    """(bucket, object) of a gs:// URI."""
    parts = urlsplit(str(uri))
    if parts.scheme != "gs" or not parts.netloc:
        raise ValueError("URI scheme must be gs")
    return parts.netloc, str(uri)[5:].partition("/")[2]


def _charset(content_type):
    for piece in (content_type or "").split(";")[1:]:
        key, _, value = piece.strip().partition("=")
        if key.lower() == "charset":
            return value
    return "utf-8"


def _property(name, writable):
    """One blob property: what the service last said, or what the code set and has not sent yet."""

    def get(self):
        value = self._changes[name] if name in self._changes else self._properties.get(name)
        # Why a copy: the SDK's metadata property hands out a copy too, and the stored one must not change by it
        return dict(value) if isinstance(value, dict) else value

    def put(self, value):
        self._changes[name] = dict(value) if isinstance(value, dict) else value

    return property(get, put if writable else None)


class Blob:
    """google.cloud.storage.Blob. Its properties are None until the service told them (get_blob, reload, upload,
    listing), as in the SDK."""

    # Why the SDK's argument order: Blob("name", bucket)
    def __init__(self, name, bucket, chunk_size=None, encryption_key=None, kms_key_name=None, generation=None):
        if not isinstance(name, str):
            raise TypeError("Blob name must be a string")
        self.name, self.bucket = name, bucket
        self.chunk_size, self.encryption_key, self.kms_key_name = chunk_size, encryption_key, kms_key_name
        self._properties = {"generation": None if generation is None else int(generation)}
        self._changes = {}

    @classmethod
    def from_string(cls, uri, client=None):
        bucket, name = _from_uri(uri)
        return cls(name, Bucket(client, bucket))

    from_uri = from_string

    @property
    def client(self):
        return self.bucket.client

    @property
    def id(self):
        return None if self.generation is None else f"{self.bucket.name}/{self.name}/{self.generation}"

    @property
    def path(self):
        return f"/b/{self.bucket.name}/o/{quote(self.name, safe='')}"

    @property
    def public_url(self):
        return f"{_URL}/{self.bucket.name}/{quote(self.name, safe='/~')}"

    @property
    def self_link(self):
        return f"{_URL}/storage/v1{self.path}"

    @property
    def media_link(self):
        return f"{_URL}/download/storage/v1{self.path}?generation={self.generation}&alt=media"

    @property
    def crc32c(self):
        """Computed when asked, from the object's bytes: nothing else needs it."""
        if self.generation is None or "size" not in self._properties:
            return None
        return base64.b64encode(_crc32c(self.client._send(self.bucket.name, "get", self._request())["Body"])
                                .to_bytes(4, "big")).decode("ascii")

    @property
    def time_deleted(self):
        return self.soft_delete_time

    owner = acl = None

    def __repr__(self):
        return f"<Blob: {self.bucket.name}, {self.name}, {self.generation}>"

    def _refuse(self, method, where, args, kwargs):
        return self.bucket._refuse(method, where, args, kwargs)

    def _load(self, props):
        self._properties = dict(props)
        self._changes = {}

    def _request(self, cond=None, **more):
        """A request naming this blob. Why the generation: a blob that was loaded asks for that generation, as the
        SDK does, so an overwritten object reads as not found."""
        return _params(Key=self.name, Generation=self.generation, Cond=cond or None, **more)

    def _later(self, op, params, done):
        """Send now, or keep for the client's open batch."""
        client = self.client
        if client._batches:
            client._batches[-1]._add(self.bucket.name, op, params, done)
        else:
            done(client._send(self.bucket.name, op, params))

    # ---- metadata ----------------------------------------------------------------------------------------------------
    def exists(self, client=None, if_etag_match=None, if_etag_not_match=None, if_generation_match=None,
               if_generation_not_match=None, if_metageneration_match=None, if_metageneration_not_match=None,
               timeout=60, retry=None, soft_deleted=None):
        cond = _cond(if_etag_match=if_etag_match, if_etag_not_match=if_etag_not_match,
                     if_generation_match=if_generation_match, if_generation_not_match=if_generation_not_match,
                     if_metageneration_match=if_metageneration_match,
                     if_metageneration_not_match=if_metageneration_not_match)
        try:
            self.client._send(self.bucket.name, "head", self._request(cond, SoftDeleted=soft_deleted))
        except errors.NotFound:
            return False
        return True

    def reload(self, client=None, projection="noAcl", if_etag_match=None, if_etag_not_match=None,
               if_generation_match=None, if_generation_not_match=None, if_metageneration_match=None,
               if_metageneration_not_match=None, timeout=60, retry=None, soft_deleted=None):
        cond = _cond(if_etag_match=if_etag_match, if_etag_not_match=if_etag_not_match,
                     if_generation_match=if_generation_match, if_generation_not_match=if_generation_not_match,
                     if_metageneration_match=if_metageneration_match,
                     if_metageneration_not_match=if_metageneration_not_match)
        self._later("head", self._request(cond, SoftDeleted=soft_deleted), self._load)

    def patch(self, client=None, if_generation_match=None, if_generation_not_match=None, if_metageneration_match=None,
              if_metageneration_not_match=None, timeout=60, retry=None, override_unlocked_retention=False):
        """Send what the code set; metadata keys are merged."""
        cond = _cond(if_generation_match=if_generation_match, if_generation_not_match=if_generation_not_match,
                     if_metageneration_match=if_metageneration_match,
                     if_metageneration_not_match=if_metageneration_not_match)
        self._later("patch", {**self._request(cond), "Changes": dict(self._changes)}, self._load)

    def update(self, client=None, if_generation_match=None, if_generation_not_match=None, if_metageneration_match=None,
               if_metageneration_not_match=None, timeout=60, retry=None, override_unlocked_retention=False):
        """Send every writable property; metadata is replaced."""
        cond = _cond(if_generation_match=if_generation_match, if_generation_not_match=if_generation_not_match,
                     if_metageneration_match=if_metageneration_match,
                     if_metageneration_not_match=if_metageneration_not_match)
        changes = {n: getattr(self, n) for n in _WRITABLE if n in self._changes or n in self._properties}
        self._later("patch", {**self._request(cond), "Changes": changes, "Replace": True}, self._load)

    def delete(self, client=None, if_generation_match=None, if_generation_not_match=None, if_metageneration_match=None,
               if_metageneration_not_match=None, timeout=60, retry=None):
        cond = _cond(if_generation_match=if_generation_match, if_generation_not_match=if_generation_not_match,
                     if_metageneration_match=if_metageneration_match,
                     if_metageneration_not_match=if_metageneration_not_match)
        self._later("delete", self._request(cond), lambda reply: None)

    # ---- upload --------------------------------------------------------------------------------------------------------
    def _upload(self, data, content_type, cond):
        settings = {k: v for k, v in self._changes.items() if k not in ("content_type", "metadata")}
        metadata = self.metadata
        reply = self.client._send(self.bucket.name, "put",
                                  {"Key": self.name, "Body": data, "ContentType": content_type,
                                   **_params(Metadata=metadata, Settings=settings, Cond=cond)})
        self._load(reply)

    def upload_from_string(self, data, content_type="text/plain", client=None, predefined_acl=None,
                           if_generation_match=None, if_generation_not_match=None, if_metageneration_match=None,
                           if_metageneration_not_match=None, timeout=60, checksum="auto", retry=None,
                           crc32c_checksum_value=None):
        self._upload(_data(data), content_type or self.content_type or "application/octet-stream",
                     _cond(if_generation_match=if_generation_match, if_generation_not_match=if_generation_not_match,
                           if_metageneration_match=if_metageneration_match,
                           if_metageneration_not_match=if_metageneration_not_match))

    def upload_from_file(self, file_obj, rewind=False, size=None, content_type=None, client=None, predefined_acl=None,
                         if_generation_match=None, if_generation_not_match=None, if_metageneration_match=None,
                         if_metageneration_not_match=None, timeout=60, checksum="auto", retry=None,
                         crc32c_checksum_value=None):
        if rewind:
            file_obj.seek(0)
        data = _data(file_obj.read() if size is None else file_obj.read(size))
        self._upload(data, content_type or self.content_type or "application/octet-stream",
                     _cond(if_generation_match=if_generation_match, if_generation_not_match=if_generation_not_match,
                           if_metageneration_match=if_metageneration_match,
                           if_metageneration_not_match=if_metageneration_not_match))

    def upload_from_filename(self, filename, content_type=None, client=None, predefined_acl=None,
                             if_generation_match=None, if_generation_not_match=None, if_metageneration_match=None,
                             if_metageneration_not_match=None, timeout=60, checksum="auto", retry=None,
                             crc32c_checksum_value=None):
        raise ValueError(f"upload_from_filename({filename!r}): {_NO_FILES}")

    def create_resumable_upload_session(self, content_type=None, size=None, origin=None, client=None, timeout=60,
                                        checksum="auto", predefined_acl=None, if_generation_match=None,
                                        if_generation_not_match=None, if_metageneration_match=None,
                                        if_metageneration_not_match=None, retry=None):
        """A session URL. Why only a string: no HTTP endpoint of the judge takes an upload to it."""
        self.client._send(self.bucket.name, "bucket", {})
        token = hashlib.sha256(f"{self.bucket.name}/{self.name}".encode()).hexdigest()[:40]
        return f"{_URL}/upload/storage/v1/b/{self.bucket.name}/o?uploadType=resumable&upload_id={token}"

    # ---- download ------------------------------------------------------------------------------------------------------
    def _fetch(self, start, end, cond):
        reply = self.client._send(self.bucket.name, "get", self._request(cond, Start=start, End=end))
        body = reply.pop("Body")
        # Why only these: what a download's response headers say (the size stays what a metadata call said)
        for name in ("generation", "metageneration", "content_type", "content_encoding", "content_language",
                     "cache_control", "storage_class", "md5_hash", "etag"):
            self._properties[name] = reply[name]
        return body

    def download_as_bytes(self, client=None, start=None, end=None, raw_download=False, if_etag_match=None,
                          if_etag_not_match=None, if_generation_match=None, if_generation_not_match=None,
                          if_metageneration_match=None, if_metageneration_not_match=None, timeout=60,
                          checksum="auto", retry=None, single_shot_download=False):
        return self._fetch(start, end, _cond(
            if_etag_match=if_etag_match, if_etag_not_match=if_etag_not_match, if_generation_match=if_generation_match,
            if_generation_not_match=if_generation_not_match, if_metageneration_match=if_metageneration_match,
            if_metageneration_not_match=if_metageneration_not_match))

    def download_as_string(self, client=None, start=None, end=None, raw_download=False, if_etag_match=None,
                           if_etag_not_match=None, if_generation_match=None, if_generation_not_match=None,
                           if_metageneration_match=None, if_metageneration_not_match=None, timeout=60, retry=None,
                           single_shot_download=False):
        return self.download_as_bytes(client, start, end, raw_download, if_etag_match, if_etag_not_match,
                                      if_generation_match, if_generation_not_match, if_metageneration_match,
                                      if_metageneration_not_match)

    def download_as_text(self, client=None, start=None, end=None, raw_download=False, encoding=None,
                         if_etag_match=None, if_etag_not_match=None, if_generation_match=None,
                         if_generation_not_match=None, if_metageneration_match=None, if_metageneration_not_match=None,
                         timeout=60, retry=None, single_shot_download=False):
        data = self.download_as_bytes(client, start, end, raw_download, if_etag_match, if_etag_not_match,
                                      if_generation_match, if_generation_not_match, if_metageneration_match,
                                      if_metageneration_not_match)
        return data.decode(encoding or _charset(self.content_type))

    def download_to_file(self, file_obj, client=None, start=None, end=None, raw_download=False, if_etag_match=None,
                         if_etag_not_match=None, if_generation_match=None, if_generation_not_match=None,
                         if_metageneration_match=None, if_metageneration_not_match=None, timeout=60, checksum="auto",
                         retry=None, single_shot_download=False):
        file_obj.write(self.download_as_bytes(client, start, end, raw_download, if_etag_match, if_etag_not_match,
                                              if_generation_match, if_generation_not_match, if_metageneration_match,
                                              if_metageneration_not_match))

    def download_to_filename(self, filename, client=None, start=None, end=None, raw_download=False,
                             if_etag_match=None, if_etag_not_match=None, if_generation_match=None,
                             if_generation_not_match=None, if_metageneration_match=None,
                             if_metageneration_not_match=None, timeout=60, checksum="auto", retry=None,
                             single_shot_download=False):
        raise ValueError(f"download_to_filename({filename!r}): {_NO_FILES}")

    def open(self, mode="r", chunk_size=None, ignore_flush=None, encoding=None, errors=None, newline=None, **kwargs):
        if mode in ("rb", "r", "rt"):
            if ignore_flush:
                raise ValueError("ignore_flush argument is not supported for read modes")
            reader = BlobReader(self, chunk_size, **kwargs)
            return reader if mode == "rb" else _TextReader(reader, encoding or "utf-8", errors, newline)
        if mode in ("wb", "w", "wt"):
            writer = BlobWriter(self, chunk_size, ignore_flush, **kwargs)
            return writer if mode == "wb" else _TextWriter(writer, encoding or "utf-8", errors, newline)
        raise ValueError("Supported modes strings are 'r', 'rb', 'rt', 'w', 'wb', and 'wt' only.")

    # ---- composition and copy -----------------------------------------------------------------------------------------
    def compose(self, sources, client=None, timeout=60, if_generation_match=None, if_metageneration_match=None,
                if_source_generation_match=None, retry=None, destination_contexts=None, delete_source_objects=None):
        matches = if_source_generation_match
        if matches is not None and len(matches) != len(sources):
            raise ValueError("'if_source_generation_match' length must be the same as 'sources' length")
        for source in sources:
            if source.bucket.name != self.bucket.name:
                raise errors.BadRequest("compose: the sources must be in the destination's bucket")
        reply = self.client._send(self.bucket.name, "compose", {
            "Key": self.name, "Sources": [(s.name, s.generation) for s in sources],
            "ContentType": self.content_type or "application/octet-stream",
            **_params(Metadata=self.metadata, SourceMatch=matches, DeleteSources=delete_source_objects,
                      Cond=_cond(if_generation_match=if_generation_match,
                                 if_metageneration_match=if_metageneration_match))})
        self._load(reply)

    def rewrite(self, source, token=None, client=None, if_generation_match=None, if_generation_not_match=None,
                if_metageneration_match=None, if_metageneration_not_match=None, if_source_generation_match=None,
                if_source_generation_not_match=None, if_source_metageneration_match=None,
                if_source_metageneration_not_match=None, timeout=60, retry=None, destination_contexts=None):
        """(token, bytes rewritten, total bytes); the token is None: one request finishes it."""
        reply = _copy(source, self, _cond(
            if_generation_match=if_generation_match, if_generation_not_match=if_generation_not_match,
            if_metageneration_match=if_metageneration_match, if_metageneration_not_match=if_metageneration_not_match),
            _cond(if_source_generation_match=if_source_generation_match,
                  if_source_generation_not_match=if_source_generation_not_match,
                  if_source_metageneration_match=if_source_metageneration_match,
                  if_source_metageneration_not_match=if_source_metageneration_not_match),
            source.generation)
        self._load(reply)
        return None, reply["size"], reply["size"]

    # ---- signed URLs --------------------------------------------------------------------------------------------------
    def generate_signed_url(self, expiration=None, api_access_endpoint=None, method="GET", content_md5=None,
                            content_type=None, response_disposition=None, response_type=None, generation=None,
                            headers=None, query_parameters=None, client=None, credentials=None, version=None,
                            service_account_email=None, access_token=None, virtual_hosted_style=False,
                            bucket_bound_hostname=None, scheme="http"):
        query = dict(query_parameters or {})
        for name, value in (("response-content-disposition", response_disposition),
                            ("response-content-type", response_type), ("generation", generation)):
            if value is not None:
                query[name] = value
        host = api_access_endpoint or _URL
        path = f"/{self.bucket.name}/{quote(self.name, safe='/~')}"
        if virtual_hosted_style:
            host, path = f"https://{self.bucket.name}.storage.googleapis.com", "/" + quote(self.name, safe="/~")
        elif bucket_bound_hostname:
            host, path = f"{scheme}://{bucket_bound_hostname}", "/" + quote(self.name, safe="/~")
        return self.client._signed(host, path, method, expiration, version, query, headers)


def _copy(source, target, cond, source_cond, source_generation, metadata=None):
    """One server-side copy of `source` onto `target`'s name. Why two calls across parts: the judge's object stores
    are separate, so the bytes are read from one and written to the other."""
    client = target.client
    here, there = client._part(target.bucket.name), client._part(source.bucket.name)
    if here == there:
        return client._send(target.bucket.name, "rewrite", {
            "Key": target.name, "SourceBucket": source.bucket.name, "SourceKey": source.name,
            **_params(SourceGeneration=source_generation, Cond=cond, SourceCond=source_cond, Metadata=metadata,
                      ContentType=target._changes.get("content_type"))})
    read = client._send(source.bucket.name, "get", _params(Key=source.name, Generation=source_generation,
                                                            Cond={k.replace("source_", ""): v for k, v in
                                                                  source_cond.items()}))
    return client._send(target.bucket.name, "put", {
        "Key": target.name, "Body": read["Body"], "ContentType": read["content_type"],
        **_params(Metadata=read["metadata"] if metadata is None else metadata, Cond=cond)})


class Bucket:
    """google.cloud.storage.Bucket. Cheap to make: nothing is asked of the service until a method is called."""

    location, storage_class, versioning_enabled, metageneration = "US", "STANDARD", False, 1

    def __init__(self, client, name=None, user_project=None, generation=None):
        self.client, self.name, self.user_project = client, name, user_project
        self.time_created = None
        self.labels = {}

    @classmethod
    def from_string(cls, uri, client=None):
        return cls(client, _from_uri(uri)[0])

    from_uri = from_string

    @property
    def id(self):
        return self.name

    @property
    def path(self):
        return f"/b/{self.name}"

    @property
    def self_link(self):
        return f"{_URL}/storage/v1{self.path}"

    def __repr__(self):
        return f"<Bucket: {self.name}>"

    def _refuse(self, method, where, args, kwargs):
        return self.client._refused(method, where, self.name)

    def blob(self, blob_name, chunk_size=None, encryption_key=None, kms_key_name=None, generation=None):
        return Blob(blob_name, self, chunk_size, encryption_key, kms_key_name, generation)

    def get_blob(self, blob_name, client=None, encryption_key=None, generation=None, if_etag_match=None,
                 if_etag_not_match=None, if_generation_match=None, if_generation_not_match=None,
                 if_metageneration_match=None, if_metageneration_not_match=None, timeout=60, retry=None,
                 soft_deleted=None, **kwargs):
        """The loaded blob, or None."""
        blob = self.blob(blob_name, encryption_key=encryption_key, generation=generation)
        cond = _cond(if_etag_match=if_etag_match, if_etag_not_match=if_etag_not_match,
                     if_generation_match=if_generation_match, if_generation_not_match=if_generation_not_match,
                     if_metageneration_match=if_metageneration_match,
                     if_metageneration_not_match=if_metageneration_not_match)
        try:
            blob._load(self.client._send(self.name, "head", blob._request(cond, SoftDeleted=soft_deleted)))
        except errors.NotFound:
            return None
        return blob

    def exists(self, client=None, timeout=60, if_etag_match=None, if_etag_not_match=None,
               if_metageneration_match=None, if_metageneration_not_match=None, retry=None):
        if self.client._io[0](self.name) is None:
            return False
        self.client._send(self.name, "bucket", {})
        return True

    def reload(self, client=None, projection="noAcl", timeout=60, if_etag_match=None, if_etag_not_match=None,
               if_metageneration_match=None, if_metageneration_not_match=None, retry=None, soft_deleted=None):
        self.time_created = self.client._send(self.name, "bucket", {})["time_created"]

    def list_blobs(self, max_results=None, page_token=None, prefix=None, delimiter=None, start_offset=None,
                   end_offset=None, include_trailing_delimiter=None, versions=None, projection="noAcl", fields=None,
                   client=None, timeout=60, retry=None, match_glob=None, include_folders_as_prefixes=None,
                   soft_deleted=None, page_size=None, filter_=None):
        return self.client.list_blobs(self, max_results, page_token, prefix, delimiter, start_offset, end_offset,
                                      include_trailing_delimiter, versions, projection, fields, page_size,
                                      match_glob=match_glob, soft_deleted=soft_deleted, filter_=filter_)

    def delete_blob(self, blob_name, client=None, generation=None, if_generation_match=None,
                    if_generation_not_match=None, if_metageneration_match=None, if_metageneration_not_match=None,
                    timeout=60, retry=None):
        self.blob(blob_name, generation=generation).delete(
            None, if_generation_match, if_generation_not_match, if_metageneration_match, if_metageneration_not_match)

    def delete_blobs(self, blobs, on_error=None, client=None, preserve_generation=False, timeout=60,
                     if_generation_match=None, if_generation_not_match=None, if_metageneration_match=None,
                     if_metageneration_not_match=None, retry=None):
        """One delete per blob (inside `client.batch()` they share a request)."""
        lists = (if_generation_match, if_generation_not_match, if_metageneration_match, if_metageneration_not_match)
        for values in lists:
            if values is not None and len(values) != len(blobs):
                raise ValueError("The number of preconditions must match the number of blobs")
        for i, blob in enumerate(blobs):
            name = blob if isinstance(blob, str) else blob.name
            generation = blob.generation if preserve_generation and not isinstance(blob, str) else None
            try:
                self.delete_blob(name, None, generation, *(None if v is None else v[i] for v in lists))
            except errors.NotFound:
                if on_error is None:
                    raise
                on_error(blob)

    def copy_blob(self, blob, destination_bucket, new_name=None, client=None, preserve_acl=True,
                  source_generation=None, if_generation_match=None, if_generation_not_match=None,
                  if_metageneration_match=None, if_metageneration_not_match=None, if_source_generation_match=None,
                  if_source_generation_not_match=None, if_source_metageneration_match=None,
                  if_source_metageneration_not_match=None, timeout=60, retry=None, destination_contexts=None):
        target = destination_bucket.blob(blob.name if new_name is None else new_name)
        target._load(_copy(blob, target, _cond(
            if_generation_match=if_generation_match, if_generation_not_match=if_generation_not_match,
            if_metageneration_match=if_metageneration_match, if_metageneration_not_match=if_metageneration_not_match),
            _cond(if_source_generation_match=if_source_generation_match,
                  if_source_generation_not_match=if_source_generation_not_match,
                  if_source_metageneration_match=if_source_metageneration_match,
                  if_source_metageneration_not_match=if_source_metageneration_not_match),
            source_generation))
        return target

    def rename_blob(self, blob, new_name, client=None, if_generation_match=None, if_generation_not_match=None,
                    if_metageneration_match=None, if_metageneration_not_match=None, if_source_generation_match=None,
                    if_source_generation_not_match=None, if_source_metageneration_match=None,
                    if_source_metageneration_not_match=None, timeout=60, retry=None):
        """A copy, then a delete of the source, as the SDK does it: two requests, not atomic."""
        if blob.name == new_name:
            return blob
        target = self.copy_blob(blob, self, new_name, None, True, None, if_generation_match, if_generation_not_match,
                                if_metageneration_match, if_metageneration_not_match, if_source_generation_match,
                                if_source_generation_not_match, if_source_metageneration_match,
                                if_source_metageneration_not_match)
        blob.delete(None, if_source_generation_match, if_source_generation_not_match, if_source_metageneration_match,
                    if_source_metageneration_not_match)
        return target

    def move_blob(self, blob, new_name, client=None, if_generation_match=None, if_generation_not_match=None,
                  if_metageneration_match=None, if_metageneration_not_match=None, if_source_generation_match=None,
                  if_source_generation_not_match=None, if_source_metageneration_match=None,
                  if_source_metageneration_not_match=None, timeout=60, retry=None):
        """Atomic rename inside this bucket."""
        target = self.blob(new_name)
        target._load(self.client._send(self.name, "move", {"Key": blob.name, "NewKey": new_name, **_params(
            Cond=_cond(if_generation_match=if_generation_match, if_generation_not_match=if_generation_not_match,
                       if_metageneration_match=if_metageneration_match,
                       if_metageneration_not_match=if_metageneration_not_match),
            SourceCond=_cond(if_source_generation_match=if_source_generation_match,
                             if_source_generation_not_match=if_source_generation_not_match,
                             if_source_metageneration_match=if_source_metageneration_match,
                             if_source_metageneration_not_match=if_source_metageneration_not_match))}))
        return target

    def restore_blob(self, blob_name, client=None, generation=None, copy_source_acl=None, projection=None,
                     if_generation_match=None, if_generation_not_match=None, if_metageneration_match=None,
                     if_metageneration_not_match=None, timeout=60, retry=None):
        blob = self.blob(blob_name)
        blob._load(self.client._send(self.name, "restore", {"Key": blob_name, **_params(
            Generation=generation,
            Cond=_cond(if_generation_match=if_generation_match, if_generation_not_match=if_generation_not_match,
                       if_metageneration_match=if_metageneration_match,
                       if_metageneration_not_match=if_metageneration_not_match))}))
        return blob

    def generate_signed_url(self, expiration=None, api_access_endpoint=None, method="GET", headers=None,
                            query_parameters=None, client=None, credentials=None, version=None,
                            virtual_hosted_style=False, bucket_bound_hostname=None, scheme="http"):
        host, path = api_access_endpoint or _URL, f"/{self.name}"
        if virtual_hosted_style:
            host, path = f"https://{self.name}.storage.googleapis.com", "/"
        elif bucket_bound_hostname:
            host, path = f"{scheme}://{bucket_bound_hostname}", "/"
        return self.client._signed(host, path, method, expiration, version, dict(query_parameters or {}), headers)

    def generate_upload_policy(self, conditions, expiration=None, client=None):
        """The V2 form fields of a browser upload."""
        now = self.client._now()
        until = self.client._until(expiration if expiration is not None else _dt.timedelta(hours=1), now)
        document = {"expiration": until, "conditions": list(conditions) + [{"bucket": self.name}]}
        policy = base64.b64encode(json.dumps(document).encode()).decode("ascii")
        return {"GoogleAccessId": common.Credentials.signer_email, "policy": policy,
                "signature": base64.b64encode(hashlib.sha256(policy.encode()).digest()).decode("ascii")}


class Page:
    """One page of a listing: its blobs and the prefixes ("folders") beside them."""

    def __init__(self, items, prefixes=()):
        self.prefixes = tuple(prefixes)
        self.num_items = self.remaining = len(items)
        self._items = iter(items)

    def __iter__(self):
        return self

    def __next__(self):
        item = next(self._items)
        self.remaining -= 1
        return item


class HTTPIterator:
    """api_core's HTTPIterator: blobs one by one, or `.pages`; walked once. Why lazy: a page is one request."""

    def __init__(self, fetch, max_results, page_token):
        self._fetch = fetch
        self.max_results, self.next_page_token = max_results, page_token
        self.prefixes = set()
        self.num_results = self.page_number = 0
        self._started = False
        self._items = None

    def _start(self):
        if self._started:
            raise ValueError("Iterator has already started", self)
        self._started = True

    @property
    def pages(self):
        self._start()
        return self._walk()

    def _walk(self):
        while True:
            left = None if self.max_results is None else self.max_results - self.num_results
            if left is not None and left <= 0:
                return
            items, prefixes, token = self._fetch(self.next_page_token, left)
            self.next_page_token = token or None
            self.prefixes.update(prefixes)
            self.page_number += 1
            self.num_results += len(items) + len(prefixes)
            yield Page(items, prefixes)
            if not token:
                return

    def __iter__(self):
        for page in self.pages:
            yield from page

    def __next__(self):
        if self._items is None:
            self._items = iter(self)
        return next(self._items)


class Batch:
    """`with client.batch():` the metadata requests inside are sent together when the block ends."""

    def __init__(self, client, raise_exception=True):
        self._client, self._raise = client, raise_exception
        self._requests = []
        self._responses = []

    def _add(self, bucket, op, params, done):
        if len(self._requests) >= _BATCH_MAX:
            raise ValueError(f"Too many deferred requests (max {_BATCH_MAX})")
        self._requests.append((bucket, op, params, done))

    def finish(self, raise_exception=True):
        """One request per storage part, then every reply is given to its blob."""
        if not self._requests:
            raise ValueError("No deferred requests")
        requests, self._requests = self._requests, []
        by_part = {}
        for request in requests:
            by_part.setdefault(self._client._part(request[0]), []).append(request)
        failed = []
        for part, group in by_part.items():
            replies = self._client._io[2](part, "gcs.batch", (), {
                "Ops": [(op, {"Bucket": bucket, **params}) for bucket, op, params, _ in group]})
            for (_, _, _, done), (reply, err) in zip(group, replies):
                if err is None:
                    done(reply)
                    self._responses.append(reply)
                else:
                    failed.append(errors.translate(err))
                    self._responses.append(failed[-1])
        if failed and raise_exception:
            raise failed[0]
        return list(self._responses)

    def __enter__(self):
        self._client._batches.append(self)
        return self

    # Why nothing is sent after an error: the SDK drops the batch too
    def __exit__(self, kind, value, trace):
        self._client._batches.pop()
        if kind is None and self._requests:
            self.finish(self._raise)


class Client:
    """google.cloud.storage.Client. Why `_io` on a per-world subclass: (find, parts, call, now, datetime), closures
    only."""

    _io = None

    def __init__(self, project=None, credentials=None, _http=None, client_info=None, client_options=None,
                 use_auth_w_custom_endpoint=True, extra_headers=None, *, api_key=None):
        self.project = project or common.PROJECT
        self._credentials = credentials or common.Credentials()
        self._batches = []

    @classmethod
    def create_anonymous_client(cls):
        return cls()

    def close(self):
        return None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return None

    @property
    def current_batch(self):
        return self._batches[-1] if self._batches else None

    def batch(self, raise_exception=True):
        return Batch(self, raise_exception)

    def _part(self, bucket):
        part = self._io[0](bucket)
        if part is None:
            raise errors.NotFound("The specified bucket does not exist.")
        return part

    def _send(self, bucket, op, params):
        return self._io[2](self._part(bucket), f"gcs.{op}", (), {"Bucket": bucket, **params})

    def _refused(self, method, where, name):
        part = self._io[0](name) if isinstance(name, str) else None
        return common.refusal(method, where, part, part is not None)

    def _refuse(self, method, where, args, kwargs):
        name = args[0] if args else kwargs.get("bucket_or_name", kwargs.get("bucket_name"))
        return self._refused(method, where, getattr(name, "name", name))

    # ---- buckets ------------------------------------------------------------------------------------------------------
    def bucket(self, bucket_name, user_project=None, generation=None):
        return Bucket(self, bucket_name, user_project, generation)

    def get_bucket(self, bucket_or_name, timeout=60, if_metageneration_match=None, if_metageneration_not_match=None,
                   retry=None, *, generation=None, soft_deleted=None):
        bucket = bucket_or_name if isinstance(bucket_or_name, Bucket) else Bucket(self, bucket_or_name)
        bucket.client = self
        bucket.reload()
        return bucket

    def lookup_bucket(self, bucket_name, timeout=60, if_metageneration_match=None, if_metageneration_not_match=None,
                      retry=None):
        try:
            return self.get_bucket(bucket_name)
        except errors.NotFound:
            return None

    def list_buckets(self, max_results=None, page_token=None, prefix=None, projection="noAcl", fields=None,
                     project=None, page_size=None, timeout=60, retry=None, *, soft_deleted=None,
                     return_partial_success=None):
        """The buckets the Cloud Storage parts declare."""
        def fetch(token, left):
            names = [n for part in self._io[1]() for n in self._io[2](part, "gcs.account", (), {})["buckets"]
                     if n.startswith(prefix or "")]
            start = int(token or 0)
            end = start + min(page_size or len(names), len(names) if left is None else left)
            return [Bucket(self, n) for n in names[start:end]], (), (str(end) if end < len(names) else None)

        return HTTPIterator(fetch, max_results, page_token)

    def list_blobs(self, bucket_or_name, max_results=None, page_token=None, prefix=None, delimiter=None,
                   start_offset=None, end_offset=None, include_trailing_delimiter=None, versions=None,
                   projection="noAcl", fields=None, page_size=None, timeout=60, retry=None, match_glob=None,
                   include_folders_as_prefixes=None, soft_deleted=None, filter_=None):
        """`versions` lists the live generations: buckets here keep no noncurrent ones."""
        if filter_ is not None:
            raise ValueError("list_blobs(filter_=...): object contexts are not simulated; filter by prefix or "
                             "match_glob")
        bucket = bucket_or_name if isinstance(bucket_or_name, Bucket) else Bucket(self, bucket_or_name)

        def fetch(token, left):
            limit = page_size if left is None else min(left, page_size or left)
            reply = self._send(bucket.name, "list", _params(
                Prefix=prefix, Delimiter=delimiter, MaxKeys=limit, Token=token, StartOffset=start_offset,
                EndOffset=end_offset, TrailingDelimiter=include_trailing_delimiter, Glob=match_glob,
                SoftDeleted=soft_deleted))
            blobs = []
            for props in reply["items"]:
                blob = bucket.blob(props["name"])
                blob._load(props)
                blobs.append(blob)
            return blobs, reply["prefixes"], reply["next"]

        return HTTPIterator(fetch, max_results, page_token)

    def download_blob_to_file(self, blob_or_uri, file_obj, start=None, end=None, raw_download=False,
                              if_etag_match=None, if_etag_not_match=None, if_generation_match=None,
                              if_generation_not_match=None, if_metageneration_match=None,
                              if_metageneration_not_match=None, timeout=60, checksum="auto", retry=None,
                              single_shot_download=False):
        blob = blob_or_uri if isinstance(blob_or_uri, Blob) else Blob.from_string(blob_or_uri, self)
        blob.download_to_file(file_obj, None, start, end, raw_download, if_etag_match, if_etag_not_match,
                              if_generation_match, if_generation_not_match, if_metageneration_match,
                              if_metageneration_not_match)

    # ---- account facts and signatures -----------------------------------------------------------------------------------
    def _account(self):
        return self._io[2](self._io[1]()[0], "gcs.account", (), {})

    def get_service_account_email(self, project=None, timeout=60, retry=None):
        self._account()
        return f"service-000000000000@gs-project-accounts.iam.gserviceaccount.com"

    def list_hmac_keys(self, max_results=None, service_account_email=None, show_deleted_keys=None, project_id=None,
                       user_project=None, timeout=60, retry=None):
        """No HMAC key exists: they are made in the console, not from code."""
        self._account()
        return HTTPIterator(lambda token, left: ([], (), None), max_results, None)

    def get_hmac_key_metadata(self, access_id, project_id=None, user_project=None, timeout=60):
        self._account()
        raise errors.NotFound(f"Access ID not found in project: {access_id}")

    def _now(self):
        return self._io[3]()

    def _seconds(self, expiration, now):
        """V4 lifetime in seconds."""
        if isinstance(expiration, int) and not isinstance(expiration, bool):
            seconds = expiration
        elif isinstance(expiration, _dt.timedelta):
            seconds = int(expiration.total_seconds())
        elif isinstance(expiration, _dt.datetime):
            seconds = int(common.epoch(expiration)) - now // 1000
        else:
            raise TypeError(f"Expected an integer timestamp, datetime, or timedelta. Got {type(expiration)}")
        if seconds > _V4_MAX_S:
            raise ValueError(f"Max allowed expiration interval is seven days {_V4_MAX_S}")
        return seconds

    def _until(self, expiration, now):
        """An expiry moment as text, for a policy document."""
        if isinstance(expiration, _dt.datetime):
            moment = common.epoch(expiration)
        else:
            moment = now // 1000 + self._seconds(expiration, now)
        return _stamp(moment, "-", ":")

    def _signed(self, host, path, method, expiration, version, query, headers):
        """A URL carrying a signature. Why a made-up one: there is no key here; the URL's shape and lifetime are what
        code checks and hands out."""
        if version not in (None, "v2", "v4"):
            raise ValueError("'version' must be either 'v2' or 'v4'")
        now = self._now()
        signer = common.Credentials.signer_email
        if version == "v4":
            query.update({"X-Goog-Algorithm": "GOOG4-RSA-SHA256",
                          "X-Goog-Credential": f"{signer}/{_stamp(now // 1000, '', '')[:8]}/auto/storage/goog4_request",
                          "X-Goog-Date": _stamp(now // 1000, "", ""),
                          "X-Goog-Expires": self._seconds(expiration, now),
                          "X-Goog-SignedHeaders": ";".join(sorted({"host", *(k.lower() for k in headers or ())}))})
            key = "X-Goog-Signature"
        else:
            if isinstance(expiration, _dt.timedelta):
                expires = now // 1000 + int(expiration.total_seconds())
            elif isinstance(expiration, _dt.datetime):
                expires = int(common.epoch(expiration))
            elif isinstance(expiration, int):
                expires = expiration
            else:
                raise TypeError(f"Expected an integer timestamp, datetime, or timedelta. Got {type(expiration)}")
            query.update({"Expires": expires, "GoogleAccessId": signer})
            key = "Signature"
        line = "&".join(f"{k}={quote(str(v), safe='')}" for k, v in sorted(query.items()))
        signature = hashlib.sha256(f"{method}\n{path}\n{line}".encode()).hexdigest()
        return f"{host}{path}?{line}&{key}={signature}"

    def generate_signed_post_policy_v4(self, bucket_name, blob_name, expiration, conditions=None, fields=None,
                                       credentials=None, virtual_hosted_style=False, bucket_bound_hostname=None,
                                       scheme="http", service_account_email=None, access_token=None):
        now = self._now()
        date = _stamp(now // 1000, "", "")
        form = {**(fields or {}), "key": blob_name, "x-goog-algorithm": "GOOG4-RSA-SHA256",
                "x-goog-credential": f"{common.Credentials.signer_email}/{date[:8]}/auto/storage/goog4_request",
                "x-goog-date": date}
        document = {"conditions": list(conditions or ()) + [{k: v} for k, v in form.items()] +
                    [{"bucket": bucket_name}], "expiration": self._until(expiration, now)}
        policy = base64.b64encode(json.dumps(document).encode()).decode("ascii")
        form.update(policy=policy, **{"x-goog-signature": hashlib.sha256(policy.encode()).hexdigest()})
        return {"url": f"{_URL}/{bucket_name}/", "fields": form}


class BlobReader:
    """`blob.open("rb")`: reads the object in ranges, a request when more bytes are needed."""

    def __init__(self, blob, chunk_size=None, retry=None, **download):
        self._blob, self._chunk, self._download = blob, chunk_size or blob.chunk_size or _CHUNK, download
        self._buffer, self._start, self._pos = b"", 0, 0
        self._done = False        # the buffer reaches the end of the object
        self.closed = False

    def _fill(self, size):
        """Make the buffer hold `size` bytes from the position (-1: all that is left)."""
        if self.closed:
            raise ValueError("I/O operation on closed file.")
        have = self._start + len(self._buffer) - self._pos
        if self._done or (0 <= size <= have):
            return
        at = self._pos + max(have, 0)
        want = None if size < 0 else max(size - have, self._chunk)
        try:
            data = self._blob.download_as_bytes(start=at, end=None if want is None else at + want - 1,
                                                **self._download)
        except errors.RequestRangeNotSatisfiable:
            data = b""
        self._done = want is None or len(data) < want
        self._buffer, self._start = self._buffer[self._pos - self._start:] + data, self._pos

    def read(self, size=-1):
        size = -1 if size is None else size
        self._fill(size)
        at = self._pos - self._start
        out = self._buffer[at:] if size < 0 else self._buffer[at:at + size]
        self._pos += len(out)
        return out

    read1 = read

    def readline(self, size=-1):
        while True:
            self._fill(0)
            rest = self._buffer[self._pos - self._start:]
            found = rest.find(b"\n")
            if found >= 0 or self._done:
                break
            self._fill(len(rest) + 1)
        line = rest if found < 0 else rest[:found + 1]
        if size is not None and size >= 0:
            line = line[:size]
        self._pos += len(line)
        return line

    def readlines(self, hint=-1):
        return list(self)

    def __iter__(self):
        return self

    def __next__(self):
        line = self.readline()
        if not line:
            raise StopIteration
        return line

    def seek(self, pos, whence=0):
        if self._blob.size is None:
            self._blob.reload()
        size = self._blob.size
        target = pos + (0 if whence == 0 else self._pos if whence == 1 else size)
        if not 0 <= target:
            raise ValueError("seek position cannot be negative")
        self._pos = min(target, size)
        self._buffer, self._start, self._done = b"", self._pos, False
        return self._pos

    def tell(self):
        return self._pos

    def readable(self):
        return not self.closed

    def writable(self):
        return False

    seekable = readable

    def close(self):
        self.closed = True

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


class BlobWriter:
    """`blob.open("wb")`: the object appears when the writer is closed; an error inside `with` leaves none."""

    def __init__(self, blob, chunk_size=None, ignore_flush=False, retry=None, content_type=None, **upload):
        self._blob, self._ignore_flush = blob, ignore_flush
        self._content_type, self._upload = content_type, upload
        self._parts = []
        self._size = 0
        self.closed = False

    def write(self, b):
        if self.closed:
            raise ValueError("I/O operation on closed file.")
        data = bytes(b)
        self._parts.append(data)
        self._size += len(data)
        return len(data)

    def tell(self):
        return self._size

    def flush(self):
        if not self._ignore_flush:
            raise ValueError("Cannot flush without finalizing upload. Use close() instead, or set ignore_flush=True "
                             "when constructing this class (see docstring).")

    def readable(self):
        return False

    def writable(self):
        return not self.closed

    seekable = readable

    def close(self):
        if not self.closed:
            self.closed = True
            self._blob.upload_from_string(b"".join(self._parts),
                                          self._content_type or self._blob.content_type or "application/octet-stream",
                                          **self._upload)

    def terminate(self):
        self.closed = True
        self._parts = []

    def __enter__(self):
        return self

    def __exit__(self, kind, value, trace):
        if kind is None:
            self.close()
        else:
            self.terminate()


class _TextReader:
    """io.TextIOWrapper over a BlobReader: lines and text, with universal newlines."""

    def __init__(self, reader, encoding, errors_mode, newline):
        self._reader, self._encoding, self._errors = reader, encoding, errors_mode or "strict"
        self._newline = newline
        self._rest = None

    def _text(self, data):
        text = data.decode(self._encoding, self._errors)
        return text.replace("\r\n", "\n").replace("\r", "\n") if self._newline is None else text

    # Why all at once for sized reads: a character may span two ranges
    def read(self, size=-1):
        if self._rest is None:
            self._rest = self._text(self._reader.read())
        out = self._rest if size is None or size < 0 else self._rest[:size]
        self._rest = self._rest[len(out):]
        return out

    def readline(self, size=-1):
        if self._rest is None:
            return self._text(self._reader.readline())
        cut = self._rest.find("\n") + 1 or len(self._rest)
        out, self._rest = self._rest[:cut], self._rest[cut:]
        return out

    def readlines(self, hint=-1):
        return list(self)

    def __iter__(self):
        return self

    def __next__(self):
        line = self.readline()
        if not line:
            raise StopIteration
        return line

    def close(self):
        self._reader.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


class _TextWriter:
    """io.TextIOWrapper over a BlobWriter."""

    def __init__(self, writer, encoding, errors_mode, newline):
        self._writer, self._encoding, self._errors = writer, encoding, errors_mode or "strict"
        self._newline = newline

    def write(self, text):
        if self._newline not in (None, "", "\n"):
            text = text.replace("\n", self._newline)
        self._writer.write(text.encode(self._encoding, self._errors))
        return len(text)

    def writelines(self, lines):
        for line in lines:
            self.write(line)

    def flush(self):
        self._writer.flush()

    def close(self):
        self._writer.close()

    def __enter__(self):
        return self

    def __exit__(self, kind, value, trace):
        self._writer.__exit__(kind, value, trace)


def _stamp(seconds, date_sep, time_sep):
    """UTC time as "20260101T000000Z" or with separators."""
    moment = _dt.datetime(1970, 1, 1) + _dt.timedelta(seconds=int(seconds))
    date = date_sep.join((f"{moment.year:04d}", f"{moment.month:02d}", f"{moment.day:02d}"))
    return f"{date}T{time_sep.join((f'{moment.hour:02d}', f'{moment.minute:02d}', f'{moment.second:02d}'))}Z"


# Why a table: CRC32C has no standard-library function, and `crc32c` is read rarely
_CRC_TABLE = []


def _crc32c(data):
    if not _CRC_TABLE:
        for n in range(256):
            c = n
            for _ in range(8):
                c = (c >> 1) ^ (0x82F63B78 if c & 1 else 0)
            _CRC_TABLE.append(c)
    crc = 0xFFFFFFFF
    for byte in data:
        crc = _CRC_TABLE[(crc ^ byte) & 0xFF] ^ (crc >> 8)
    return crc ^ 0xFFFFFFFF


for _name in _WRITABLE:
    setattr(Blob, _name, _property(_name, True))
for _name in _READ_ONLY:
    setattr(Blob, _name, _property(_name, False))

common.management(Blob, "get_iam_policy make_private make_public set_iam_policy test_iam_permissions "
                        "update_storage_class", _WHERE)
common.management(Bucket, "add_lifecycle_abort_incomplete_multipart_upload_rule add_lifecycle_delete_rule "
                          "add_lifecycle_set_storage_class_rule clear_lifecycle_rules clear_lifecyle_rules "
                          "configure_website create delete disable_logging disable_website enable_logging "
                          "get_iam_policy get_logging get_notification list_notifications lock_retention_policy "
                          "make_private make_public notification patch set_iam_policy test_iam_permissions update",
                  _WHERE)
common.management(Client, "create_bucket create_hmac_key restore_bucket update_user_agent", _WHERE)


def build(find, parts, call, now_ms):
    """The `storage` module of one world."""
    client = type("Client", (Client,), {"_io": (find, parts, call, now_ms), "__doc__": Client.__doc__})
    retry = common.namespace("retry", {"DEFAULT_RETRY": "DEFAULT_RETRY",
                                       "DEFAULT_RETRY_IF_GENERATION_SPECIFIED": "DEFAULT_RETRY_IF_GENERATION_SPECIFIED",
                                       "DEFAULT_RETRY_IF_ETAG_IN_JSON": "DEFAULT_RETRY_IF_ETAG_IN_JSON",
                                       "DEFAULT_RETRY_IF_METAGENERATION_SPECIFIED":
                                           "DEFAULT_RETRY_IF_METAGENERATION_SPECIFIED"})
    classes = {"Client": client, "Bucket": Bucket, "Blob": Blob, "Batch": Batch, "BlobReader": BlobReader,
               "BlobWriter": BlobWriter}
    return common.namespace("storage", {**classes, "retry": retry,
                                        "blob": common.namespace("blob", {"Blob": Blob}),
                                        "bucket": common.namespace("bucket", {"Bucket": Bucket}),
                                        "fileio": common.namespace("fileio", {"BlobReader": BlobReader,
                                                                              "BlobWriter": BlobWriter})})
