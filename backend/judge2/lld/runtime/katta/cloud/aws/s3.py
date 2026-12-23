"""boto3's S3 client over the object-storage parts. A bucket is one declared under `buckets:` in a part's file.

Each request is one call to the part (parts/blob_s3.py), which runs the generic client's own method where there is one,
so state, cost and time are the same through `blob("x")` and through boto3. What boto3 does before sending (bytes from
text and files, checksums, CopySource, presigned URLs) is done here.

Behaviour follows boto3 and botocore 1.45.7 and the Amazon S3 API reference; read 2026-12-23.
"""

import base64
import datetime as _dt
import hashlib
import json
import re
import zlib
from urllib.parse import parse_qsl, quote, unquote, urlencode

from ...clients.blob import StreamingBody
from ...errors import ParamValidationError
from .. import common as shared
from . import engine, s3_resource, s3_transfer
from .errors import ClientError, UnknownClientMethodError

# Why botocore's words: the check it runs before anything else on a bucket name
_BUCKET = re.compile(r"^[a-zA-Z0-9.\-_]{1,255}$")
_ARN = re.compile(r"^arn:(aws).*:(s3|s3-object-lambda):[a-z\-0-9]*:[0-9]{12}:accesspoint[/:][a-zA-Z0-9\-.]{1,63}$|"
                  r"^arn:(aws).*:s3-outposts:[a-z\-0-9]+:[0-9]{12}:outpost[/:][a-zA-Z0-9\-]{1,63}[/:]accesspoint[/:]"
                  r"[a-zA-Z0-9\-]{1,63}$")
# Why: "Working with object metadata": user-defined metadata is limited to 2 KB
_MAX_METADATA = 2048
# Why: fields that change nothing here: one account, nobody pays, nothing is retried
_UNUSED = ("RequestPayer", "ExpectedBucketOwner", "ExpectedSourceBucketOwner", "ContentLength", "SSECustomerAlgorithm",
           "SSEKMSEncryptionContext", "CopySourceSSECustomerAlgorithm", "CopySourceSSECustomerKey",
           "CopySourceSSECustomerKeyMD5", "MFA", "OptionalObjectAttributes", "ContentMD5", "ChecksumAlgorithm",
           "ChecksumType", "RequestRoute", "RequestToken", "AnnotationDirective", "ContinuationTokenMD5")
# Why only these can be computed or checked: the standard library has no CRC32C, CRC64NVME or XXHash
_SUMS = {"CRC32": lambda data: zlib.crc32(data).to_bytes(4, "big"), "SHA1": lambda d: hashlib.sha1(d).digest(),
         "SHA256": lambda d: hashlib.sha256(d).digest(), "SHA512": lambda d: hashlib.sha512(d).digest(),
         "MD5": lambda d: hashlib.md5(d).digest()}
_OVERRIDES = ("CacheControl", "ContentDisposition", "ContentEncoding", "ContentLanguage", "ContentType", "Expires")
# Why: botocore still signs URLs the old way (SigV2) in the regions that take it, unless the config asks for s3v4
_SIGV2 = frozenset(("us-east-1", "us-west-1", "us-west-2", "eu-west-1", "ap-southeast-1", "ap-southeast-2",
                    "ap-northeast-1", "sa-east-1", "us-gov-west-1"))
# Why a made-up key: any credentials are accepted and none are kept
_KEY_ID = "AKIAKATTAEXAMPLE"
_REFUSED = {
    "create_session": "directory buckets (S3 Express One Zone) are not simulated",
    "rename_object": "only directory buckets can rename; copy the object and delete the old key",
    "get_object_torrent": "BitTorrent is not simulated",
    "restore_object": "archive restores take hours and are not simulated",
    "select_object_content": "S3 Select is closed to new AWS customers; get the object and filter it in code",
    "write_get_object_response": "S3 Object Lambda is not simulated",
    "get_object_annotation": "object annotations are not simulated (use metadata or tags)",
    "list_object_annotations": "object annotations are not simulated (use metadata or tags)",
}


def _error(code, message, status):
    return ClientError({"Error": {"Code": code, "Message": message},
                        "ResponseMetadata": {"HTTPStatusCode": status, "RetryAttempts": 0}}, "S3")


def seconds(value):
    """A timestamp parameter as seconds since 1970: a datetime, a number or ISO 8601 text."""
    if isinstance(value, str):
        value = _dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    return value if isinstance(value, (int, float)) else shared.epoch(value)


