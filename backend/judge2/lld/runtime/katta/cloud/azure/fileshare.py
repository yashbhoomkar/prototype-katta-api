"""azure-storage-file-share over the shared file system parts: a share is a part, with folders, files, metadata, leases
and renames. upload_file and download_file are the calls `files("name").open` makes to write and read a file.

Not simulated, and refused in words: snapshots and range listings, SMB handles, symbolic links, copies from a URL and
leases on a whole share. Signatures follow azure-storage-file-share 12.27.1.
"""

import builtins

from ...parts import files_native  # noqa: F401  (adds what only this client calls to the part)
from ...parts.files import errno
from .. import common as shared
from ..common import management
from . import managed
from .common import ItemPaged, options
from .errors import HttpResponseError, ResourceExistsError, ResourceNotFoundError, ServiceRequestError, \
    ServiceResponseTimeoutError, error

_WHERE = "shares are set up in the portal at work; here the share is the file storage part ({part}.yaml)"
_NOT_HERE = "is not simulated"


def _translate(err):
    """The part's OSError as the storage service answers it."""
    if isinstance(err, builtins.TimeoutError):
        return ServiceResponseTimeoutError(f"Read timed out. ({err})")
    code = getattr(err, "errno", None)
    if code == errno.EIO:
        return ServiceRequestError(f"Failed to establish a connection. ({err})")
    if isinstance(err, builtins.FileExistsError):
        if "lease" in str(err):
            return error(409, "LeaseAlreadyPresent", "There is already a lease present.")
        return error(409, "ResourceAlreadyExists", "The specified resource already exists.")
    if isinstance(err, PermissionError):
        return error(412, "LeaseIdMissing", err.strerror)
    if isinstance(err, builtins.FileNotFoundError):
        return error(404, "ResourceNotFound", "The specified resource does not exist.")
    if code == errno.ENOTEMPTY:
        return error(409, "DirectoryNotEmpty", "The specified directory is not empty.")
    if code == errno.ERANGE:
        return error(416, "InvalidRange", err.strerror)
    if isinstance(err, (builtins.IsADirectoryError, builtins.NotADirectoryError)):
        return error(404, "ResourceTypeMismatch", "The specified resource is not of that type.")
    return HttpResponseError(str(err))


class ShareProperties(managed.Model):
    """A share's facts."""


class FileProperties(managed.Model):
    """A file's facts: name, size, last_modified, metadata, lease."""


class DirectoryProperties(managed.Model):
    """A folder's facts, and an entry of a listing."""


class StorageStreamDownloader:
    """What download_file returns. Why the bytes are held: the download is one request here."""

    def __init__(self, data, properties):
        self._data, self.properties, self.size = data, properties, len(data)
        self.name = properties.name

    def readall(self):
        return self._data

    def content_as_bytes(self):
        return self._data

    def content_as_text(self, encoding="UTF-8"):
        return self._data.decode(encoding)

    def chunks(self):
        return iter((self._data,))

    def readinto(self, stream):
        stream.write(self._data)
        return len(self._data)


def _data(data, length=None):
    """The bytes of an upload: bytes, text, or something with read()."""
    if hasattr(data, "read"):
        data = data.read()
    if isinstance(data, str):
        data = data.encode("utf-8")
    if not isinstance(data, (bytes, bytearray)):
        data = b"".join(data)
    return bytes(data) if length is None else bytes(data[:length])


def _lease_id(lease):
    return lease.id if hasattr(lease, "id") else lease


