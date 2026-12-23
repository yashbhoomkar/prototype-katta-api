"""The object store's state that only boto3's S3 client of `katta.aws` can reach: versions and delete markers,
multipart uploads, ranges, copies, tags, storage class and stored headers, and object lock (23-LLD-JUDGE-PLAN.md
section 13).

Why apart from blob.py and loaded on the first such call (or by a versioned bucket): the generic S3 client has none of
this, and a design without the library must build and run exactly as before. A call the generic client also has goes
through the part's own method, so bytes, stats, ETags and errors are the same.

Rules and error codes follow the Amazon S3 API reference and the User Guide pages "Conditional requests",
"Versioning", "Multipart upload limits", "Categorizing your storage using tags", "Using S3 Object Lock" and
"Controlling ownership of objects" on docs.aws.amazon.com, from botocore 1.45.7's model (2026-12-23).
"""

import base64
import hashlib
from bisect import bisect_left, bisect_right, insort
from urllib.parse import quote

from ..errors import ClientError
from .blob import _DEFAULT_CONTENT_TYPE, _MAX_KEYS, _etag_matches, _ok

# Why these: "Multipart upload limits": parts 1 to 10,000, every part but the last at least 5 MiB
_MAX_PARTS, _MIN_PART = 10_000, 5 << 20
# Why: DeleteObjects takes at most this many keys a request
_MAX_DELETE = 1000
# Why: "Categorizing your storage using tags": at most 10 tags on an object
_MAX_TAGS = 10
# Why: objects in these classes are read only after a restore
_ARCHIVED = ("GLACIER", "DEEP_ARCHIVE")
# Why: what a write stores and a read hands back unchanged
_STORED = ("CacheControl", "ContentDisposition", "ContentEncoding", "ContentLanguage", "Expires",
           "WebsiteRedirectLocation", "ServerSideEncryption", "SSEKMSKeyId", "BucketKeyEnabled",
           "SSECustomerAlgorithm", "StorageClass")
_LOCK = ("ObjectLockMode", "ObjectLockRetainUntilDate", "ObjectLockLegalHoldStatus")
# Why one owner: there is one account
_OWNER = {"DisplayName": "katta", "ID": hashlib.sha256(b"katta-owner").hexdigest()}


def _digest(*pieces):
    """An opaque id, the same for the same seed and order of calls."""
    return base64.urlsafe_b64encode(hashlib.sha256("\0".join(map(str, pieces)).encode()).digest()).decode()[:32]