def prepare(method, params):
    """What boto3 does before its parameter check: the bucket's name, and CopySource as text."""
    bucket = params.get("Bucket")
    if isinstance(bucket, str) and not (_BUCKET.search(bucket) or _ARN.search(bucket)):
        raise ParamValidationError(f'Invalid bucket name "{bucket}": Bucket name must match the regex '
                                   f'"{_BUCKET.pattern}" or be an ARN matching the regex "{_ARN.pattern}"')
    source = params.get("CopySource")
    if isinstance(source, dict):
        missing = [k for k in ("Bucket", "Key") if not source.get(k)]
        if missing:
            raise ParamValidationError(f"Missing required parameter in CopySource: {missing[0]!r}")
        text = f"{source['Bucket']}/{quote(source['Key'], safe='/~')}"
        if source.get("VersionId"):
            text += f"?versionId={source['VersionId']}"
        params["CopySource"] = text
    elif isinstance(source, str):
        # Why quoted: botocore encodes a text source, so "a b" and "a%20b" name different keys
        path, mark, version = source.partition("?versionId=")
        params["CopySource"] = quote(path, safe="/~") + mark + version


def _source(text):
    """CopySource as the part takes it."""
    path, _, version = text.partition("?versionId=")
    bucket, _, key = path.lstrip("/").partition("/")
    if not bucket or not key:
        raise ParamValidationError(f'Invalid value for parameter CopySource: {text!r} is not "bucket/key"')
    out = {"Bucket": bucket, "Key": unquote(key)}
    if version:
        out["VersionId"] = version
    return out


def _bytes(value):
    """A Body as the bytes boto3 sends: text is UTF-8, a file object is read."""
    if hasattr(value, "read"):
        value = value.read()
    return value.encode("utf-8") if isinstance(value, str) else bytes(value)


def _checksums(params):
    """Given checksums are checked against the body, a named algorithm's is computed, as S3 does."""
    body = params.get("Body", b"")
    if "ContentMD5" in params and params["ContentMD5"] != base64.b64encode(_SUMS["MD5"](body)).decode():
        raise _error("BadDigest", "The Content-MD5 you specified did not match what we received.", 400)
    given = [k for k in params if k.startswith("Checksum") and k not in ("ChecksumAlgorithm", "ChecksumType",
                                                                          "ChecksumMode")]
    algorithm = params.get("ChecksumAlgorithm")
    if algorithm and f"Checksum{algorithm}" not in params:
        given.append(f"Checksum{algorithm}")
    for name in given:
        make = _SUMS.get(name[len("Checksum"):])
        if make is None:
            raise _error("NotImplemented", f"{name[len('Checksum'):]} checksums are not available in the simulated "
                         "object storage (use CRC32 or SHA256)", 501)
        digest = base64.b64encode(make(body)).decode()
        if params.get(name, digest) != digest:
            raise _error("BadDigest", f"The {name[len('Checksum'):].lower()} you specified did not match the "
                         "calculated checksum.", 400)
        params[name] = digest


def _written(params, op):
    """The fields a write stores, as the part takes them (PutObject, CopyObject, CreateMultipartUpload)."""
    acl = params.pop("ACL", None)
    grants = [k for k in list(params) if k.startswith("Grant")]
    if grants or acl not in (None, "bucket-owner-full-control"):
        raise _error("AccessControlListNotSupported", "The bucket does not allow ACLs", 400)
    if "WriteOffsetBytes" in params:
        raise _error("NotImplemented", "appending with WriteOffsetBytes works only on directory buckets, which are "
                     "not simulated", 501)
    if "Metadata" in params:
        # Why lowercased: they travel as x-amz-meta-* headers and boto3 reads the names back in lower case
        params["Metadata"] = {k.lower(): v for k, v in params["Metadata"].items()}
        if sum(len(k.encode()) + len(v.encode()) for k, v in params["Metadata"].items()) > _MAX_METADATA:
            raise _error("MetadataTooLarge", "Your metadata headers exceed the maximum allowed metadata size.", 400)
    if "Tagging" in params:
        params["Tags"] = parse_qsl(params.pop("Tagging"), keep_blank_values=True)
    if "SSECustomerKey" in params:
        key = params.pop("SSECustomerKey")
        params["SSECustomerKeyMD5"] = base64.b64encode(_SUMS["MD5"](key.encode() if isinstance(key, str) else key)).decode()
        params["SSECustomerAlgorithm"] = "AES256"
    else:
        params.pop("SSECustomerKeyMD5", None)
    for name in ("Expires", "ObjectLockRetainUntilDate"):
        if name in params:
            params[name] = int(seconds(params[name]))
    if len(params["Key"].encode("utf-8")) > 1024:
        # Why a service error: botocore has no maximum for Key, S3 refuses past 1,024 bytes
        raise _error("KeyTooLongError", "Your key is too long", 400)


