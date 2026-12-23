"""`boto3.resource("s3")`: Bucket, Object and the collections, each action one call of the client's.

Why classes made per world: the client is bound to the class, as the resource model binds it in boto3.
"""

import re
from types import MappingProxyType, SimpleNamespace

from .engine import Collection, Resource

# Why: the resource's attribute names for a HeadObject reply's fields
_HEAD = ("AcceptRanges ArchiveStatus BucketKeyEnabled CacheControl ChecksumCRC32 ChecksumSHA1 ChecksumSHA256 "
         "ContentDisposition ContentEncoding ContentLanguage ContentLength ContentRange ContentType DeleteMarker ETag "
         "Expiration Expires LastModified Metadata ObjectLockLegalHoldStatus ObjectLockMode "
         "ObjectLockRetainUntilDate PartsCount ReplicationStatus RequestCharged Restore SSECustomerAlgorithm "
         "SSECustomerKeyMD5 SSEKMSKeyId ServerSideEncryption StorageClass TagCount VersionId "
         "WebsiteRedirectLocation").split()


def _snake(name):
    name = name.replace("ETag", "ETag_").replace("SSEKMS", "Ssekms").replace("SSE", "Sse")
    name = re.sub(r"(CRC32|SHA1|SHA256|MD5)", lambda m: m.group(1).capitalize(), name)
    return "e_tag" if name == "ETag_" else re.sub(r"(?<!^)(?=[A-Z])", "_", name).lower()


def _names(*keys):
    return MappingProxyType({_snake(k): k for k in keys})


