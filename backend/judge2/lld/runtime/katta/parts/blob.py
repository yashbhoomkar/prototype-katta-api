"""The object storage simulator: the S3 API's object calls (24-FORMATS.md section 6, generic = S3, boto3 shape).

Replies are what boto3's S3 client returns (ETag in quotes, LastModified as an aware datetime, ResponseMetadata) and
errors are botocore's ClientError with S3's codes. Every call is atomic and applied in order, which is S3's strong
read-after-write consistency (24 section 6.2): a read after a write always sees it, so no stale read is simulated.

The file is `<name>.yaml` (24 section 6.5):
    buckets:
      images:
        versioning: false            # true is refused at first (24 section 6.2)
        lifecycle:
          - prefix: tmp/
            expire_after_days: 7
"""

import base64
import binascii
import datetime as _dt
import hashlib
from bisect import bisect_left, bisect_right, insort

from ..errors import ClientError, NoSuchKey, ReadTimeoutError
from .base import Failable, Part, Stateful, ms_to_us
from .blob_schema import DAY_MS, parse_buckets
from .cache_eviction import LazyHeap
from .registry import register

# Why only these two fields: boto3 adds a random request id and headers; a random id would break "same seed, same
# trace", and the status code and retry count are what reader code reads (the same rule as the key-value part).
_OK_META = {"HTTPStatusCode": 200, "RetryAttempts": 0}
# Why 1000: S3 returns at most 1,000 keys per ListObjectsV2 page whatever MaxKeys asks for.
_MAX_KEYS = 1000
# Why S3's default: an object stored without a ContentType reads back as binary/octet-stream.
_DEFAULT_CONTENT_TYPE = "binary/octet-stream"
# Why a prefix inside the token: a token from another call or a typed string is refused instead of read as a key.
_TOKEN_TAG = b"katta-s3:"
# Why HTTP reason phrases: a HEAD reply has no body, so botocore reports the bare status and its phrase (24 6.4).
_REASON = {304: "Not Modified", 404: "Not Found", 412: "Precondition Failed", 503: "Service Unavailable"}
# Why the real wording: readers log these messages, and the codes and texts are S3's own.
_PRECONDITION = "At least one of the pre-conditions you specified did not hold"


def _ok(body=None, status=200):
    """A successful reply with its ResponseMetadata, as boto3 returns it."""
    out = dict(body) if body else {}
    out["ResponseMetadata"] = {**_OK_META, "HTTPStatusCode": status}
    return out


def _etag_matches(header, etag):
    """If-Match / If-None-Match against an object's ETag. Why quotes are optional: S3 compares the value inside them,
    and readers pass the ETag either as boto3 returned it (quoted) or bare."""
    return header == "*" or header.strip('"') == etag.strip('"')


class StoredObject:
    """One object: its bytes and the facts every read returns, computed once at write time."""

    # Why `native` last and empty: what only a cloud library keeps about a blob (parts/blob_native.py)
    __slots__ = ("body", "etag", "content_type", "metadata", "modified_ms", "last_modified", "native")

    # Why everything is fixed at write: a read is a lookup, never a hash or a date conversion per request.
    def __init__(self, body, etag, content_type, metadata, modified_ms, last_modified):
        self.body = body
        self.etag = etag
        self.content_type = content_type
        self.metadata = metadata
        self.modified_ms = modified_ms
        self.last_modified = last_modified
        self.native = None