def build(world):
    """{name: object} of the file share clients for this world."""
    def fail(why, message):
        return error(400, "InvalidInput", message) if why == "duplicate" else HttpResponseError(message)

    find, parts, call = shared.road(world, "azure", "file-storage", "file share", "files", managed.named_or_only,
                                    fail, _translate, catch=(OSError,),
                                    nothing="there is no Azure file storage part on the canvas")
    datetime_cls = world.sandbox.facade_attr("datetime", "datetime")
    utc = world.sandbox.facade_attr("datetime", "timezone").utc
    new_id = world.rand.uuid4

    def date(epoch_ms):
        return datetime_cls.fromtimestamp(epoch_ms / 1000, utc)

    class _Client:
        """A share's part and a path in it."""

        __slots__ = ("account_url", "share_name", "_path")

        def __init__(self, account_url, share_name, path=""):
            if not share_name:
                raise ValueError("Please specify a share name.")
            self.account_url, self.share_name = str(account_url).rstrip("/"), share_name
            self._path = str(path or "").strip("/")

        def _call(self, op, args, lease=None, **more):
            given = {k: v for k, v in (("lease", _lease_id(lease)), *more.items()) if v is not None}
            return call(managed.pick(find, "file share", self.share_name), op, args, given or None)

        def _at(self, *names):
            """A path under this client's, as the part takes it. Why ".": the share's root."""
            return "/".join(p for p in (self._path, *names) if p) or "."

        def _drop(self, handle):
            """Forget a handle of this client's own. Why not a `close` call: the real request has no such step, so it
            must cost nothing."""
            world.part(managed.pick(find, "file share", self.share_name)).forget(handle)

        def _exists(self):
            try:
                self._call("stat", (self._at(),))
            except ResourceNotFoundError:
                return False
            return True

        def _listing(self, path, prefix):
            def page(token):
                return [DirectoryProperties(name=name, is_directory=folder, size=None if folder else size)
                        for name, folder, size in self._call("listdir_full", (path,))
                        if name.startswith(prefix or "")], None

            return ItemPaged(page)

        def _refuse(self, method, where, args, kwargs):
            return HttpResponseError(f"{method} is a management operation and is not run from code: {where}")

        def close(self):
            """Nothing is connected."""

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    class ShareClient(_Client):
        """azure.storage.fileshare.ShareClient."""

        __slots__ = ()

        def __init__(self, account_url, share_name, snapshot=None, credential=None, **kwargs):
            super().__init__(account_url, share_name)

        @classmethod
        def from_connection_string(cls, conn_str, share_name, **kwargs):
            return cls(conn_str, share_name)

        def get_directory_client(self, directory_path=None):
            return ShareDirectoryClient(self.account_url, self.share_name, directory_path or "")

        def get_file_client(self, file_path):
            return ShareFileClient(self.account_url, self.share_name, file_path)

        @options("metadata owner group file_mode file_property_semantics")
        def create_directory(self, directory_name, **kwargs):
            directory = self.get_directory_client(directory_name)
            directory.create_directory(**kwargs)
            return directory

        @options()
        def delete_directory(self, directory_name, **kwargs):
            self.get_directory_client(directory_name).delete_directory()

        @options("marker include include_extended_info")
        def list_directories_and_files(self, directory_name=None, name_starts_with=None, **kwargs):
            return self._listing(self._at(directory_name), name_starts_with)

        @options("lease")
        def get_share_properties(self, **kwargs):
            self._call("stat", (".",))
            return ShareProperties(name=self.share_name, metadata={})

        @options("lease")
        def get_share_stats(self, **kwargs):
            return self._call("stat_usage", ())

        @options("lease_duration lease_id")
        def acquire_lease(self, **kwargs):
            raise HttpResponseError("a lease on a whole share only guards deleting it, which is not run from code")

    class ShareDirectoryClient(_Client):
        """azure.storage.fileshare.ShareDirectoryClient."""

        __slots__ = ()

        def __init__(self, account_url, share_name, directory_path, snapshot=None, credential=None, **kwargs):
            super().__init__(account_url, share_name, directory_path)

        @classmethod
        def from_connection_string(cls, conn_str, share_name, directory_path, **kwargs):
            return cls(conn_str, share_name, directory_path)

        def get_file_client(self, file_name, **kwargs):
            return ShareFileClient(self.account_url, self.share_name, self._at(file_name))

        def get_subdirectory_client(self, directory_name, **kwargs):
            return ShareDirectoryClient(self.account_url, self.share_name, self._at(directory_name))

        @options("file_attributes file_creation_time file_last_write_time file_permission file_permission_key "
                 "file_permission_format file_change_time owner group file_mode file_property_semantics")
        def create_directory(self, *, metadata=None, **kwargs):
            self._call("mkdir", (self._at(), False, False))
            if metadata:
                self._call("put_meta", (self._at(), dict(metadata)))
            return {"request_server_encrypted": True}

        @options()
        def delete_directory(self, **kwargs):
            self._call("rmdir", (self._at(),))

        @options("metadata")
        def create_subdirectory(self, directory_name, **kwargs):
            directory = self.get_subdirectory_client(directory_name)
            directory.create_directory(**kwargs)
            return directory

        @options()
        def delete_subdirectory(self, directory_name, **kwargs):
            self.get_subdirectory_client(directory_name).delete_directory()

        @options("overwrite ignore_read_only file_permission file_permission_key file_permission_format "
                 "file_attributes file_creation_time file_last_write_time file_change_time destination_lease")
        def rename_directory(self, new_name, **kwargs):
            self._call("rename", (self._at(), str(new_name).strip("/")), replace=bool(kwargs.get("overwrite")))
            return ShareDirectoryClient(self.account_url, self.share_name, new_name)

        @options("include include_extended_info")
        def list_directories_and_files(self, name_starts_with=None, **kwargs):
            return self._listing(self._at(), name_starts_with)

        @options("metadata content_settings validate_content max_concurrency progress_hook encoding")
        def upload_file(self, file_name, data, length=None, **kwargs):
            file = self.get_file_client(file_name)
            file.upload_file(data, length, **kwargs)
            return file

        @options("lease")
        def delete_file(self, file_name, **kwargs):
            self.get_file_client(file_name).delete_file(**kwargs)

        @options()
        def exists(self, **kwargs):
            return self._exists()

        @options()
        def get_directory_properties(self, **kwargs):
            folder, _, _, metadata, _ = self._call("stat_full", (self._at(),))
            if not folder:
                raise error(404, "ResourceTypeMismatch", "The specified resource is not a directory.")
            return DirectoryProperties(name=self._path, is_directory=True, metadata=metadata)

        @options()
        def set_directory_metadata(self, metadata, **kwargs):
            self._call("put_meta", (self._at(), dict(metadata)))
            return {}

        @options("marker")
        def list_handles(self, recursive=False, **kwargs):
            raise HttpResponseError(f"listing SMB handles {_NOT_HERE}")

        @options()
        def close_handle(self, handle, **kwargs):
            raise HttpResponseError(f"closing SMB handles {_NOT_HERE}")

        @options()
        def close_all_handles(self, recursive=False, **kwargs):
            raise HttpResponseError(f"closing SMB handles {_NOT_HERE}")

    class ShareFileClient(_Client):
        """azure.storage.fileshare.ShareFileClient."""

        __slots__ = ()

        def __init__(self, account_url, share_name, file_path, snapshot=None, credential=None, **kwargs):
            if not file_path:
                raise ValueError("Please specify a file path.")
            super().__init__(account_url, share_name, file_path)

        @classmethod
        def from_connection_string(cls, conn_str, share_name, file_path, **kwargs):
            return cls(conn_str, share_name, file_path)

        @property
        def file_name(self):
            return self._path.rsplit("/", 1)[-1]

        @options("content_settings metadata lease max_concurrency encoding file_attributes file_creation_time "
                 "file_last_write_time file_permission permission_key file_change_time validate_content "
                 "progress_hook")
        def upload_file(self, data, length=None, **kwargs):
            data = _data(data, length)
            lease = kwargs.get("lease")
            handle = self._call("create", (self._at(), "w"), lease)
            try:
                self._call("write", (handle, 0, data), lease)
            finally:
                self._drop(handle)
            if kwargs.get("metadata"):
                self._call("put_meta", (self._at(), dict(kwargs["metadata"])), lease)
            return {}

        @options("max_concurrency lease encoding validate_content progress_hook decompress")
        def download_file(self, offset=None, length=None, **kwargs):
            if length is not None and offset is None:
                raise ValueError("Offset value must not be None if length is set.")
            handle = self._call("open", (self._at(), "r"))
            try:
                data = self._call("read", (handle, offset or 0, -1 if length is None else length))
            finally:
                self._drop(handle)
            if kwargs.get("encoding"):
                data = data.decode(kwargs["encoding"])
            return StorageStreamDownloader(data, FileProperties(name=self.file_name, size=len(data)))

        @options("content_settings metadata lease file_permission_format file_change_time owner group "
                 "file_mode file_property_semantics data validate_content")
        def create_file(self, size, file_attributes=None, file_creation_time=None, file_last_write_time=None,
                        file_permission=None, permission_key=None, **kwargs):
            self._call("put_create", (self._at(), size), kwargs.get("lease"))
            if kwargs.get("metadata"):
                self._call("put_meta", (self._at(), dict(kwargs["metadata"])), kwargs.get("lease"))
            return {}

        @options("lease validate_content file_last_write_mode encoding")
        def upload_range(self, data, offset, length, **kwargs):
            chunk = _data(data)
            if len(chunk) != length:
                raise error(400, "InvalidHeaderValue", "length must be the number of bytes of data")
            self._call("put_range", (self._at(), offset, chunk), kwargs.get("lease"))
            return {}

        @options("lease")
        def clear_range(self, offset, length, **kwargs):
            self._call("put_range", (self._at(), offset, bytes(length)), kwargs.get("lease"))
            return {}

        @options("lease")
        def resize_file(self, size, **kwargs):
            self._call("put_resize", (self._at(), size), kwargs.get("lease"))
            return {}

        @options("lease")
        def delete_file(self, **kwargs):
            self._call("remove", (self._at(),), kwargs.get("lease"))

        @options("overwrite source_lease destination_lease metadata content_type ignore_read_only "
                 "file_permission file_permission_key file_permission_format file_attributes "
                 "file_creation_time file_last_write_time file_change_time")
        def rename_file(self, new_name, **kwargs):
            # Why apart: each file has its own lease, and one's id does not open the other
            target = kwargs.get("destination_lease")
            self._call("rename", (self._at(), str(new_name).strip("/")), kwargs.get("source_lease"),
                       target_lease=None if target is None else _lease_id(target), replace=bool(kwargs.get("overwrite")))
            return ShareFileClient(self.account_url, self.share_name, new_name)

        @options()
        def exists(self, **kwargs):
            return self._exists()

        @options("lease")
        def get_file_properties(self, **kwargs):
            folder, size, mtime, metadata, leased = self._call("stat_full", (self._at(),))
            if folder:
                raise error(404, "ResourceTypeMismatch", "The specified resource is not a file.")
            lease = managed.Model(status="locked" if leased else "unlocked",
                                  state="leased" if leased else "available")
            return FileProperties(name=self.file_name, path=self._path, share=self.share_name, size=size,
                                  last_modified=date(mtime), metadata=metadata, lease=lease)

        @options("lease")
        def set_file_metadata(self, metadata=None, **kwargs):
            self._call("put_meta", (self._at(), dict(metadata or {})), kwargs.get("lease"))
            return {}

        @options("lease_duration")
        def acquire_lease(self, lease_id=None, **kwargs):
            lease = ShareLeaseClient(self, lease_id)
            lease.acquire()
            return lease

        @options("lease")
        def get_ranges(self, offset=None, length=None, **kwargs):
            raise HttpResponseError(f"listing a file's ranges {_NOT_HERE}: read the file")

        @options("lease offset length results_per_page")
        def list_ranges(self, **kwargs):
            raise HttpResponseError(f"listing a file's ranges {_NOT_HERE}: read the file")

        @options("lease include_renames")
        def get_ranges_diff(self, previous_sharesnapshot, offset=None, length=None, **kwargs):
            raise HttpResponseError(f"comparing with a share snapshot {_NOT_HERE}")

        @options("lease offset length include_renames results_per_page")
        def list_ranges_diff(self, previous_sharesnapshot, **kwargs):
            raise HttpResponseError(f"comparing with a share snapshot {_NOT_HERE}")

        @options("lease source_if_modified_since source_if_unmodified_since source_etag source_match_condition "
                 "file_last_write_mode source_authorization")
        def upload_range_from_url(self, source_url, offset, length, source_offset, **kwargs):
            raise HttpResponseError(f"copying a range from a URL {_NOT_HERE}: download and upload it")

        @options("marker")
        def list_handles(self, **kwargs):
            raise HttpResponseError(f"listing SMB handles {_NOT_HERE}")

        @options()
        def close_handle(self, handle, **kwargs):
            raise HttpResponseError(f"closing SMB handles {_NOT_HERE}")

        @options()
        def close_all_handles(self, **kwargs):
            raise HttpResponseError(f"closing SMB handles {_NOT_HERE}")

        @options()
        def get_symlink(self, **kwargs):
            raise HttpResponseError(f"symbolic links are not simulated")

    class ShareLeaseClient:
        """azure.storage.fileshare.ShareLeaseClient on a file; a file's lease lasts until released or broken."""

        def __init__(self, client, lease_id=None):
            self._client, self.id = client, lease_id or str(new_id())
            self.etag = self.last_modified = None

        def _lease(self, action, proposed=None):
            if not isinstance(self._client, ShareFileClient):
                raise HttpResponseError("leases are simulated on files only")
            return self._client._call("put_lease", (self._client._at(), action, self.id, proposed))

        @options("lease_duration")
        def acquire(self, **kwargs):
            self._lease("acquire", self.id)

        @options()
        def renew(self, **kwargs):
            self._lease("renew")

        @options()
        def release(self, **kwargs):
            self._lease("release")

        @options()
        def change(self, proposed_lease_id, **kwargs):
            self._lease("change", proposed_lease_id)
            self.id = proposed_lease_id

        @options("lease_break_period")
        def break_lease(self, **kwargs):
            self._lease("break")
            return 0

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            self.release()
            return False

    class ShareServiceClient:
        """azure.storage.fileshare.ShareServiceClient: the account."""

        __slots__ = ("account_url",)

        def __init__(self, account_url, credential=None, **kwargs):
            self.account_url = str(account_url).rstrip("/")

        @classmethod
        def from_connection_string(cls, conn_str, credential=None, **kwargs):
            return cls(conn_str)

        def _refuse(self, method, where, args, kwargs):
            return HttpResponseError(f"{method} is a management operation and is not run from code: {where}")

        def get_share_client(self, share, snapshot=None):
            return ShareClient(self.account_url, getattr(share, "name", share))

        @options()
        def get_service_properties(self, **kwargs):
            raise HttpResponseError(f"the account's metrics and CORS settings are not simulated")

        @options()
        def get_user_delegation_key(self, *, expiry, start=None, delegated_user_tid=None, **kwargs):
            raise HttpResponseError("shared access signatures are not simulated: the sandbox needs no credential")

    where = _WHERE.format(part="<part>")
    management(ShareClient, "create_permission_for_share create_share create_snapshot delete_share "
               "get_permission_for_share get_share_access_policy set_share_access_policy set_share_metadata "
               "set_share_properties set_share_quota", where)
    management(ShareDirectoryClient, "set_http_headers", where)
    management(ShareFileClient, "abort_copy create_hardlink create_symlink set_http_headers start_copy_from_url", where)
    management(ShareServiceClient, "create_share delete_share list_shares set_service_properties undelete_share", where)
    return {cls.__name__: cls for cls in (ShareServiceClient, ShareClient, ShareDirectoryClient, ShareFileClient,
                                          ShareLeaseClient)}


PLAIN = (ShareProperties, FileProperties, DirectoryProperties, StorageStreamDownloader)