class BlobS3:
    """Per part: the extra state, and the handlers added to the part's operation table."""

    # Why the part itself: writes go through its one `_save`, so ETag, expiry and counters are the generic ones
    def __init__(self, part):
        self.p = part
        self.seq = 0          # for version and upload ids
        self.versions = {}    # (bucket, key) -> [[version id, StoredObject or None (delete marker), modified ms]]
        self.marked = {}      # bucket -> sorted keys that have versions
        self.uploads = {}     # (bucket, upload id) -> {"key", "initiated", "attrs", "parts": {n: (bytes, etag, ms)}}

    # Why the labels: the meter and the trace show each call by what S3 calls it, the same as the generic client's
    def table(self):
        ops = {"PutObject": (self.put, True), "GetObject": (self.get, False), "HeadObject": (self.head, False),
               "DeleteObject": (self.delete, True), "DeleteObjects": (self.delete_many, True),
               "ListObjectsV2": (self.list_v2, False), "ListObjects": (self.list_v1, False),
               "ListObjectVersions": (self.list_versions, False), "CopyObject": (self.copy, True),
               "ReadSource": (self.read_source, False, "GetObject"),
               "CreateMultipartUpload": (self.create_upload, True), "UploadPart": (self.upload_part, True),
               "UploadPartCopy": (self.upload_part_copy, True),
               "CompleteMultipartUpload": (self.complete_upload, True),
               "AbortMultipartUpload": (self.abort_upload, True), "ListMultipartUploads": (self.list_uploads, False),
               "ListParts": (self.list_parts, False), "GetPart": (self.get_part, False),
               "GetObjectAttributes": (self.attributes, False), "GetObjectTagging": (self.get_tags, False),
               "PutObjectTagging": (self.put_tags, True), "DeleteObjectTagging": (self.delete_tags, True),
               "GetObjectRetention": (self.get_retention, False), "PutObjectRetention": (self.put_retention, True),
               "GetObjectLegalHold": (self.get_hold, False), "PutObjectLegalHold": (self.put_hold, True),
               "HeadBucket": (self.bucket_facts, False), "GetBucketLocation": (self.bucket_facts, False),
               "GetBucketVersioning": (self.bucket_facts, False), "ListBuckets": (self.bucket_facts, False)}
        return {f"s3.{name}": (op[0], op[1], op[2] if len(op) > 2 else name) for name, op in ops.items()}

    def versioned_table(self):
        """The generic client's calls on a part with a versioned bucket, so they keep and report versions too."""
        return {name: (handler, write) for name, (handler, write, _) in
                ((n, self.table()[f"s3.{n}"]) for n in ("PutObject", "GetObject", "HeadObject", "DeleteObject"))}

    def clear(self):
        """For the `flush` fault: nothing of an object outlives its bytes."""
        self.versions.clear()
        self.marked.clear()
        self.uploads.clear()

    # ---- errors -----------------------------------------------------------------------------------------------
    def fail(self, op, code, message, status, **extra):
        return self.p._error(op, code, message, status, **extra)

    # ---- versions ---------------------------------------------------------------------------------------------
    def new_id(self, *about):
        self.seq += 1
        return _digest(self.p.name, self.seq, *about)

    def added(self, bucket, key, obj, old):
        """Called by the part's `_save` on a versioned bucket: the write is a new version, the old one stays."""
        entries = self.versions.get((bucket.name, key))
        if entries is None:
            entries = self.versions[bucket.name, key] = []
            insort(self.marked.setdefault(bucket.name, []), key)
        version = self.new_id(bucket.name, key)
        entries.append([version, obj, obj.modified_ms])
        self.extra(obj)["VersionId"] = version
        if old is not None:
            # Why added back: a noncurrent version still takes storage
            bucket.bytes += len(old.body)

    def expired(self, bucket, key, size):
        """A lifecycle expiry or a delete without a version: a delete marker, the old version stays."""
        bucket.bytes += size
        marker = self.new_id(bucket.name, key)
        self.versions[bucket.name, key].append([marker, None, self.p._clock.epoch_ms])
        return marker

    @staticmethod
    def extra(obj, make=True):
        """What only this client keeps about an object. Why in `native`: it goes and comes with the object."""
        if obj.native is None:
            if not make:
                return {}
            obj.native = {}
        found = obj.native.get("s3")
        if found is None:
            if not make:
                return {}
            found = obj.native["s3"] = {}
        return found

    def entry(self, bucket, key, version, op):
        """The StoredObject a version id names (never a delete marker)."""
        if bucket.versioned:
            for held, obj, _ in self.versions.get((bucket.name, key), ()):
                if held == version:
                    if obj is None:
                        raise self.fail(op, "MethodNotAllowed",
                                        "The specified method is not allowed against this resource.", 405)
                    return obj
        elif version == "null" and key in bucket.objects:
            return bucket.objects[key]
        raise self.fail(op, "NoSuchVersion", "The specified version does not exist.", 404, Key=key,
                        VersionId=version)

    def find(self, bucket, params, op):
        """The object a call names, current or by VersionId; its absence as S3 reports it."""
        key, version = params["Key"], params.get("VersionId")
        if version is not None:
            return self.entry(bucket, key, version, op)
        obj = bucket.objects.get(key)
        if obj is None:
            raise self.p._no_such_key(op, key)
        return obj

    # ---- writes -----------------------------------------------------------------------------------------------
    def attrs(self, bucket, params, op):
        """The stored headers, tags, checksums and lock settings a write gives, checked before anything is stored."""
        out = {k: params[k] for k in _STORED if k in params}
        if out.get("StorageClass") == "STANDARD":
            del out["StorageClass"]
        if "Tags" in params:
            out["Tags"] = self.checked_tags(params["Tags"], op)
        sums = {k: v for k, v in params.items() if k.startswith("Checksum") and k != "ChecksumMode"}
        if sums:
            out["Checksums"] = sums
        if "SSECustomerKeyMD5" in params:
            out["SSECustomerKeyMD5"] = params["SSECustomerKeyMD5"]
        lock = {k: params[k] for k in _LOCK if k in params}
        if lock:
            if not bucket.object_lock:
                raise self.fail(op, "InvalidRequest", "Bucket is missing Object Lock Configuration", 400)
            out.update(lock)
        return out

    def checked_tags(self, pairs, op):
        keys = [k for k, _ in pairs]
        if len(pairs) > _MAX_TAGS:
            raise self.fail(op, "BadRequest", "Object tags cannot be greater than 10", 400)
        if len(set(keys)) != len(keys):
            raise self.fail(op, "InvalidTag", "Cannot provide multiple Tags with the same key", 400)
        return dict(pairs)

    def stored(self, bucket, obj, reply):
        """A write's reply with what only this client's reply adds."""
        extra = self.extra(obj, make=False)
        if "VersionId" in extra:
            reply["VersionId"] = extra["VersionId"]
        for name in ("ServerSideEncryption", "SSEKMSKeyId", "BucketKeyEnabled", "SSECustomerAlgorithm",
                     "SSECustomerKeyMD5"):
            if name in extra:
                reply[name] = extra[name]
        reply.update(extra.get("Checksums", {}))
        return reply

    def keep(self, obj, attrs):
        if attrs:
            self.extra(obj).update(attrs)

    def put(self, bucket, params, ctx, op):
        attrs = self.attrs(bucket, params, "PutObject")
        # Why the part's own: conditions, ETag, expiry, counters and trace facts are the generic client's
        reply = self.p._put(bucket, params, ctx, "PutObject")
        obj = bucket.objects[params["Key"]]
        self.keep(obj, attrs)
        return self.stored(bucket, obj, reply)

    def save(self, bucket, key, body, content_type, metadata, attrs):
        """A write made from other bytes (copy, multipart): stored as any other."""
        obj = self.p._save(bucket, key, body, content_type or _DEFAULT_CONTENT_TYPE, dict(metadata or {}))
        self.keep(obj, attrs)
        return obj

    def conditions(self, bucket, params, op):
        """If-None-Match "*" and If-Match on a write's destination, as PutObject answers them."""
        key = params["Key"]
        old = bucket.objects.get(key)
        if "IfNoneMatch" in params and old is not None:
            raise self.p._precondition(op, "If-None-Match")
        if "IfMatch" in params:
            if old is None:
                raise self.p._no_such_key(op, key)
            if not _etag_matches(params["IfMatch"], old.etag):
                raise self.p._precondition(op, "If-Match")

    # ---- reads ------------------------------------------------------------------------------------------------
    def readable(self, bucket, params, ctx, op):
        """The object for GET and HEAD after version, conditions and encryption."""
        key = params["Key"]
        if params.get("VersionId") is None:
            obj = self.p._read(bucket, params, ctx, op)
        else:
            ctx.detail = {"bucket": bucket.name, "key": key, "found": True}
            obj = self.entry(bucket, key, params["VersionId"], op)
            if "IfMatch" in params and not _etag_matches(params["IfMatch"], obj.etag):
                raise self.p._precondition(op, "If-Match")
            if "IfNoneMatch" in params and _etag_matches(params["IfNoneMatch"], obj.etag):
                raise self.fail(op, "304", "Not Modified", 304)
        # Why the ETag conditions win: "Conditional requests" says a true If-Match or If-None-Match decides
        second = obj.modified_ms // 1000
        if "IfUnmodifiedSince" in params and "IfMatch" not in params and second > params["IfUnmodifiedSince"]:
            raise self.p._precondition(op, "If-Unmodified-Since")
        if "IfModifiedSince" in params and "IfNoneMatch" not in params and second <= params["IfModifiedSince"]:
            raise ClientError({"Error": {"Code": "304", "Message": "Not Modified"},
                               "ResponseMetadata": {"HTTPStatusCode": 304}}, op)
        held = self.extra(obj, make=False).get("SSECustomerKeyMD5")
        given = params.get("SSECustomerKeyMD5")
        if held != given:
            if held is None or given is None:
                raise self.fail(op, "InvalidRequest", "The object was stored using a form of Server Side Encryption. "
                                "The correct parameters must be provided to retrieve the object.", 400)
            raise self.fail(op, "AccessDenied", "Access Denied", 403)
        return obj

    def describe(self, bucket, obj, params):
        """HeadObject's reply: the generic fields, then what this client stored."""
        out = self.p._describe(obj)
        extra = self.extra(obj, make=False)
        for name, value in extra.items():
            if name in _STORED:
                out[name] = value
        if "Expires" in out:
            out["Expires"] = self.p._modified(out["Expires"] * 1000)
        if "ObjectLockRetainUntilDate" in extra:
            out["ObjectLockMode"] = extra["ObjectLockMode"]
            out["ObjectLockRetainUntilDate"] = self.p._modified(extra["ObjectLockRetainUntilDate"] * 1000)
        if "ObjectLockLegalHoldStatus" in extra:
            out["ObjectLockLegalHoldStatus"] = extra["ObjectLockLegalHoldStatus"]
        if "SSECustomerKeyMD5" in extra:
            out["SSECustomerKeyMD5"] = extra["SSECustomerKeyMD5"]
        if "VersionId" in extra:
            out["VersionId"] = extra["VersionId"]
        if params.get("ChecksumMode") == "ENABLED":
            out.update(extra.get("Checksums", {}))
        return out

    @staticmethod
    def span(header, size):
        """(first, last) byte of a Range header, None for the whole object (S3 ignores a header it cannot read), and
        False when the range starts past the end."""
        unit, _, spec = header.partition("=")
        first, dash, last = spec.strip().partition("-")
        if unit.strip() != "bytes" or not dash or "," in spec:
            return None
        if not first:
            if not last.isdigit():
                return None
            return (max(0, size - int(last)), size - 1) if int(last) and size else False
        if not first.isdigit() or (last and (not last.isdigit() or int(last) < int(first))):
            return None
        if int(first) >= size:
            return False
        return int(first), min(int(last), size - 1) if last else size - 1

    def narrow(self, obj, params, out, op):
        """(body, reply) cut to the Range or the multipart PartNumber the request names."""
        body, header, number = obj.body, params.get("Range"), params.get("PartNumber")
        if number is not None:
            sizes = self.extra(obj, make=False).get("Parts") or [len(body)]
            if not 1 <= number <= len(sizes):
                raise self.fail(op, "InvalidPartNumber", "The requested partnumber is not satisfiable", 416)
            start = sum(sizes[:number - 1])
            span = (start, start + sizes[number - 1] - 1)
            out["PartsCount"] = len(sizes)
        elif header is not None:
            span = self.span(header, len(body))
        else:
            return body, out
        if span is False:
            raise self.fail(op, "InvalidRange", "The requested range is not satisfiable", 416)
        if span is None:
            return body, out
        piece = body[span[0]:span[1] + 1]
        out["ContentLength"] = len(piece)
        out["ContentRange"] = f"bytes {span[0]}-{span[1]}/{len(body)}"
        out["ResponseMetadata"] = {**out["ResponseMetadata"], "HTTPStatusCode": 206}
        return piece, out

    def get(self, bucket, params, ctx, op):
        obj = self.readable(bucket, params, ctx, "GetObject")
        extra = self.extra(obj, make=False)
        if extra.get("StorageClass") in _ARCHIVED:
            raise self.fail("GetObject", "InvalidObjectState", "The operation is not valid for the object's storage "
                            "class", 403, StorageClass=extra["StorageClass"])
        out = self.describe(bucket, obj, params)
        if extra.get("Tags"):
            out["TagCount"] = len(extra["Tags"])
        body, out = self.narrow(obj, params, _ok(out), "GetObject")
        self.p._stats["bytes_read"] += len(body)
        out["Body"] = body
        return out

    def head(self, bucket, params, ctx, op):
        obj = self.readable(bucket, params, ctx, "HeadObject")
        return self.narrow(obj, params, _ok(self.describe(bucket, obj, params)), "HeadObject")[1]

    def attributes(self, bucket, params, ctx, op):
        ctx.detail = {"bucket": bucket.name, "key": params["Key"]}
        obj = self.find(bucket, params, "GetObjectAttributes")
        extra, wanted = self.extra(obj, make=False), params["ObjectAttributes"]
        out = {"LastModified": obj.last_modified}
        if "VersionId" in extra:
            out["VersionId"] = extra["VersionId"]
        if "ETag" in wanted:
            out["ETag"] = obj.etag.strip('"')
        if "ObjectSize" in wanted:
            out["ObjectSize"] = len(obj.body)
        if "StorageClass" in wanted:
            out["StorageClass"] = extra.get("StorageClass", "STANDARD")
        if "Checksum" in wanted and extra.get("Checksums"):
            out["Checksum"] = dict(extra["Checksums"])
        if "ObjectParts" in wanted and extra.get("Parts"):
            out["ObjectParts"] = {"TotalPartsCount": len(extra["Parts"])}
        return _ok(out)

    # ---- deletes ----------------------------------------------------------------------------------------------
    def locked(self, obj, bypass):
        """Whether object lock refuses to destroy this version now."""
        extra = self.extra(obj, make=False)
        if extra.get("ObjectLockLegalHoldStatus") == "ON":
            return True
        until = extra.get("ObjectLockRetainUntilDate")
        if until is None or until * 1000 <= self.p._clock.epoch_ms:
            return False
        return extra.get("ObjectLockMode") == "COMPLIANCE" or not bypass

    def remove(self, bucket, key, version, params, op):
        """One delete: the reply fields of DeleteObject."""
        if not bucket.versioned:
            if version not in (None, "null"):
                raise self.fail(op, "InvalidArgument", "Invalid version id specified", 400,
                                ArgumentName="versionId", ArgumentValue=version)
            if key in bucket.objects:
                self.p._remove(bucket, key)
                self.p._expiry.remove((bucket.name, key))
            return {}
        if version is None:
            size = 0
            if key in bucket.objects:
                size = len(bucket.objects[key].body)
                self.p._remove(bucket, key)
                self.p._expiry.remove((bucket.name, key))
            if (bucket.name, key) not in self.versions:
                self.versions[bucket.name, key] = []
                insort(self.marked.setdefault(bucket.name, []), key)
            return {"DeleteMarker": True, "VersionId": self.expired(bucket, key, size)}
        entries = self.versions.get((bucket.name, key), [])
        for at, (held, obj, _) in enumerate(entries):
            if held == version:
                break
        else:
            return {"VersionId": version}
        if obj is not None and self.locked(obj, params.get("BypassGovernanceRetention")):
            raise self.fail(op, "AccessDenied", "Access Denied because object protected by object lock.", 403)
        latest = at == len(entries) - 1
        del entries[at]
        current = bucket.objects.get(key)
        if obj is not None and obj is current:
            # Why through the part: it keeps the sorted key list and the byte count
            self.p._remove(bucket, key)
            self.p._expiry.remove((bucket.name, key))
        elif obj is not None:
            bucket.bytes -= len(obj.body)
        if latest and entries and entries[-1][1] is not None:
            # Why: the version before becomes current again
            back = entries[-1][1]
            bucket.objects[key] = back
            insort(bucket.keys, key)
        if not entries:
            del self.versions[bucket.name, key]
            keys = self.marked[bucket.name]
            del keys[bisect_left(keys, key)]
        return {"VersionId": version, **({"DeleteMarker": True} if obj is None else {})}

    def delete(self, bucket, params, ctx, op):
        key = params["Key"]
        ctx.detail = {"bucket": bucket.name, "key": key, "existed": key in bucket.objects}
        if "IfMatch" in params:
            obj = bucket.objects.get(key)
            if obj is None:
                raise self.p._no_such_key("DeleteObject", key)
            if not _etag_matches(params["IfMatch"], obj.etag):
                raise self.p._precondition("DeleteObject", "If-Match")
        return _ok(self.remove(bucket, key, params.get("VersionId"), params, "DeleteObject"), status=204)

    def delete_many(self, bucket, params, ctx, op):
        named = params["Delete"]["Objects"]
        if not 1 <= len(named) <= _MAX_DELETE:
            raise self.fail("DeleteObjects", "MalformedXML", "The XML you provided was not well-formed or did not "
                            "validate against our published schema", 400)
        done, errors = [], []
        for item in named:
            key, version = item["Key"], item.get("VersionId")
            try:
                if "ETag" in item:
                    obj = bucket.objects.get(key)
                    if obj is None or not _etag_matches(item["ETag"], obj.etag):
                        raise self.p._precondition("DeleteObjects", "If-Match")
                result = self.remove(bucket, key, version, params, "DeleteObjects")
            except ClientError as err:
                errors.append({"Key": key, **({"VersionId": version} if version else {}),
                               "Code": err.response["Error"]["Code"], "Message": err.response["Error"]["Message"]})
                continue
            entry = {"Key": key}
            if version is not None:
                entry["VersionId"] = version
            if result.get("DeleteMarker"):
                entry["DeleteMarker"] = True
                entry["DeleteMarkerVersionId"] = result["VersionId"]
            done.append(entry)
        ctx.detail = {"bucket": bucket.name, "deleted": len(done), "failed": len(errors)}
        out = {} if params["Delete"].get("Quiet") or not done else {"Deleted": done}
        if errors:
            out["Errors"] = errors
        return _ok(out)

    # ---- listings ---------------------------------------------------------------------------------------------
    # Why all three tests: a marker ending in the delimiter is a returned group only when it starts with the prefix and
    # holds no earlier delimiter after it; StartAfter="photos/" under Prefix="photos/" is just a key to start after
    @staticmethod
    def is_group(marker, prefix, delimiter):
        if not delimiter or not marker.startswith(prefix):
            return False
        cut = marker.find(delimiter, len(prefix))
        return cut >= 0 and cut + len(delimiter) == len(marker)

    @staticmethod
    def walk(keys, prefix, delimiter, after, most):
        """([(key or common prefix, is a prefix)], truncated, last): one page of a sorted key list. Why from a bisect
        and jumping over each group: a page costs its entries, not the bucket."""
        i = bisect_left(keys, prefix)
        if after:
            if BlobS3.is_group(after, prefix, delimiter):
                after += "\U0010ffff"
            i = max(i, bisect_right(keys, after))
        items, last = [], None
        while i < len(keys) and keys[i].startswith(prefix):
            if len(items) >= most:
                return items, bool(items), last
            key = keys[i]
            cut = key.find(delimiter, len(prefix)) if delimiter else -1
            if cut < 0:
                items.append((key, False))
                last = key
                i += 1
            else:
                last = key[:cut + len(delimiter)]
                items.append((last, True))
                i = bisect_right(keys, last + "\U0010ffff", i)
        return items, False, last

    def listed(self, bucket, key, owner):
        obj = bucket.objects[key]
        out = {"Key": key, "LastModified": obj.last_modified, "ETag": obj.etag, "Size": len(obj.body),
               "StorageClass": self.extra(obj, make=False).get("StorageClass", "STANDARD")}
        if owner:
            out["Owner"] = dict(_OWNER)
        return out

    def page(self, bucket, params, ctx, after, owner):
        """The common part of ListObjects and ListObjectsV2: (reply fields, truncated, last item)."""
        prefix, delimiter = params.get("Prefix", ""), params.get("Delimiter")
        most = min(params.get("MaxKeys", _MAX_KEYS), _MAX_KEYS)
        items, truncated, last = self.walk(bucket.keys, prefix, delimiter, after, most)
        enc = (lambda s: quote(s, safe="/")) if params.get("EncodingType") == "url" else (lambda s: s)
        contents = [self.listed(bucket, k, owner) for k, grouped in items if not grouped]
        for c in contents:
            c["Key"] = enc(c["Key"])
        out = {"IsTruncated": truncated, "Name": bucket.name, "Prefix": enc(prefix), "MaxKeys": most}
        if delimiter:
            out["Delimiter"] = enc(delimiter)
        if params.get("EncodingType"):
            out["EncodingType"] = params["EncodingType"]
        if contents:
            out["Contents"] = contents
        groups = [{"Prefix": enc(k)} for k, grouped in items if grouped]
        if groups:
            out["CommonPrefixes"] = groups
        self.p._stats["lists"] += 1
        self.p._stats["keys_listed"] += len(items)
        ctx.detail = {"bucket": bucket.name, "prefix": prefix, "returned": len(items), "truncated": truncated}
        return out, truncated, last

    def list_v2(self, bucket, params, ctx, op):
        if "Delimiter" not in params and "EncodingType" not in params and not params.get("FetchOwner"):
            # Why the generic listing: the same calls must give the same page and token
            out = self.p._list(bucket, params, ctx, "ListObjectsV2")
            for c in out.get("Contents", ()):
                stored = self.extra(bucket.objects[c["Key"]], make=False).get("StorageClass")
                if stored:
                    c["StorageClass"] = stored
            return out
        token = params.get("ContinuationToken")
        after = self.p._untoken(token, "ListObjectsV2") if token is not None else params.get("StartAfter")
        out, truncated, last = self.page(bucket, params, ctx, after, params.get("FetchOwner"))
        out["KeyCount"] = len(out.get("Contents", ())) + len(out.get("CommonPrefixes", ()))
        if token is not None:
            out["ContinuationToken"] = token
        if "StartAfter" in params:
            out["StartAfter"] = params["StartAfter"]
        if truncated:
            out["NextContinuationToken"] = self.p._token(last)
        return _ok(out)

    def list_v1(self, bucket, params, ctx, op):
        marker = params.get("Marker", "")
        out, truncated, last = self.page(bucket, params, ctx, marker, True)
        out["Marker"] = marker
        # Why only with a delimiter: without one the last key is the next marker, and S3 sends none
        if truncated and params.get("Delimiter"):
            out["NextMarker"] = last
        return _ok(out)

    def history(self, bucket, key):
        """Every version of a key, newest first: [(version id, object or None, modified ms)]."""
        if bucket.versioned:
            return self.versions.get((bucket.name, key), [])[::-1]
        obj = bucket.objects[key]
        return [("null", obj, obj.modified_ms)]

    def list_versions(self, bucket, params, ctx, op):
        prefix, delimiter = params.get("Prefix", ""), params.get("Delimiter")
        most = min(params.get("MaxKeys", _MAX_KEYS), _MAX_KEYS)
        keys = self.marked.get(bucket.name, []) if bucket.versioned else bucket.keys
        key_marker, version_marker = params.get("KeyMarker", ""), params.get("VersionIdMarker")
        if version_marker and not key_marker:
            raise self.fail("ListObjectVersions", "InvalidArgument", "A version-id marker cannot be specified without "
                            "a key marker.", 400)
        versions, markers, groups, count, last = [], [], [], 0, None
        truncated = False
        i = bisect_left(keys, prefix)
        if key_marker:
            skip_group = self.is_group(key_marker, prefix, delimiter)
            find = bisect_left if version_marker else bisect_right
            i = max(i, find(keys, key_marker + "\U0010ffff" if skip_group else key_marker))
        while i < len(keys) and keys[i].startswith(prefix) and not truncated:
            key = keys[i]
            cut = key.find(delimiter, len(prefix)) if delimiter else -1
            if cut >= 0:
                group = key[:cut + len(delimiter)]
                if count >= most:
                    truncated = True
                    break
                groups.append({"Prefix": group})
                count, last = count + 1, (group, None)
                i = bisect_right(keys, group + "\U0010ffff", i)
                continue
            history = self.history(bucket, key)
            start = 0
            if version_marker and key == key_marker:
                start = next((n + 1 for n, e in enumerate(history) if e[0] == version_marker), len(history))
            for n in range(start, len(history)):
                version, obj, ms = history[n]
                if count >= most:
                    truncated = True
                    break
                entry = {"Key": key, "VersionId": version, "IsLatest": n == 0, "Owner": dict(_OWNER),
                         "LastModified": self.p._modified(ms)}
                if obj is None:
                    markers.append(entry)
                else:
                    entry.update(ETag=obj.etag, Size=len(obj.body),
                                 StorageClass=self.extra(obj, make=False).get("StorageClass", "STANDARD"))
                    versions.append(entry)
                count, last = count + 1, (key, version)
            i += 1
        out = {"IsTruncated": truncated, "Name": bucket.name, "Prefix": prefix, "KeyMarker": key_marker,
               "VersionIdMarker": version_marker or "", "MaxKeys": most}
        for name, found in (("Versions", versions), ("DeleteMarkers", markers), ("CommonPrefixes", groups)):
            if found:
                out[name] = found
        if delimiter:
            out["Delimiter"] = delimiter
        if truncated and last:
            out["NextKeyMarker"] = last[0]
            if last[1] is not None:
                out["NextVersionIdMarker"] = last[1]
        self.p._stats["lists"] += 1
        self.p._stats["keys_listed"] += count
        ctx.detail = {"bucket": bucket.name, "prefix": prefix, "returned": count, "truncated": truncated}
        return _ok(out)

    # ---- copies -----------------------------------------------------------------------------------------------
    def source(self, params, op):
        """The bytes and facts of a copy's source: read by the client from another part, else found here."""
        given = params.get("SourceData")
        if given is not None:
            return given
        where = params["CopySource"]
        bucket = self.p.buckets[where["Bucket"]]
        obj = self.find(bucket, where, op)
        extra = self.extra(obj, make=False)
        if extra.get("StorageClass") in _ARCHIVED:
            raise self.fail(op, "InvalidObjectState", "Operation is not valid for the source object's storage class",
                            403)
        return {"Body": obj.body, "ETag": obj.etag, "LastModified": obj.last_modified, "Seconds": obj.modified_ms // 1000,
                "ContentType": obj.content_type, "Metadata": dict(obj.metadata), "Extra": dict(extra)}

    def read_source(self, bucket, params, ctx, op):
        """The source of a copy whose destination is in another object storage part."""
        where = params["CopySource"]
        ctx.detail = {"bucket": where["Bucket"], "key": where["Key"]}
        found = self.source(params, "CopyObject")
        self.p._stats["bytes_read"] += len(found["Body"])
        return found

    def source_conditions(self, source, params, op):
        etag, second = source["ETag"], source["Seconds"]
        match, none = params.get("CopySourceIfMatch"), params.get("CopySourceIfNoneMatch")
        since, unchanged = params.get("CopySourceIfModifiedSince"), params.get("CopySourceIfUnmodifiedSince")
        if (match is not None and not _etag_matches(match, etag)) or \
                (unchanged is not None and match is None and second > unchanged) or \
                (none is not None and _etag_matches(none, etag)) or \
                (since is not None and none is None and second <= since):
            raise self.p._precondition(op, "x-amz-copy-source-If")

    def copy(self, bucket, params, ctx, op):
        key, where = params["Key"], params["CopySource"]
        ctx.detail = {"bucket": bucket.name, "key": key, "from": f"{where['Bucket']}/{where['Key']}"}
        source = self.source(params, "CopyObject")
        self.source_conditions(source, params, "CopyObject")
        replace = params.get("MetadataDirective") == "REPLACE"
        retag = params.get("TaggingDirective") == "REPLACE"
        old_extra = source["Extra"]
        if (where["Bucket"], where["Key"]) == (bucket.name, key) and where.get("VersionId") is None and not replace \
                and not retag and not any(k in params for k in ("StorageClass", "ServerSideEncryption",
                                                                "WebsiteRedirectLocation", "SSEKMSKeyId")):
            raise self.fail("CopyObject", "InvalidRequest", "This copy request is illegal because it is trying to copy "
                            "an object to itself without changing the object's metadata, storage class, website "
                            "redirect location or encryption attributes.", 400)
        self.conditions(bucket, params, "CopyObject")
        attrs = self.attrs(bucket, params, "CopyObject")
        # Why only these carried over: S3 copies the headers and tags, never the storage class or the lock
        carried = () if replace else ("CacheControl", "ContentDisposition", "ContentEncoding", "ContentLanguage",
                                      "Expires")
        kept = {k: old_extra[k] for k in carried if k in old_extra}
        if not retag and "Tags" in old_extra:
            kept["Tags"] = dict(old_extra["Tags"])
            attrs.pop("Tags", None)
        if "Checksums" in old_extra:
            kept["Checksums"] = dict(old_extra["Checksums"])
        obj = self.save(bucket, key, source["Body"],
                        params.get("ContentType") if replace else source["ContentType"],
                        params.get("Metadata") if replace else source["Metadata"], {**kept, **attrs})
        self.p._stats["bytes_written"] += len(source["Body"])
        out = {"CopyObjectResult": {"ETag": obj.etag, "LastModified": obj.last_modified}}
        if "VersionId" in old_extra:
            out["CopySourceVersionId"] = old_extra["VersionId"]
        return _ok(self.stored(bucket, obj, out))

    # ---- multipart uploads ------------------------------------------------------------------------------------
    def upload(self, bucket, params, op):
        found = self.uploads.get((bucket.name, params["UploadId"]))
        if found is None or found["key"] != params["Key"]:
            raise self.fail(op, "NoSuchUpload", "The specified upload does not exist. The upload ID may be invalid, or "
                            "the upload may have been aborted or completed.", 404, UploadId=params["UploadId"])
        return found

    def create_upload(self, bucket, params, ctx, op):
        key = params["Key"]
        ctx.detail = {"bucket": bucket.name, "key": key}
        attrs = self.attrs(bucket, params, "CreateMultipartUpload")
        upload = self.new_id(bucket.name, key)
        self.uploads[bucket.name, upload] = {"key": key, "initiated": self.p._clock.epoch_ms, "attrs": attrs,
                                             "content_type": params.get("ContentType"),
                                             "metadata": params.get("Metadata"), "parts": {}}
        return _ok({"Bucket": bucket.name, "Key": key, "UploadId": upload})

    def part(self, bucket, params, op, data):
        number = params["PartNumber"]
        if not 1 <= number <= _MAX_PARTS:
            raise self.fail(op, "InvalidArgument", "Part number must be an integer between 1 and 10000, inclusive", 400,
                            ArgumentName="partNumber", ArgumentValue=number)
        parts = self.upload(bucket, params, op)["parts"]
        etag = '"%s"' % hashlib.md5(data).hexdigest()
        # Why counted now: the parts of an unfinished upload are stored (and billed) until completed or aborted
        bucket.bytes += len(data) - (len(parts[number][0]) if number in parts else 0)
        parts[number] = (data, etag, self.p._clock.epoch_ms)
        self.p._stats["bytes_written"] += len(data)
        return etag

    def upload_part(self, bucket, params, ctx, op):
        data = params.get("Body", b"")
        ctx.detail = {"bucket": bucket.name, "key": params["Key"], "part": params["PartNumber"], "size": len(data)}
        out = {"ETag": self.part(bucket, params, "UploadPart", data)}
        out.update({k: v for k, v in params.items() if k.startswith("Checksum") and k != "ChecksumAlgorithm"})
        return _ok(out)

    def upload_part_copy(self, bucket, params, ctx, op):
        ctx.detail = {"bucket": bucket.name, "key": params["Key"], "part": params["PartNumber"]}
        source = self.source(params, "UploadPartCopy")
        self.source_conditions(source, params, "UploadPartCopy")
        data, wanted = source["Body"], params.get("CopySourceRange")
        if wanted is not None:
            span = self.span(wanted, len(data))
            if not span:
                raise self.fail("UploadPartCopy", "InvalidArgument", "Range specified is not valid for source object "
                                f"of size: {len(data)}", 400)
            data = data[span[0]:span[1] + 1]
        etag = self.part(bucket, params, "UploadPartCopy", data)
        return _ok({"CopyPartResult": {"ETag": etag,
                                       "LastModified": self.p._modified(self.p._clock.epoch_ms)}})

    def complete_upload(self, bucket, params, ctx, op):
        key, name = params["Key"], "CompleteMultipartUpload"
        ctx.detail = {"bucket": bucket.name, "key": key}
        upload = self.upload(bucket, params, name)
        named = (params.get("MultipartUpload") or {}).get("Parts") or []
        if not named:
            raise self.fail(name, "MalformedXML", "The XML you provided was not well-formed or did not validate "
                            "against our published schema", 400)
        numbers = [p.get("PartNumber") for p in named]
        if any(a >= b for a, b in zip(numbers, numbers[1:])):
            raise self.fail(name, "InvalidPartOrder", "The list of parts was not in ascending order. Parts must be "
                            "ordered by part number.", 400)
        held = upload["parts"]
        for p in named:
            found = held.get(p.get("PartNumber"))
            if found is None or not _etag_matches(p.get("ETag", ""), found[1]):
                raise self.fail(name, "InvalidPart", "One or more of the specified parts could not be found. The part "
                                "may not have been uploaded, or the specified entity tag may not match the part's "
                                "entity tag.", 400, PartNumber=p.get("PartNumber"))
        chosen = [held[n][0] for n in numbers]
        if params.get("MpuObjectSize", sum(map(len, chosen))) != sum(map(len, chosen)):
            raise self.fail(name, "InvalidRequest", "The provided x-amz-mp-object-size does not match the size of the "
                            "parts.", 400)
        if any(len(piece) < _MIN_PART for piece in chosen[:-1]):
            raise self.fail(name, "EntityTooSmall", "Your proposed upload is smaller than the minimum allowed object "
                            "size.", 400)
        self.conditions(bucket, params, name)
        self.forget_upload(bucket, params["UploadId"])
        body = b"".join(chosen)
        obj = self.save(bucket, key, body, upload["content_type"], upload["metadata"],
                        {**upload["attrs"], "Parts": [len(c) for c in chosen]})
        # Why not the MD5 of the bytes: a multipart ETag is the MD5 of the parts' MD5s and their count
        obj.etag = '"%s-%d"' % (hashlib.md5(b"".join(hashlib.md5(c).digest() for c in chosen)).hexdigest(),
                                len(chosen))
        out = {"Location": f"https://{bucket.name}.s3.amazonaws.com/{quote(key)}", "Bucket": bucket.name, "Key": key,
               "ETag": obj.etag}
        return _ok(self.stored(bucket, obj, out))

    def forget_upload(self, bucket, upload):
        found = self.uploads.pop((bucket.name, upload))
        bucket.bytes -= sum(len(p[0]) for p in found["parts"].values())

    def abort_upload(self, bucket, params, ctx, op):
        ctx.detail = {"bucket": bucket.name, "key": params["Key"]}
        self.upload(bucket, params, "AbortMultipartUpload")
        self.forget_upload(bucket, params["UploadId"])
        return _ok(status=204)

    def list_uploads(self, bucket, params, ctx, op):
        prefix, most = params.get("Prefix", ""), min(params.get("MaxUploads", _MAX_KEYS), _MAX_KEYS)
        after = (params.get("KeyMarker", ""), params.get("UploadIdMarker", "\U0010ffff"))
        found = sorted((u["key"], upload, u["initiated"]) for (b, upload), u in self.uploads.items()
                       if b == bucket.name and u["key"].startswith(prefix) and (u["key"], upload) > after)
        page, truncated = found[:most], len(found) > most
        out = {"Bucket": bucket.name, "KeyMarker": after[0], "MaxUploads": most, "IsTruncated": truncated}
        if page:
            out["Uploads"] = [{"Key": k, "UploadId": u, "Initiated": self.p._modified(ms), "StorageClass": "STANDARD",
                               "Owner": dict(_OWNER), "Initiator": dict(_OWNER)} for k, u, ms in page]
        if truncated and page:
            out["NextKeyMarker"], out["NextUploadIdMarker"] = page[-1][0], page[-1][1]
        ctx.detail = {"bucket": bucket.name, "returned": len(page)}
        return _ok(out)

    def list_parts(self, bucket, params, ctx, op):
        upload = self.upload(bucket, params, "ListParts")
        most, after = min(params.get("MaxParts", _MAX_KEYS), _MAX_KEYS), int(params.get("PartNumberMarker", 0))
        numbers = sorted(n for n in upload["parts"] if n > after)
        page, truncated = numbers[:most], len(numbers) > most
        out = {"Bucket": bucket.name, "Key": params["Key"], "UploadId": params["UploadId"], "MaxParts": most,
               "PartNumberMarker": after, "IsTruncated": truncated, "StorageClass": "STANDARD"}
        if page:
            out["Parts"] = [{"PartNumber": n, "ETag": upload["parts"][n][1], "Size": len(upload["parts"][n][0]),
                             "LastModified": self.p._modified(upload["parts"][n][2])} for n in page]
            out["NextPartNumberMarker"] = page[-1]
        ctx.detail = {"bucket": bucket.name, "key": params["Key"], "returned": len(page)}
        return _ok(out)

    def get_part(self, bucket, params, ctx, op):
        ctx.detail = {"bucket": bucket.name, "key": params["Key"], "part": params["PartNumber"]}
        found = self.upload(bucket, params, "GetPart")["parts"].get(params["PartNumber"])
        if found is None:
            raise self.fail("GetPart", "NoSuchPart", "The specified part does not exist.", 404)
        data, etag, ms = found
        out = _ok({"ContentLength": len(data), "ETag": etag, "LastModified": self.p._modified(ms)})
        if "Range" in params:
            span = self.span(params["Range"], len(data))
            if span is False:
                raise self.fail("GetPart", "InvalidRange", "The requested range is not satisfiable", 416)
            if span:
                data = data[span[0]:span[1] + 1]
                out["ContentLength"] = len(data)
        self.p._stats["bytes_read"] += len(data)
        out["Body"] = data
        return out

    # ---- tags -------------------------------------------------------------------------------------------------
    def tagged(self, bucket, params, ctx, op):
        """The object a tag or lock call names, and its version id for the reply."""
        ctx.detail = {"bucket": bucket.name, "key": params["Key"]}
        obj = self.find(bucket, params, op)
        version = self.extra(obj, make=False).get("VersionId")
        return obj, {} if version is None else {"VersionId": version}

    def get_tags(self, bucket, params, ctx, op):
        obj, out = self.tagged(bucket, params, ctx, "GetObjectTagging")
        tags = self.extra(obj, make=False).get("Tags") or {}
        return _ok({**out, "TagSet": [{"Key": k, "Value": v} for k, v in tags.items()]})

    def put_tags(self, bucket, params, ctx, op):
        obj, out = self.tagged(bucket, params, ctx, "PutObjectTagging")
        self.extra(obj)["Tags"] = self.checked_tags(
            [(t["Key"], t["Value"]) for t in params["Tagging"]["TagSet"]], "PutObjectTagging")
        return _ok(out)

    def delete_tags(self, bucket, params, ctx, op):
        obj, out = self.tagged(bucket, params, ctx, "DeleteObjectTagging")
        self.extra(obj, make=False).pop("Tags", None)
        return _ok(out, status=204)

    # ---- object lock ------------------------------------------------------------------------------------------
    def lockable(self, bucket, params, ctx, op):
        if not bucket.object_lock:
            ctx.detail = {"bucket": bucket.name, "key": params["Key"]}
            raise self.fail(op, "InvalidRequest", "Bucket is missing Object Lock Configuration", 400)
        return self.extra(self.tagged(bucket, params, ctx, op)[0])

    def unset(self, op):
        return self.fail(op, "NoSuchObjectLockConfiguration", "The specified object does not have a ObjectLock "
                         "configuration", 404)

    def get_retention(self, bucket, params, ctx, op):
        extra = self.lockable(bucket, params, ctx, "GetObjectRetention")
        if "ObjectLockRetainUntilDate" not in extra:
            raise self.unset("GetObjectRetention")
        return _ok({"Retention": {"Mode": extra["ObjectLockMode"], "RetainUntilDate":
                                  self.p._modified(extra["ObjectLockRetainUntilDate"] * 1000)}})

    def put_retention(self, bucket, params, ctx, op):
        name = "PutObjectRetention"
        extra = self.lockable(bucket, params, ctx, name)
        wanted = params.get("Retention") or {}
        mode, until = wanted.get("Mode"), wanted.get("RetainUntilDate")
        now = self.p._clock.epoch_ms // 1000
        if until is not None and until <= now:
            raise self.fail(name, "InvalidArgument", "The retain until date must be in the future!", 400)
        held = extra.get("ObjectLockRetainUntilDate")
        if held is not None and held > now and (until is None or until < held or mode != extra["ObjectLockMode"]) \
                and not (extra["ObjectLockMode"] == "GOVERNANCE" and params.get("BypassGovernanceRetention")):
            # Why lengthening passes: a retention may always be extended
            raise self.fail(name, "AccessDenied", "Access Denied because object protected by object lock.", 403)
        if until is None:
            extra.pop("ObjectLockRetainUntilDate", None)
            extra.pop("ObjectLockMode", None)
        else:
            extra["ObjectLockRetainUntilDate"], extra["ObjectLockMode"] = until, mode
        return _ok()

    def get_hold(self, bucket, params, ctx, op):
        extra = self.lockable(bucket, params, ctx, "GetObjectLegalHold")
        if "ObjectLockLegalHoldStatus" not in extra:
            raise self.unset("GetObjectLegalHold")
        return _ok({"LegalHold": {"Status": extra["ObjectLockLegalHoldStatus"]}})

    def put_hold(self, bucket, params, ctx, op):
        self.lockable(bucket, params, ctx, "PutObjectLegalHold")["ObjectLockLegalHoldStatus"] = \
            (params.get("LegalHold") or {}).get("Status", "OFF")
        return _ok()

    # ---- the bucket -------------------------------------------------------------------------------------------
    def bucket_facts(self, bucket, params, ctx, op):
        """What the bucket calls answer; the client words each reply."""
        ctx.detail = {"bucket": bucket.name} if bucket is not None else {"account": self.p.name}
        return _ok({"Versioned": bucket is not None and bucket.versioned})
