"""`blob(name)`: the reader's S3 bucket, shaped like boto3's S3 client with the bucket filled in (24-FORMATS.md 6.3).

Why the client checks parameters itself: botocore validates before sending (ParamValidationError for an unknown,
missing or wrongly typed parameter), so the reader's mistake surfaces on the reader's own line and nothing reaches
the bucket. The part receives only bytes and checked values and does S3's work.

Why `Bucket=` is optional: 24 section 6.3 binds the bucket in `blob("images")`; boto3's client takes Bucket on every
call, so code copied from work that passes it still runs (and may name another bucket on the canvas).
"""

from ..errors import ClientError, NoSuchBucket, NoSuchKey, ParamValidationError

# Why per operation (required, optional): botocore names the valid parameters of each operation in its message.
_PARAMS = {
    "PutObject": ({"Key"}, {"Bucket", "Body", "ContentType", "Metadata", "IfNoneMatch", "IfMatch"}),
    "GetObject": ({"Key"}, {"Bucket", "IfMatch", "IfNoneMatch"}),
    "HeadObject": ({"Key"}, {"Bucket", "IfMatch", "IfNoneMatch"}),
    "DeleteObject": ({"Key"}, {"Bucket"}),
    "ListObjectsV2": (set(), {"Bucket", "Prefix", "MaxKeys", "ContinuationToken", "StartAfter"}),
}

# Why refused by name: real S3 parameters outside the first subset (24 section 6.2 "Refused first"); a reader who uses
# one must learn it is "not available here", not that it does not exist.
_REFUSED_PARAMS = {
    "Range": "range reads", "VersionId": "versioning", "ACL": "ACLs", "GrantRead": "ACLs", "GrantFullControl": "ACLs",
    "ServerSideEncryption": "server-side encryption", "SSECustomerAlgorithm": "server-side encryption",
    "SSECustomerKey": "server-side encryption", "SSEKMSKeyId": "server-side encryption",
    "StorageClass": "storage classes", "Tagging": "object tags", "ObjectLockMode": "object lock",
    "ObjectLockRetainUntilDate": "object lock", "ObjectLockLegalHoldStatus": "object lock",
    "Delimiter": "listing with a delimiter (list by Prefix)", "EncodingType": "URL-encoded listings",
    "FetchOwner": "object owners", "PartNumber": "multipart upload", "IfModifiedSince": "date conditions (use ETags)",
    "IfUnmodifiedSince": "date conditions (use ETags)", "ContentMD5": "upload checksums",
    "ChecksumAlgorithm": "upload checksums", "CacheControl": "stored HTTP headers other than ContentType",
    "ContentDisposition": "stored HTTP headers other than ContentType",
    "ContentEncoding": "stored HTTP headers other than ContentType", "Expires": "stored HTTP headers other than ContentType",
    "MFA": "MFA delete", "BypassGovernanceRetention": "object lock",
}

# Why refused by name: real client methods outside the subset; AttributeError would read as a typo.
_REFUSED_METHODS = {
    "upload_file": "files on disk (use put_object with Body=bytes)", "upload_fileobj": "file uploads (use put_object)",
    "download_file": "files on disk (use get_object)", "download_fileobj": "file downloads (use get_object)",
    "copy_object": "copy", "copy": "copy", "generate_presigned_url": "presigned URLs",
    "generate_presigned_post": "presigned URLs", "create_multipart_upload": "multipart upload",
    "upload_part": "multipart upload", "complete_multipart_upload": "multipart upload",
    "abort_multipart_upload": "multipart upload", "list_objects": "ListObjects v1 (use list_objects_v2)",
    "delete_objects": "batch delete (delete one key at a time)", "put_object_acl": "ACLs", "get_object_acl": "ACLs",
    "put_object_tagging": "object tags", "get_object_tagging": "object tags",
    "list_object_versions": "versioning", "create_bucket": "creating buckets (declare them in the .yaml file)",
    "delete_bucket": "deleting buckets", "list_buckets": "listing buckets",
    "put_bucket_versioning": "versioning", "put_bucket_lifecycle_configuration": "lifecycle changes (edit the .yaml file)",
    "select_object_content": "S3 Select", "restore_object": "archive restores",
    "get_paginator": "paginators (loop on NextContinuationToken)",
}

# Why: botocore's own type wording in ParamValidationError
_STR = "<class 'str'>"