def build(client):
    """The service resource of one client."""

    def paged(method, params, items):
        """A collection's pages: one list of resources for each listing request."""
        def pages(filters, size):
            settings = {} if size is None else {"PaginationConfig": {"PageSize": size}}
            for page in client.get_paginator(method).paginate(**params, **filters, **settings):
                yield [made for made in items(page)]
        return pages

    def bulk_delete(bucket_of, named):
        """The batch action `delete()`: one DeleteObjects for each page."""
        def run(page, kwargs):
            return client.delete_objects(Bucket=bucket_of(page[0]), Delete={"Objects": [named(o) for o in page]},
                                         **kwargs)
        return {"delete": run}

    class Base(Resource):
        _client, _service = client, "s3"

    class Bucket(Base):
        _identifiers = ("name",)
        _attributes = _names("CreationDate")

        def load(self):
            found = client.list_buckets(Prefix=self.name)["Buckets"]
            self.meta.data = next((b for b in found if b["Name"] == self.name), {})

        def Object(self, key):
            return Object(self.name, key)

        def Versioning(self):
            return BucketVersioning(self.name)

        def put_object(self, **kwargs):
            client.put_object(Bucket=self.name, **kwargs)
            return Object(self.name, kwargs["Key"])

        def delete_objects(self, **kwargs):
            return client.delete_objects(Bucket=self.name, **kwargs)

        def create(self, **kwargs):
            return client.create_bucket(Bucket=self.name, **kwargs)

        def delete(self, **kwargs):
            return client.delete_bucket(Bucket=self.name, **kwargs)

        def upload_file(self, Filename, Key, ExtraArgs=None, Callback=None, Config=None):
            return client.upload_file(Filename, self.name, Key, ExtraArgs, Callback, Config)

        def upload_fileobj(self, Fileobj, Key, ExtraArgs=None, Callback=None, Config=None):
            return client.upload_fileobj(Fileobj, self.name, Key, ExtraArgs, Callback, Config)

        def download_file(self, Key, Filename, ExtraArgs=None, Callback=None, Config=None):
            return client.download_file(self.name, Key, Filename, ExtraArgs, Callback, Config)

        def download_fileobj(self, Key, Fileobj, ExtraArgs=None, Callback=None, Config=None):
            return client.download_fileobj(self.name, Key, Fileobj, ExtraArgs, Callback, Config)

        def copy(self, CopySource, Key, ExtraArgs=None, Callback=None, SourceClient=None, Config=None):
            return client.copy(CopySource, self.name, Key, ExtraArgs, Callback, SourceClient, Config)

        def wait_until_exists(self, **kwargs):
            client.get_waiter("bucket_exists").wait(Bucket=self.name, **kwargs)

        def wait_until_not_exists(self, **kwargs):
            client.get_waiter("bucket_not_exists").wait(Bucket=self.name, **kwargs)

        @property
        def objects(self):
            def items(page):
                return [ObjectSummary(self.name, o["Key"], data=o) for o in page.get("Contents", ())]
            return Collection(paged("list_objects", {"Bucket": self.name}, items),
                              bulk_delete(lambda o: o.bucket_name, lambda o: {"Key": o.key}))

        @property
        def object_versions(self):
            def items(page):
                found = [*page.get("Versions", ()), *page.get("DeleteMarkers", ())]
                return [ObjectVersion(self.name, v["Key"], v["VersionId"], data=v) for v in found]
            return Collection(paged("list_object_versions", {"Bucket": self.name}, items),
                              bulk_delete(lambda v: v.bucket_name,
                                          lambda v: {"Key": v.object_key, "VersionId": v.id}))

        @property
        def multipart_uploads(self):
            def items(page):
                return [MultipartUpload(self.name, u["Key"], u["UploadId"], data=u) for u in page.get("Uploads", ())]
            return Collection(paged("list_multipart_uploads", {"Bucket": self.name}, items))

    class _Keyed(Base):
        """What Object and ObjectSummary both do: calls that name the bucket and the key."""

        def Bucket(self):
            return Bucket(self.bucket_name)

        def _named(self, **kwargs):
            return {"Bucket": self.bucket_name, "Key": self.key, **kwargs}

        def get(self, **kwargs):
            return client.get_object(**self._named(**kwargs))

        def put(self, **kwargs):
            reply = client.put_object(**self._named(**kwargs))
            self.meta.data = None
            return reply

        def delete(self, **kwargs):
            reply = client.delete_object(**self._named(**kwargs))
            self.meta.data = None
            return reply

        def copy_from(self, **kwargs):
            reply = client.copy_object(**self._named(**kwargs))
            self.meta.data = None
            return reply

        def initiate_multipart_upload(self, **kwargs):
            reply = client.create_multipart_upload(**self._named(**kwargs))
            return MultipartUpload(self.bucket_name, self.key, reply["UploadId"])

        def restore_object(self, **kwargs):
            return client.restore_object(**self._named(**kwargs))

        def wait_until_exists(self, **kwargs):
            client.get_waiter("object_exists").wait(**self._named(**kwargs))

        def wait_until_not_exists(self, **kwargs):
            client.get_waiter("object_not_exists").wait(**self._named(**kwargs))

        def Version(self, id):
            return ObjectVersion(self.bucket_name, self.key, id)

        def MultipartUpload(self, id):
            return MultipartUpload(self.bucket_name, self.key, id)

    class Object(_Keyed):
        _identifiers = ("bucket_name", "key")
        _attributes = _names(*_HEAD)

        def load(self):
            self.meta.data = client.head_object(Bucket=self.bucket_name, Key=self.key)

        def copy(self, CopySource, ExtraArgs=None, Callback=None, SourceClient=None, Config=None):
            return client.copy(CopySource, self.bucket_name, self.key, ExtraArgs, Callback, SourceClient, Config)

        def upload_file(self, Filename, ExtraArgs=None, Callback=None, Config=None):
            return client.upload_file(Filename, self.bucket_name, self.key, ExtraArgs, Callback, Config)

        def upload_fileobj(self, Fileobj, ExtraArgs=None, Callback=None, Config=None):
            return client.upload_fileobj(Fileobj, self.bucket_name, self.key, ExtraArgs, Callback, Config)

        def download_file(self, Filename, ExtraArgs=None, Callback=None, Config=None):
            return client.download_file(self.bucket_name, self.key, Filename, ExtraArgs, Callback, Config)

        def download_fileobj(self, Fileobj, ExtraArgs=None, Callback=None, Config=None):
            return client.download_fileobj(self.bucket_name, self.key, Fileobj, ExtraArgs, Callback, Config)

    class ObjectSummary(_Keyed):
        _identifiers = ("bucket_name", "key")
        _attributes = _names("ChecksumAlgorithm", "ETag", "LastModified", "Owner", "Size", "StorageClass")

        def load(self):
            found = client.head_object(Bucket=self.bucket_name, Key=self.key)
            self.meta.data = {**found, "Size": found["ContentLength"]}

        def Object(self):
            return Object(self.bucket_name, self.key)

    class ObjectVersion(Base):
        _identifiers = ("bucket_name", "object_key", "id")
        _attributes = _names("ETag", "IsLatest", "Key", "LastModified", "Owner", "Size", "StorageClass", "VersionId")

        def _named(self, **kwargs):
            return {"Bucket": self.bucket_name, "Key": self.object_key, "VersionId": self.id, **kwargs}

        def get(self, **kwargs):
            return client.get_object(**self._named(**kwargs))

        def head(self, **kwargs):
            return client.head_object(**self._named(**kwargs))

        def delete(self, **kwargs):
            return client.delete_object(**self._named(**kwargs))

        def Object(self):
            return Object(self.bucket_name, self.object_key)

    class MultipartUpload(Base):
        _identifiers = ("bucket_name", "object_key", "id")
        _attributes = _names("Initiated", "Initiator", "Key", "Owner", "StorageClass", "UploadId")

        def _named(self, **kwargs):
            return {"Bucket": self.bucket_name, "Key": self.object_key, "UploadId": self.id, **kwargs}

        def Part(self, part_number):
            return MultipartUploadPart(self.bucket_name, self.object_key, self.id, part_number)

        def complete(self, **kwargs):
            client.complete_multipart_upload(**self._named(**kwargs))
            return Object(self.bucket_name, self.object_key)

        def abort(self, **kwargs):
            return client.abort_multipart_upload(**self._named(**kwargs))

        def Object(self):
            return Object(self.bucket_name, self.object_key)

        @property
        def parts(self):
            def items(page):
                return [MultipartUploadPart(self.bucket_name, self.object_key, self.id, p["PartNumber"], data=p)
                        for p in page.get("Parts", ())]
            return Collection(paged("list_parts", self._named(), items))

    class MultipartUploadPart(Base):
        _identifiers = ("bucket_name", "object_key", "multipart_upload_id", "part_number")
        _attributes = _names("ETag", "LastModified", "Size")

        def _named(self, **kwargs):
            return {"Bucket": self.bucket_name, "Key": self.object_key, "UploadId": self.multipart_upload_id,
                    "PartNumber": int(self.part_number), **kwargs}

        def upload(self, **kwargs):
            return client.upload_part(**self._named(**kwargs))

        def copy_from(self, **kwargs):
            return client.upload_part_copy(**self._named(**kwargs))

    class BucketVersioning(Base):
        _identifiers = ("bucket_name",)
        _attributes = _names("MFADelete", "Status")

        def load(self):
            self.meta.data = client.get_bucket_versioning(Bucket=self.bucket_name)

        def enable(self, **kwargs):
            return client.put_bucket_versioning(Bucket=self.bucket_name)

        suspend = enable

    class ServiceResource:
        meta = SimpleNamespace(client=client, service_name="s3")

        def create_bucket(self, **kwargs):
            return client.create_bucket(**kwargs)

        @property
        def buckets(self):
            def items(page):
                return [Bucket(b["Name"], data=b) for b in page.get("Buckets", ())]
            return Collection(paged("list_buckets", {}, items))

    for cls in (Bucket, Object, ObjectSummary, ObjectVersion, MultipartUpload, MultipartUploadPart, BucketVersioning):
        cls.__qualname__ = cls.__name__
        setattr(ServiceResource, cls.__name__, staticmethod(cls))
    ServiceResource.__name__ = ServiceResource.__qualname__ = "s3.ServiceResource"
    return ServiceResource()
