"""What the shared file system does only for Azure's file share clients (cloud/azure/fileshare.py): metadata, leases,
ranges written in place and listings with sizes. Why apart from files.py: `files("name")` has none of them.

Every changing op starts with `put_` and every reading one with `stat` or `listdir`, so each is metered as what it is.
"""

import builtins
import errno

from .files import FileStoragePart, _File
from .managed import extends


@extends(FileStoragePart)
class FileStorageNative:
    """Added to FileStoragePart; uses its paths, errors and lease check."""

    def _plain_file(self, path):
        found = self._existing(path)[2]
        if isinstance(found, dict):
            raise builtins.IsADirectoryError(errno.EISDIR, "Is a directory", path)
        return found

    def forget(self, handle):
        """Drop a handle without a request. Why not an op: a whole-file upload or download is one request in Azure."""
        self._open_files.pop(handle, None)

    def _do_put_create(self, path, size):
        """A new file of `size` zero bytes, over an older one, as Create File does."""
        self._do_open(path, "w")
        file = self._plain_file(path)
        file.data.extend(bytes(size))
        self._open_files.pop(self._handles, None)

    def _do_put_range(self, path, at, chunk):
        """Bytes written in place; a range past the end of the file is refused."""
        file = self._plain_file(path)
        self._unleased(file)
        if at < 0 or at + len(chunk) > len(file.data):
            raise OSError(errno.ERANGE, "the range is past the end of the file", path)
        file.data[at:at + len(chunk)] = chunk
        file.mtime = self._clock.epoch_ms

    def _do_put_resize(self, path, size):
        file = self._plain_file(path)
        self._unleased(file)
        del file.data[size:]
        file.data.extend(bytes(size - len(file.data)))
        file.mtime = self._clock.epoch_ms

    def _do_put_meta(self, path, metadata):
        found = self._existing(path)[2]
        if isinstance(found, dict):
            self._folder_meta[id(found)] = metadata
        else:
            self._unleased(found)
            found.meta = metadata

    def _do_put_lease(self, path, action, held, proposed):
        """Azure Files leases are for ever: acquire, renew, release, change, break. Returns the lease id."""
        file = self._plain_file(path)
        if action == "acquire":
            if file.lease is not None and file.lease != proposed:
                raise builtins.FileExistsError(errno.EEXIST, "there is already a lease on the file", path)
            file.lease = proposed
        elif action == "break":
            file.lease = None
        else:
            if file.lease is None or file.lease != held:
                raise PermissionError(errno.EACCES, "the lease id does not match the lease on the file")
            file.lease = None if action == "release" else proposed if action == "change" else held
        return file.lease

    def _do_stat_full(self, path):
        """(is a folder, size, modification time, metadata, leased)."""
        found = self._existing(path)[2]
        if isinstance(found, dict):
            return (True, 0, 0, dict(self._folder_meta.get(id(found), {})), False)
        return (False, len(found.data), found.mtime, dict(found.meta), found.lease is not None)

    def _do_listdir_full(self, path):
        """[(name, is a folder, size)] by name."""
        folder = self._folder(self._names(path), path)
        return [(name, not isinstance(item, _File), len(item.data) if isinstance(item, _File) else 0)
                for name, item in sorted(folder.items())]

    def _do_stat_usage(self):
        """The bytes of every file."""
        def size(folder):
            return sum(len(i.data) if isinstance(i, _File) else size(i) for i in folder.values())

        return size(self._root)