# Why: botocore's exact wording for a mistyped parameter
def _bad_type(name, value, valid):
    return f"Invalid type for parameter {name}, value: {value!r}, type: {type(value)}, valid types: {valid}"


def _not_implemented(op, what):
    """S3's 501 NotImplemented, the code it answers for a header the service does not support."""
    return ClientError({"Error": {"Code": "NotImplemented",
                                  "Message": f"{what} is not available in the simulated object storage"},
                        "ResponseMetadata": {"HTTPStatusCode": 501}}, op)


def _check(op, kwargs):
    """botocore's parameter validation (unknown, missing, wrongly typed: all reported together), then the request
    as the part receives it: Body as bytes, Metadata keys lowercased as S3 stores them."""
    required, optional = _PARAMS[op]
    problems = []
    for k in kwargs:
        if k in _REFUSED_PARAMS:
            raise _not_implemented(op, f"{k} ({_REFUSED_PARAMS[k]})")
        if k not in required and k not in optional:
            problems.append(f'Unknown parameter in input: "{k}", must be one of: {", ".join(sorted(required | optional))}')
    for k in sorted(required):
        if k not in kwargs:
            problems.append(f'Missing required parameter in input: "{k}"')
    out = {}
    for k, v in kwargs.items():
        if k == "Body":
            if isinstance(v, str):
                v = v.encode("utf-8")          # Why: botocore sends a str body as its UTF-8 bytes
            elif isinstance(v, (bytes, bytearray)):
                v = bytes(v)
            else:
                problems.append(_bad_type(k, v, "<class 'bytes'>, <class 'bytearray'>, file-like object"))
        elif k == "Metadata":
            if not isinstance(v, dict) or not all(type(a) is str and type(b) is str for a, b in v.items()):
                problems.append(_bad_type(k, v, "<class 'dict'> of str to str"))
            else:
                # Why lowercased: S3 sends user metadata as x-amz-meta-* headers, and boto3 reads the keys back lowercase.
                v = {a.lower(): b for a, b in v.items()}
        elif k == "MaxKeys":
            if type(v) is not int:
                problems.append(_bad_type(k, v, "<class 'int'>"))
            elif v < 0:
                problems.append(f"Invalid value for parameter MaxKeys, value: {v}, valid min value: 0")
        elif type(v) is not str:
            problems.append(_bad_type(k, v, _STR))
        out[k] = v
    if type(out.get("Key")) is str and not out["Key"]:
        problems.append("Invalid length for parameter Key, value: 0, valid min length: 1")
    if problems:
        raise ParamValidationError("\n".join(problems))
    if "Key" in out and len(out["Key"].encode("utf-8")) > 1024:
        # Why a service error (not a parameter one): botocore has no maximum for Key; S3 refuses past 1,024 bytes.
        raise ClientError({"Error": {"Code": "KeyTooLongError", "Message": "Your key is too long"},
                           "ResponseMetadata": {"HTTPStatusCode": 400}}, op)
    if op == "PutObject" and "IfNoneMatch" in out and out["IfNoneMatch"] != "*":
        # Why: S3's PutObject takes only "*" (create if absent); any ETag there is a header it does not implement.
        raise _not_implemented(op, "If-None-Match with an ETag on PutObject (only '*' is supported)")
    return out


class StreamingBody:
    """botocore's StreamingBody: the object's bytes, read once or in pieces.

    Why a stream (not bytes): readers write `obj["Body"].read()` from production code; a second read() returns b"" as
    the real one does, which catches code that reads the body twice.
    """

    __slots__ = ("_data", "_pos")

    # Why the position: read(amt) reads in pieces, as the real stream does.
    def __init__(self, data):
        self._data = data
        self._pos = 0

    # Why amt: `read(1024)` in a loop is the common streaming pattern.
    def read(self, amt=None):
        end = len(self._data) if amt is None else min(len(self._data), self._pos + amt)
        chunk = self._data[self._pos:end]
        self._pos = end
        return chunk

    # Why: botocore's iter_chunks yields the rest in fixed-size pieces
    def iter_chunks(self, chunk_size=1024):
        while True:
            chunk = self.read(chunk_size)
            if not chunk:
                return
            yield chunk

    # Why: botocore's iter_lines yields the rest line by line, for text files such as reports
    def iter_lines(self, chunk_size=1024, keepends=False):
        rest = self.read()
        if rest:
            yield from rest.splitlines(keepends)

    # Why kept: production code closes the stream; it frees nothing here.
    def close(self):
        self._pos = len(self._data)


