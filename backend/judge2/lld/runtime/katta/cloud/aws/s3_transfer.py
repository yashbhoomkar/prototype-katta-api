"""boto3's managed transfers (upload_fileobj, download_fileobj, copy): the calls s3transfer makes, one after another.

Why the same calls and thresholds: a large object is several requests at work, and they must cost the same here. There
are no files: a file object is anything with read() or write().
"""

# Why: S3's smallest part but the last, and its most parts ("Multipart upload limits"); s3transfer adjusts to both
_MIN_PART, _MAX_PARTS = 5 << 20, 10_000
# Why: the ExtraArgs s3transfer accepts (s3transfer.manager.TransferManager of boto3 1.45.7)
_UPLOAD = ("ACL CacheControl ChecksumAlgorithm ContentDisposition ContentEncoding ContentLanguage ContentType "
           "ExpectedBucketOwner Expires GrantFullControl GrantRead GrantReadACP GrantWriteACP Metadata "
           "ObjectLockLegalHoldStatus ObjectLockMode ObjectLockRetainUntilDate RequestPayer ServerSideEncryption "
           "StorageClass SSECustomerAlgorithm SSECustomerKey SSECustomerKeyMD5 SSEKMSKeyId SSEKMSEncryptionContext "
           "Tagging WebsiteRedirectLocation ChecksumType MpuObjectSize ChecksumCRC32 ChecksumCRC32C "
           "ChecksumCRC64NVME ChecksumMD5 ChecksumSHA1 ChecksumSHA256 ChecksumSHA512 ChecksumXXHASH3 "
           "ChecksumXXHASH64 ChecksumXXHASH128").split()
_DOWNLOAD = ("ChecksumMode VersionId SSECustomerAlgorithm SSECustomerKey SSECustomerKeyMD5 RequestPayer "
             "ExpectedBucketOwner").split()
_COPY = [a for a in _UPLOAD if a not in ("ChecksumType", "MpuObjectSize") and not a.startswith("Checksum")] + (
    "ChecksumAlgorithm CopySourceIfMatch CopySourceIfModifiedSince CopySourceIfNoneMatch CopySourceIfUnmodifiedSince "
    "CopySourceSSECustomerAlgorithm CopySourceSSECustomerKey CopySourceSSECustomerKeyMD5 MetadataDirective "
    "TaggingDirective AnnotationDirective").split()
_NO_FILES = ("there is no file system here: use upload_fileobj / download_fileobj with an object that has read() or "
             "write(), or put_object(Body=...) / get_object()")


class TransferConfig:
    """boto3.s3.transfer.TransferConfig, with boto3's defaults. Threads do not exist here."""

    def __init__(self, multipart_threshold=8 << 20, max_concurrency=10, multipart_chunksize=8 << 20,
                 num_download_attempts=5, max_io_queue=100, io_chunksize=256 << 10, use_threads=True,
                 max_bandwidth=None, preferred_transfer_client="auto"):
        self.multipart_threshold, self.multipart_chunksize = multipart_threshold, multipart_chunksize
        self.max_concurrency, self.use_threads, self.max_bandwidth = max_concurrency, use_threads, max_bandwidth
        self.num_download_attempts, self.max_io_queue = num_download_attempts, max_io_queue
        self.io_chunksize, self.preferred_transfer_client = io_chunksize, preferred_transfer_client


def _extra(given, allowed):
    extra = dict(given or {})
    for name in extra:
        if name not in allowed:
            raise ValueError(f"Invalid extra_args key '{name}', must be one of: {', '.join(allowed)}")
    return extra


def _chunk(config, size):
    """The part size s3transfer would use for `size` bytes."""
    chunk = max(config.multipart_chunksize, _MIN_PART)
    while chunk * _MAX_PARTS < size:
        chunk *= 2
    return chunk


def _spans(size, chunk):
    return [(at, min(at + chunk, size) - 1) for at in range(0, size, chunk)]