# Why: one simulated S3 endpoint holding the buckets of its file; Failable (kill, restart, slow) and Stateful (flush,
#   snapshot) are the fault and test hooks
@register("object-storage")
class BlobPart(Part, Failable, Stateful):
    # Why everything is checked here: a broken file stops the world with its line before any request runs.
    def __init__(self, name, spec, env):
        self.name = name
        self._clock = env.clock
        self._datetime = env.datetime_cls
        lat = env.latency
        self._read_us = ms_to_us(lat["read_ms"], "read_ms")
        self._write_us = ms_to_us(lat["write_ms"], "write_ms")
        self._timeout_ms = lat["timeout_ms"]
        self._refused_us = ms_to_us(lat["refused_ms"], "refused_ms")
        self.buckets = parse_buckets(spec.get("config"), spec.get("lines"), name, env.aws)
        self._expiry = LazyHeap()   # (bucket, key) -> epoch ms at which the lifecycle rule removes the object
        self._stats = {"requests": 0, "reads": 0, "writes": 0, "lists": 0, "keys_listed": 0, "bytes_read": 0,
                       "bytes_written": 0, "not_found": 0, "precondition_failed": 0, "expired_objects": 0, "errors": 0}
        # Why built once: the request path is one dict lookup; (handler, is_write) decides the latency.
        self._ops = {"PutObject": (self._put, True), "GetObject": (self._get, False),
                     "HeadObject": (self._head, False), "DeleteObject": (self._delete, True),
                     "ListObjectsV2": (self._list, False)}
        # Why None until a cloud library calls: leases, block blobs and the rest live in parts/blob_native.py,
        # generations and soft delete in parts/blob_gcs.py
        self._native = self._gcs = self._s3 = None
        # Why at once for a versioned bucket (only a `katta.aws` design has one): the generic client's writes and
        # deletes must keep versions too
        if any(b.versioned for b in self.buckets.values()):
            self._load_s3()
            self._ops.update(self._s3.versioned_table())

    def _load_s3(self):
        """Why here: a design that uses no cloud library never loads the file."""
        from .blob_s3 import BlobS3
        self._s3 = BlobS3(self)
        self._ops.update(self._s3.table())

    # ---- the Part contract ------------------------------------------------------------------------------------
    def handle(self, request, ctx):
        op = request.op
        found = self._ops.get(op)
        if found is None and op.startswith("az."):
            # Why here: a design that uses no cloud library never loads the file
            from .blob_native import BlobNative
            self._native = BlobNative(self)
            self._ops.update(self._native.table())
            found = self._ops.get(op)
        elif found is None and op.startswith("gcs."):
            from .blob_gcs import BlobGcs
            self._gcs = BlobGcs(self)
            self._ops.update(self._gcs.table())
            found = self._ops.get(op)
        elif found is None and op.startswith("s3."):
            self._load_s3()
            found = self._ops.get(op)
        if found is None:
            raise ValueError(f"the object storage part has no operation {op!r}")
        handler, is_write, *label = found
        # Why a label: a cloud library's operation is priced and shown under the name of the call it is like
        ctx.operation = label[0] if label else op
        params = request.kwargs
        if self.down:
            # Why 503 at once: S3 is a managed endpoint that answers ServiceUnavailable when it cannot serve (24 6.4);
            # boto3's own retries are not simulated, the reader sees the final error (the key-value part's rule).
            ctx.latency_us = self._refused_us
            self._stats["errors"] += 1
            raise self._error(op, "ServiceUnavailable", "Service Unavailable", 503)
        total_us = (self._write_us if is_write else self._read_us) + self.extra_latency_ms * 1000
        if total_us > self._timeout_ms * 1000:
            # Why not applied: the deterministic rule of every part (a request the client gave up on did not happen).
            ctx.latency_us = self._timeout_ms * 1000
            self._stats["errors"] += 1
            raise ReadTimeoutError(f"https://{params.get('Bucket', self.name)}.s3.amazonaws.com/{params.get('Key', '')}")
        ctx.latency_us = total_us
        self._purge()
        self._stats["requests"] += 1
        self._stats["writes" if is_write else "reads"] += 1
        # Why get: the client resolved the name, and an account-wide call of a cloud library names none
        bucket = self.buckets.get(params.get("Bucket"))
        try:
            return handler(bucket, params, ctx, op)
        except ClientError:
            self._stats["errors"] += 1
            raise

    # Why counts by bucket: the meter prices a hot bucket, and the result screen shows how full each one is.
    def stats(self):
        return {**self._stats, "objects": {b.name: len(b.objects) for b in self.buckets.values()},
                "bytes": {b.name: b.bytes for b in self.buckets.values()}}

    # ---- errors -----------------------------------------------------------------------------------------------
    @staticmethod
    def _error(op, code, message, status, **extra):
        """S3's error as botocore raises it. Why HEAD differs: its reply has no body, so the code is the bare status
        as text ("404", "412") and the message its reason phrase, which surprises readers and is kept (24 6.4)."""
        if op == "HeadObject":
            code, message, extra = str(status), _REASON.get(status, ""), {}
        body = {"Error": {"Code": code, "Message": message, **extra}, "ResponseMetadata": {"HTTPStatusCode": status}}
        return (NoSuchKey if code == "NoSuchKey" else ClientError)(body, op)

    # Why one helper: every 404 is counted for the meter and carries the key, as S3's error body does
    def _no_such_key(self, op, key):
        self._stats["not_found"] += 1
        return self._error(op, "NoSuchKey", "The specified key does not exist.", 404, Key=key)

    # Why one helper: every 412 is counted (the meter shows lost races) and names the failed header
    def _precondition(self, op, condition):
        self._stats["precondition_failed"] += 1
        return self._error(op, "PreconditionFailed", _PRECONDITION, 412, Condition=condition)

    # ---- lifecycle --------------------------------------------------------------------------------------------
    def _purge(self):
        """Remove every object whose lifecycle age has come: gone for every read at that moment (24 Decision 5).

        Why exact (S3 rounds up to the next midnight UTC and deletes some time after): one rule for every store keeps
        tests deterministic; the real delay is explained in the panel text, not simulated.
        """
        for bname, key in self._expiry.pop_due(self._clock.epoch_ms):
            bucket = self.buckets[bname]
            if key in bucket.objects:
                size = len(bucket.objects[key].body)
                self._remove(bucket, key)
                self._stats["expired_objects"] += 1
                if bucket.versioned:
                    # Why: expiry on a versioned bucket adds a delete marker and keeps the version
                    self._s3.expired(bucket, key, size)

    def _remove(self, bucket, key):
        """Delete one object; the sorted list loses its key by bisect, so a delete never scans the bucket."""
        obj = bucket.objects.pop(key)
        bucket.bytes -= len(obj.body)
        del bucket.keys[bisect_left(bucket.keys, key)]
        if self._native is not None:
            self._native.forget(bucket.name, key)

    # ---- operations -------------------------------------------------------------------------------------------
    # Why: PutObject, after its conditions; a replacement keeps the sorted key list untouched (no second insort)
    def _put(self, bucket, params, ctx, op):
        key = params["Key"]
        body = params.get("Body", b"")
        old = bucket.objects.get(key)
        ctx.detail = {"bucket": bucket.name, "key": key, "size": len(body),
                      "conditional": "IfNoneMatch" in params or "IfMatch" in params}
        if "IfNoneMatch" in params and old is not None:
            # Why: create-only-if-absent (24 6.2); the loser of two creates gets 412, never an overwrite.
            raise self._precondition(op, "If-None-Match")
        if "IfMatch" in params:
            # Why 404 when absent: S3 answers NoSuchKey to a conditional overwrite of a key that does not exist.
            if old is None:
                raise self._no_such_key(op, key)
            if not _etag_matches(params["IfMatch"], old.etag):
                raise self._precondition(op, "If-Match")
        obj = self._save(bucket, key, body, params.get("ContentType", _DEFAULT_CONTENT_TYPE),
                         dict(params.get("Metadata") or {}))
        self._stats["bytes_written"] += len(body)
        return _ok({"ETag": obj.etag})

    # Why apart from _put: every write, a cloud library's too, stores through this one place
    def _save(self, bucket, key, body, content_type, metadata):
        """Store an object's bytes under `key`: its ETag, time, size count and lifecycle age."""
        old = bucket.objects.get(key)
        # Why MD5 of the bytes in quotes: S3's ETag for a simple upload (24 6.2), and deterministic by construction.
        etag = '"%s"' % hashlib.md5(body).hexdigest()
        now_ms = self._clock.epoch_ms
        obj = StoredObject(body, etag, content_type, metadata, now_ms, self._modified(now_ms))
        if old is None:
            insort(bucket.keys, key)
        else:
            bucket.bytes -= len(old.body)
        bucket.objects[key] = obj
        bucket.bytes += len(body)
        if bucket.versioned:
            self._s3.added(bucket, key, obj, old)
        days = bucket.expiry_days(key)
        if days is None:
            self._expiry.remove((bucket.name, key))
        else:
            # Why from this write: a lifecycle age counts from the object's LastModified, which an overwrite resets.
            self._expiry.set((bucket.name, key), now_ms + days * DAY_MS)
        return obj

    def _modified(self, epoch_ms):
        """LastModified as the reader's own aware datetime. Why whole seconds: S3 sends it in an HTTP date (and in
        listings with .000Z), so boto3 never shows milliseconds."""
        b = _dt.datetime(1970, 1, 1) + _dt.timedelta(seconds=epoch_ms // 1000)
        return self._datetime(b.year, b.month, b.day, b.hour, b.minute, b.second, tzinfo=_dt.timezone.utc)

    def _read(self, bucket, params, ctx, op):
        """The object for GET and HEAD after their conditions, or the error S3 answers."""
        key = params["Key"]
        obj = bucket.objects.get(key)
        ctx.detail = {"bucket": bucket.name, "key": key, "found": obj is not None}
        if obj is None:
            raise self._no_such_key(op, key)
        if "IfMatch" in params and not _etag_matches(params["IfMatch"], obj.etag):
            raise self._precondition(op, "If-Match")
        if "IfNoneMatch" in params and _etag_matches(params["IfNoneMatch"], obj.etag):
            # Why a ClientError with code "304": botocore raises one for Not Modified on GET and HEAD alike, because
            # the reply has no body (24 6.4); a cache-revalidating reader catches it.
            raise ClientError({"Error": {"Code": "304", "Message": "Not Modified"},
                               "ResponseMetadata": {"HTTPStatusCode": 304}}, op)
        return obj

    # Why one shape for GET and HEAD: boto3's head_object is the same dict without Body.
    @staticmethod
    def _describe(obj):
        return {"AcceptRanges": "bytes", "LastModified": obj.last_modified, "ContentLength": len(obj.body),
                "ETag": obj.etag, "ContentType": obj.content_type, "Metadata": dict(obj.metadata)}

    # Why: GetObject; bytes read are counted because the meter prices transfer
    def _get(self, bucket, params, ctx, op):
        obj = self._read(bucket, params, ctx, op)
        self._stats["bytes_read"] += len(obj.body)
        # Why the bytes, not a stream: the client wraps them in botocore's StreamingBody on the reader's side.
        return _ok({**self._describe(obj), "Body": obj.body})

    # Why: HeadObject, the cheap existence check readers use before a download
    def _head(self, bucket, params, ctx, op):
        return _ok(self._describe(self._read(bucket, params, ctx, op)))

    # Why 204 for a missing key too: a plain bucket's DeleteObject is idempotent (24 6.3 notes the doc gap).
    def _delete(self, bucket, params, ctx, op):
        key = params["Key"]
        existed = key in bucket.objects
        ctx.detail = {"bucket": bucket.name, "key": key, "existed": existed}
        if existed:
            self._remove(bucket, key)
            self._expiry.remove((bucket.name, key))
        return _ok(status=204)

    @staticmethod
    def _token(key):
        """An opaque continuation token for "after `key`". Why deterministic base64: S3's are opaque too, and a token
        must not depend on anything but the listing, so the same seed gives the same trace."""
        return base64.urlsafe_b64encode(_TOKEN_TAG + key.encode("utf-8")).decode("ascii")

    # Why S3's InvalidArgument: a token from elsewhere or a typed string must fail loudly, never list from a guess
    def _untoken(self, token, op):
        try:
            raw = base64.urlsafe_b64decode(token.encode("ascii"))
            if raw.startswith(_TOKEN_TAG):
                return raw[len(_TOKEN_TAG):].decode("utf-8")
        except (binascii.Error, UnicodeError, ValueError):
            pass
        raise self._error(op, "InvalidArgument", "The continuation token provided is incorrect", 400,
                          ArgumentName="continuation-token")

    def _list(self, bucket, params, ctx, op):
        """One page of keys in order, from a prefix and a start point found by bisect: O(log n + page), never a scan.

        Why str order is S3's order: S3 lists in UTF-8 byte order, and UTF-8 preserves code point order, which is how
        Python compares strings.
        """
        prefix = params.get("Prefix", "")
        max_keys = min(params.get("MaxKeys", _MAX_KEYS), _MAX_KEYS)
        keys = bucket.keys
        a = bisect_left(keys, prefix)
        token = params.get("ContinuationToken")
        if token is not None:
            # Why StartAfter is then ignored: S3 continues from the token, which already lies past StartAfter.
            a = max(a, bisect_right(keys, self._untoken(token, op)))
        elif "StartAfter" in params:
            a = max(a, bisect_right(keys, params["StartAfter"]))
        i, contents = a, []
        while len(contents) < max_keys and i < len(keys) and keys[i].startswith(prefix):
            k = keys[i]
            o = bucket.objects[k]
            contents.append({"Key": k, "LastModified": o.last_modified, "ETag": o.etag, "Size": len(o.body),
                             "StorageClass": "STANDARD"})
            i += 1
        # Why truncation needs a key returned: with MaxKeys=0 nothing is listed, so there is no point to continue from.
        truncated = bool(contents) and i < len(keys) and keys[i].startswith(prefix)
        out = {"IsTruncated": truncated, "Name": bucket.name, "Prefix": prefix, "MaxKeys": max_keys,
               "KeyCount": len(contents)}
        # Why Contents is left out when empty: boto3's reply has no Contents key then, and `resp["Contents"]` on an
        # empty listing is a KeyError readers must learn to guard (`resp.get("Contents", [])`).
        if contents:
            out["Contents"] = contents
        if token is not None:
            out["ContinuationToken"] = token
        if "StartAfter" in params:
            out["StartAfter"] = params["StartAfter"]
        if truncated:
            out["NextContinuationToken"] = self._token(contents[-1]["Key"])
        self._stats["lists"] += 1
        self._stats["keys_listed"] += len(contents)
        ctx.detail = {"bucket": bucket.name, "prefix": prefix, "returned": len(contents), "truncated": truncated}
        return _ok(out)

    # ---- Stateful ---------------------------------------------------------------------------------------------
    def flush(self):
        """Empty every bucket; buckets and lifecycle rules stay. For the `flush` fault and test setup."""
        for b in self.buckets.values():
            b.objects.clear()
            b.keys.clear()
            b.bytes = 0
        self._expiry.clear()
        for extra in (self._native, self._gcs, self._s3):
            if extra is not None:
                extra.clear()

    def snapshot(self):
        """Every live object of every bucket in key order, as plain JSON (a body as text when it is UTF-8)."""
        self._purge()
        out = {}
        for b in self.buckets.values():
            rows = []
            for k in b.keys:
                o = b.objects[k]
                try:
                    body = o.body.decode("utf-8")
                except UnicodeDecodeError:
                    body = {"$base64": base64.b64encode(o.body).decode("ascii")}
                rows.append({"Key": k, "Size": len(o.body), "ETag": o.etag, "ContentType": o.content_type,
                             "Metadata": dict(o.metadata), "LastModified": o.last_modified.isoformat(), "Body": body})
            out[b.name] = rows
        return {"buckets": out}