def _plain(params, keep=()):
    """The request without the fields that change nothing."""
    for name in _UNUSED:
        if name not in keep:
            params.pop(name, None)
    return params


def service(world):
    """The S3 service of one world."""
    holders = shared.holding("buckets")

    def fail(why, message):
        return _error("InvalidRequest", message, 400)

    # Why errors pass unchanged: the parts already raise botocore's ClientError; the engine picks its class
    find, parts, call = shared.road(world, "aws", "object-storage", "bucket", "blob", holders, fail, lambda e: e,
                                    nothing="there is no AWS object storage part on the canvas")
    mine = [(n, part) for n, part in world.parts_of_kind("object-storage") if world.provider_of(n) in (None, "aws")]
    # Why read once: buckets come from the parts' files and never change
    names = sorted({bucket for _, part in mine for bucket in part.buckets})
    created = _dt.datetime.fromtimestamp((world.clock.epoch_ms - world.clock.now_ms) // 1000, _dt.timezone.utc)
    new_datetime = world.sandbox.facade_attr("datetime", "datetime")
    created = new_datetime(*created.timetuple()[:6], tzinfo=_dt.timezone.utc)
    now = world.clock

    def part_of(bucket, head=False):
        found = find(bucket)
        if found is not None:
            return found[0]
        if head:
            raise _error("404", "Not Found", 404)
        raise ClientError({"Error": {"Code": "NoSuchBucket", "Message": "The specified bucket does not exist",
                                     "BucketName": bucket},
                           "ResponseMetadata": {"HTTPStatusCode": 404, "RetryAttempts": 0}}, "S3")

    def send(op, params, head=False):
        return call(part_of(params["Bucket"], head), f"s3.{op}", (), params)

    # Why: most calls only drop the unused fields
    def plain(op):
        return lambda client, params: send(op, _plain(params))

    def put_object(client, params):
        if "Body" in params:
            params["Body"] = _bytes(params["Body"])
        _checksums(params)
        _written(params, "PutObject")
        if params.get("IfNoneMatch", "*") != "*":
            raise _error("NotImplemented", "If-None-Match with an ETag on PutObject (only '*' is supported) is not "
                         "available in the simulated object storage", 501)
        return send("PutObject", _plain(params))

    def read(op):
        def handler(client, params):
            overrides = {n: params.pop("Response" + n) for n in _OVERRIDES if "Response" + n in params}
            for name in ("IfModifiedSince", "IfUnmodifiedSince"):
                if name in params:
                    params[name] = int(seconds(params[name]))
            key = params.pop("SSECustomerKey", None)
            if key is not None:
                params["SSECustomerKeyMD5"] = base64.b64encode(
                    _SUMS["MD5"](key.encode() if isinstance(key, str) else key)).decode()
            reply = send(op, _plain(params), head=op == "HeadObject")
            reply.update(overrides)
            if "Body" in reply:
                reply["Body"] = StreamingBody(reply["Body"])
            return reply
        return handler

    def delete_object(client, params):
        if "IfMatchLastModifiedTime" in params or "IfMatchSize" in params:
            raise _error("NotImplemented", "IfMatchSize and IfMatchLastModifiedTime work only on directory buckets",
                         501)
        return send("DeleteObject", _plain(params))

    def delete_objects(client, params):
        return send("DeleteObjects", _plain(params))

    def copying(op):
        def handler(client, params):
            where = _source(params.pop("CopySource"))
            for name in ("CopySourceIfModifiedSince", "CopySourceIfUnmodifiedSince"):
                if name in params:
                    params[name] = int(seconds(params[name]))
            if op == "CopyObject":
                _written(params, op)
            params = _plain(params)
            params["CopySource"] = where
            target, source = part_of(params["Bucket"]), part_of(where["Bucket"])
            if source != target:
                # Why two calls: the buckets are in two parts of the canvas, so the bytes go from one to the other
                params["SourceData"] = call(source, "s3.ReadSource", (), {"Bucket": where["Bucket"],
                                                                          "CopySource": where})
            return call(target, f"s3.{op}", (), params)
        return handler

    def create_multipart_upload(client, params):
        _written(params, "CreateMultipartUpload")
        return send("CreateMultipartUpload", _plain(params))

    def upload_part(client, params):
        params["Body"] = _bytes(params.get("Body", b""))
        _checksums(params)
        params.pop("SSECustomerKey", None)
        params.pop("SSECustomerKeyMD5", None)
        return send("UploadPart", _plain(params))

    def complete_multipart_upload(client, params):
        params.pop("SSECustomerKey", None)
        params.pop("SSECustomerKeyMD5", None)
        return send("CompleteMultipartUpload",
                    {k: v for k, v in _plain(params).items() if not k.startswith("Checksum")})

    def put_object_retention(client, params):
        retention = params.get("Retention")
        if retention and "RetainUntilDate" in retention:
            params["Retention"] = {**retention, "RetainUntilDate": int(seconds(retention["RetainUntilDate"]))}
        return send("PutObjectRetention", _plain(params))

    def head_bucket(client, params):
        reply = send("HeadBucket", _plain(params), head=True)
        del reply["Versioned"]
        return {**reply, "BucketRegion": client.meta.region_name, "AccessPointAlias": False}

    def get_bucket_location(client, params):
        reply = send("GetBucketLocation", _plain(params))
        region = client.meta.region_name
        return {"LocationConstraint": None if region == "us-east-1" else region,
                "ResponseMetadata": reply["ResponseMetadata"]}

    def get_bucket_versioning(client, params):
        reply = send("GetBucketVersioning", _plain(params))
        out = {"Status": "Enabled"} if reply["Versioned"] else {}
        return {**out, "ResponseMetadata": reply["ResponseMetadata"]}

    def list_buckets(client, params):
        most, start = params.get("MaxBuckets", 10000), params.get("ContinuationToken", "")
        # Why one call though several parts may hold buckets: S3 answers this for the account in one request
        reply = call(parts()[0], "s3.ListBuckets", (), {})
        # Why: every bucket is in the region of the client that asks, so another region holds none
        here = params.get("BucketRegion", client.meta.region_name) == client.meta.region_name
        found = [n for n in names if here and n.startswith(params.get("Prefix", "")) and n > start]
        out = {"Buckets": [{"Name": n, "CreationDate": created} for n in found[:most]],
               "Owner": {"DisplayName": "katta", "ID": hashlib.sha256(b"katta-owner").hexdigest()},
               "ResponseMetadata": reply["ResponseMetadata"]}
        if len(found) > most:
            out["ContinuationToken"] = found[most - 1]
        return out

    handlers = {
        "put_object": put_object, "get_object": read("GetObject"), "head_object": read("HeadObject"),
        "delete_object": delete_object, "delete_objects": delete_objects, "copy_object": copying("CopyObject"),
        "upload_part_copy": copying("UploadPartCopy"), "create_multipart_upload": create_multipart_upload,
        "upload_part": upload_part, "complete_multipart_upload": complete_multipart_upload,
        "put_object_retention": put_object_retention, "head_bucket": head_bucket,
        "get_bucket_location": get_bucket_location, "get_bucket_versioning": get_bucket_versioning,
        "list_buckets": list_buckets,
        **{method: plain(op) for method, op in (
            ("list_objects", "ListObjects"), ("list_objects_v2", "ListObjectsV2"),
            ("list_object_versions", "ListObjectVersions"), ("abort_multipart_upload", "AbortMultipartUpload"),
            ("list_multipart_uploads", "ListMultipartUploads"), ("list_parts", "ListParts"), ("get_part", "GetPart"),
            ("get_object_attributes", "GetObjectAttributes"), ("get_object_tagging", "GetObjectTagging"),
            ("put_object_tagging", "PutObjectTagging"), ("delete_object_tagging", "DeleteObjectTagging"),
            ("get_object_retention", "GetObjectRetention"), ("get_object_legal_hold", "GetObjectLegalHold"),
            ("put_object_legal_hold", "PutObjectLegalHold"))},
    }

    def presigned_url(client, ClientMethod, Params=None, ExpiresIn=3600, HttpMethod=None):
        """A link someone without credentials can use for one call. Made here, nothing is sent."""
        verbs = {"get_object": "GET", "put_object": "PUT", "head_object": "HEAD", "delete_object": "DELETE",
                 "upload_part": "PUT", "list_objects_v2": "GET", "list_objects": "GET"}
        if ClientMethod not in client.meta.method_to_api_mapping:
            raise UnknownClientMethodError(ClientMethod)
        params = client._checked(ClientMethod, dict(Params or {}))
        bucket, key = params.get("Bucket"), params.get("Key", "")
        query = {}
        for name, label in (("VersionId", "versionId"), ("UploadId", "uploadId"), ("PartNumber", "partNumber"),
                            *((f"Response{n}", "response-" + re.sub(r"(?<!^)(?=[A-Z])", "-", n).lower())
                              for n in _OVERRIDES)):
            if name in params:
                query[label] = str(params[name])
        headers = {"content-type": params["ContentType"]} if "ContentType" in params else {}
        verb = HttpMethod or verbs.get(ClientMethod, "GET")
        return _signed(client.meta, verb, bucket, key, query, headers, ExpiresIn, now.epoch_ms // 1000)

    def presigned_post(client, Bucket, Key, Fields=None, Conditions=None, ExpiresIn=3600):
        """The form a browser posts to upload one object straight to the bucket."""
        prepare("generate_presigned_post", {"Bucket": Bucket})
        fields = {**(Fields or {}), "key": Key}
        conditions = [*(Conditions or []), {"bucket": Bucket},
                      ["starts-with", "$key", Key[:-len("${filename}")]] if Key.endswith("${filename}")
                      else {"key": Key}]
        start = now.epoch_ms // 1000
        stamp = _dt.datetime.fromtimestamp(start, _dt.timezone.utc)
        if _is_v4(client.meta):
            extra = {"x-amz-algorithm": "AWS4-HMAC-SHA256",
                     "x-amz-credential": f"{_KEY_ID}/{stamp:%Y%m%d}/{client.meta.region_name}/s3/aws4_request",
                     "x-amz-date": f"{stamp:%Y%m%dT%H%M%SZ}"}
            conditions += [{k: v} for k, v in extra.items()]
        else:
            extra = {"AWSAccessKeyId": _KEY_ID}
        ends = _dt.datetime.fromtimestamp(start + ExpiresIn, _dt.timezone.utc)
        policy = base64.b64encode(json.dumps({"expiration": f"{ends:%Y-%m-%dT%H:%M:%SZ}",
                                              "conditions": conditions}).encode()).decode()
        signature = hashlib.sha256(policy.encode()).hexdigest()
        fields.update(extra, policy=policy)
        fields["x-amz-signature" if _is_v4(client.meta) else "signature"] = signature
        return {"url": _host(client.meta, Bucket) + "/", "fields": fields}

    methods = {"generate_presigned_url": presigned_url, "generate_presigned_post": presigned_post,
               **s3_transfer.methods()}
    part = mine[0][0] if mine else "<part>"
    where = (f"declare buckets under `buckets:` in {part}.yaml (versioning, object_lock and lifecycle are there); "
             "access, policies, encryption and notifications are settings of the part on the canvas")
    return engine.Service("s3", handlers, where, refused=_REFUSED, methods=methods, prepare=prepare,
                          resource=s3_resource.build)


def _is_v4(meta):
    return getattr(meta.config, "signature_version", None) == "s3v4" or meta.region_name not in _SIGV2


def _host(meta, bucket):
    """The bucket's address: in the host name, or in the path for a custom endpoint or a dotted name."""
    region = meta.region_name
    service = "s3" if region == "us-east-1" else f"s3.{region}"
    if meta.endpoint_url != f"https://s3.{region}.amazonaws.com" and meta.endpoint_url != "https://s3.amazonaws.com":
        return f"{meta.endpoint_url.rstrip('/')}/{bucket}"
    if "." in bucket:
        return f"https://{service}.amazonaws.com/{bucket}"
    return f"https://{bucket}.{service}.amazonaws.com"


def _signed(meta, verb, bucket, key, query, headers, expires, start):
    """A URL with a signature. Why a made-up one: there is no secret key; the shape and lifetime are what code checks
    and hands out."""
    url = f"{_host(meta, bucket)}/{quote(key, safe='/~')}"
    signature = hashlib.sha256(f"{verb} {url} {sorted(query.items())} {sorted(headers.items())} {start} "
                               f"{expires}".encode()).hexdigest()
    if _is_v4(meta):
        stamp = _dt.datetime.fromtimestamp(start, _dt.timezone.utc)
        query = {**query, "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
                 "X-Amz-Credential": f"{_KEY_ID}/{stamp:%Y%m%d}/{meta.region_name}/s3/aws4_request",
                 "X-Amz-Date": f"{stamp:%Y%m%dT%H%M%SZ}", "X-Amz-Expires": str(expires),
                 "X-Amz-SignedHeaders": ";".join(sorted({"host", *headers})), "X-Amz-Signature": signature}
    else:
        query = {**query, "AWSAccessKeyId": _KEY_ID, "Signature": base64.b64encode(bytes.fromhex(signature)[:20]).decode(),
                 **headers, "Expires": str(start + expires)}
    return f"{url}?{urlencode(query, quote_via=quote)}"