def _multipart(client, bucket, key, extra, pieces):
    """A multipart upload of `pieces` (functions of the upload's names giving each part's ETag), aborted on failure."""
    create = {k: v for k, v in extra.items() if not k.startswith(("CopySource", "Checksum", "MpuObject"))
              and k not in ("MetadataDirective", "TaggingDirective", "AnnotationDirective")}
    upload = client.create_multipart_upload(Bucket=bucket, Key=key, **create)["UploadId"]
    names = {"Bucket": bucket, "Key": key, "UploadId": upload}
    try:
        done = [{"PartNumber": n, "ETag": piece({**names, "PartNumber": n})} for n, piece in enumerate(pieces, 1)]
        client.complete_multipart_upload(**names, MultipartUpload={"Parts": done})
    except Exception:
        client.abort_multipart_upload(**names)
        raise


def upload_fileobj(client, Fileobj, Bucket, Key, ExtraArgs=None, Callback=None, Config=None):
    if not hasattr(Fileobj, "read"):
        raise ValueError("Fileobj must implement read")
    extra, config = _extra(ExtraArgs, _UPLOAD), Config or TransferConfig()
    data = Fileobj.read()
    data = data.encode("utf-8") if isinstance(data, str) else bytes(data)

    def told(size):
        if Callback is not None:
            Callback(size)

    if len(data) < config.multipart_threshold:
        client.put_object(Bucket=Bucket, Key=Key, Body=data, **extra)
        return told(len(data))

    def part(first, last):
        def send(names):
            etag = client.upload_part(**names, Body=data[first:last + 1])["ETag"]
            told(last - first + 1)
            return etag
        return send

    _multipart(client, Bucket, Key, extra, [part(*s) for s in _spans(len(data), _chunk(config, len(data)))])


def download_fileobj(client, Bucket, Key, Fileobj, ExtraArgs=None, Callback=None, Config=None):
    if not hasattr(Fileobj, "write"):
        raise ValueError("Fileobj must implement write")
    extra, config = _extra(ExtraArgs, _DOWNLOAD), Config or TransferConfig()
    size = client.head_object(Bucket=Bucket, Key=Key, **extra)["ContentLength"]
    spans = [None] if size < config.multipart_threshold else _spans(size, config.multipart_chunksize)
    for span in spans:
        ranged = {} if span is None else {"Range": f"bytes={span[0]}-{span[1]}"}
        data = client.get_object(Bucket=Bucket, Key=Key, **extra, **ranged)["Body"].read()
        Fileobj.write(data)
        if Callback is not None:
            Callback(len(data))


def _path(Filename):
    """What upload_file and download_file say: the real ones take a path, and there are no paths here."""
    if not isinstance(Filename, str):
        raise ValueError("Filename must be a string or a path-like object")
    return FileNotFoundError(f"[Errno 2] No such file or directory: {Filename!r} ({_NO_FILES})")


def upload_file(client, Filename, Bucket, Key, ExtraArgs=None, Callback=None, Config=None):
    raise _path(Filename)


def download_file(client, Bucket, Key, Filename, ExtraArgs=None, Callback=None, Config=None):
    raise _path(Filename)


def copy(client, CopySource, Bucket, Key, ExtraArgs=None, Callback=None, SourceClient=None, Config=None):
    """The managed copy: one copy_object, or a multipart upload of ranges for a large object."""
    if not isinstance(CopySource, dict) or "Bucket" not in CopySource or "Key" not in CopySource:
        raise ValueError("CopySource must be a dictionary with Bucket and Key")
    extra, config = _extra(ExtraArgs, _COPY), Config or TransferConfig()
    where = {"Bucket": CopySource["Bucket"], "Key": CopySource["Key"]}
    if CopySource.get("VersionId"):
        where["VersionId"] = CopySource["VersionId"]
    size = (SourceClient or client).head_object(**where)["ContentLength"]
    if size < config.multipart_threshold:
        client.copy_object(CopySource=dict(where), Bucket=Bucket, Key=Key, **extra)
    else:
        conditions = {k: v for k, v in extra.items() if k.startswith("CopySource")}

        def part(first, last):
            def send(names):
                return client.upload_part_copy(**names, CopySource=dict(where), **conditions,
                                               CopySourceRange=f"bytes={first}-{last}")["CopyPartResult"]["ETag"]
            return send

        _multipart(client, Bucket, Key, extra, [part(*s) for s in _spans(size, _chunk(config, size))])
    if Callback is not None:
        Callback(size)


def methods():
    """The client methods boto3 adds to S3."""
    return {"upload_fileobj": upload_fileobj, "download_fileobj": download_fileobj, "upload_file": upload_file,
            "download_file": download_file, "copy": copy}