class _Exceptions:
    """`client.exceptions`: the modelled error classes, the other way production code catches them."""

    __slots__ = ()
    NoSuchKey = NoSuchKey
    NoSuchBucket = NoSuchBucket
    ClientError = ClientError


# Why one shared instance: it holds only class references
_EXCEPTIONS = _Exceptions()


class S3:
    """boto3's S3 client (`botocore.client.S3`) bound to one bucket. Only keyword arguments, as in boto3."""

    __slots__ = ("_send", "bucket_name")
    exceptions = _EXCEPTIONS

    # Why one closure: nothing reachable from the object leads to the part or the world.
    def __init__(self, send, bucket_name):
        self._send = send
        self.bucket_name = bucket_name

    # Why one path: every operation checks, fills the bucket and sends the same way.
    def _do(self, op, method, args, kwargs):
        if args:
            raise TypeError(f"{method}() only accepts keyword arguments.")
        params = _check(op, kwargs)
        params.setdefault("Bucket", self.bucket_name)
        return self._send(op, params)

    # Why: boto3's PutObject (with IfNoneMatch="*" / IfMatch=etag for conditional writes)
    def put_object(self, *args, **kwargs):
        return self._do("PutObject", "put_object", args, kwargs)

    # Why: boto3's GetObject; the body comes back as a StreamingBody
    def get_object(self, *args, **kwargs):
        reply = self._do("GetObject", "get_object", args, kwargs)
        reply["Body"] = StreamingBody(reply["Body"])
        return reply

    # Why: boto3's HeadObject (the GET reply without Body; errors carry the bare status as their code)
    def head_object(self, *args, **kwargs):
        return self._do("HeadObject", "head_object", args, kwargs)

    # Why: boto3's DeleteObject
    def delete_object(self, *args, **kwargs):
        return self._do("DeleteObject", "delete_object", args, kwargs)

    # Why: boto3's ListObjectsV2 (prefix, MaxKeys, continuation tokens)
    def list_objects_v2(self, *args, **kwargs):
        return self._do("ListObjectsV2", "list_objects_v2", args, kwargs)


def _refused_method(method, what):
    """A method that answers NotImplemented with what to do instead. Why a factory: one closure per refused name."""
    # Why: the refused method keeps boto3's name, so the reader sees which call is not available
    def refused(self, *args, **kwargs):
        raise _not_implemented(method, what)
    refused.__name__ = method
    return refused


for _name, _what in _REFUSED_METHODS.items():
    setattr(S3, _name, _refused_method(_name, _what))


def make_blob_client(world):
    """The `blob` function of one world: `blob("images")` is the bucket called images in any object-storage part."""
    # Why built once: the parts of a world never change, so a bucket name resolves with one dict lookup per call.
    owners = {}
    for part_name, part in world.parts_of_kind("object-storage"):
        for bucket in part.buckets:
            owners.setdefault(bucket, []).append(part_name)

    # Why the error comes at the first operation: a boto3 client is lazy about buckets, so `blob("typo")` succeeds and
    #   the first call answers NoSuchBucket, as at work
    def send(op, params):
        bucket = params["Bucket"]
        found = owners.get(bucket, [])
        if not found:
            status = 404
            body = {"Error": {"Code": "404" if op == "HeadObject" else "NoSuchBucket",
                              "Message": "Not Found" if op == "HeadObject" else "The specified bucket does not exist",
                              **({} if op == "HeadObject" else {"BucketName": bucket})},
                    "ResponseMetadata": {"HTTPStatusCode": status}}
            raise (ClientError if op == "HeadObject" else NoSuchBucket)(body, op)
        if len(found) > 1:
            raise ClientError({"Error": {"Code": "InvalidRequest",
                                         "Message": f"bucket {bucket!r} is declared in two object storage parts "
                                                    f"({', '.join(found)}); rename one"},
                               "ResponseMetadata": {"HTTPStatusCode": 400}}, op)
        return world.call_part(found[0], op, (), params)

    # Why: a bucket name, as `blob("images")` takes it in 24 section 6.3
    def blob(name):
        if not isinstance(name, str):
            raise ParamValidationError(_bad_type("Bucket", name, _STR))
        return S3(send, name)

    return blob
