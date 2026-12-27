"""The shared file system simulator: folders and files that every server mounting it sees.

The file is `<name>.yaml`, and may be empty:
    mount: /mnt/media        # where the file system is mounted; left out, /mnt/<name>

What it keeps from the real service (a managed NFS file system): folders, byte files, rename that is atomic and
replaces its target, an open file that stays readable after it is renamed or removed, and advisory locks on a whole
file (shared or exclusive) that reads and writes do not check. Not modelled: permissions, links, byte-range locks,
waiting for a lock, and releasing the locks of a server that died.
"""

import builtins
import posixpath

from .base import PartConfigError, config_line
from .managed import ManagedPart, settings
from .registry import register

LOCK_SH, LOCK_EX, LOCK_NB, LOCK_UN = 1, 2, 4, 8   # fcntl's numbers


class errno:
    """Linux's error numbers. Why written out: the judge runs on Emscripten, whose errno module numbers them another
    way (ENOENT 44), and a reader's server runs on Linux."""

    ENOENT, EIO, EBADF, EAGAIN, EACCES, EBUSY, EEXIST, ENOTDIR, EISDIR, EINVAL = 2, 5, 9, 11, 13, 16, 17, 20, 21, 22
    ERANGE, ENAMETOOLONG, ENOLCK, ENOTEMPTY, ETIMEDOUT = 34, 36, 37, 39, 110


class _File:
    # Why lease and meta: only Azure's file client sets them (files_native.py)
    __slots__ = ("data", "mtime", "locks", "lease", "meta")

    def __init__(self, now):
        self.data, self.mtime, self.locks = bytearray(), now, {}   # locks: handle -> LOCK_SH or LOCK_EX
        self.lease, self.meta = None, {}


def _error(cls, code, message, path):
    return cls(code, message, path)


@register("file-storage")
class FileStoragePart(ManagedPart):
    def __init__(self, name, spec, env):
        self._lat = env.latency
        super().__init__(name, env, self._lat["read_ms"])
        mount = settings(spec, {"mount"}).get("mount", f"/mnt/{name}")
        if not isinstance(mount, str) or not mount.startswith("/") or posixpath.normpath(mount) == "/":
            raise PartConfigError("mount is a folder such as /mnt/media", config_line(spec.get("lines"), "mount"))
        self.mount = posixpath.normpath(mount)
        self._root = {}             # a folder is {name: folder or _File}
        self._open_files = {}       # handle -> _File
        self._handles = 0
        self._given = {}            # what the running request came with: a lease id, whether rename may replace
        self._folder_meta = {}      # id of a folder -> metadata (files_native.py)
        self._stats = {"requests": 0, "reads": 0, "writes": 0}

    def _down_error(self, url):
        return OSError(errno.EIO, "Input/output error: the file system cannot be reached", self.mount)

    def _slow_error(self, url):
        return builtins.TimeoutError(errno.ETIMEDOUT, "Connection timed out", self.mount)

    def handle(self, request, ctx):
        op, args = request.op, request.args
        writes = op in ("create", "write", "mkdir", "rmdir", "remove", "rename") or op.startswith("put_")
        self._given = request.kwargs or {}
        ctx.operation = op
        self._open(ctx)
        if writes:
            ctx.latency_us = max(0, ctx.latency_us + round((self._lat["write_ms"] - self._lat["read_ms"]) * 1000))
        self._stats["requests"] += 1
        self._stats["writes" if writes else "reads"] += 1
        return getattr(self, "_do_" + ("open" if op == "create" else op))(*args)

    # ---- paths --------------------------------------------------------------------------------------------------
    def _names(self, path):
        """The names under the mount. Why normalised first: "." and ".." must not lead out of the mount."""
        if not isinstance(path, str) or not path or "\0" in path:
            raise _error(builtins.FileNotFoundError, errno.ENOENT, "No such file or directory", str(path))
        full = posixpath.normpath(posixpath.join(self.mount, path))
        if full != self.mount and not full.startswith(self.mount + "/"):
            raise _error(builtins.FileNotFoundError, errno.ENOENT,
                         f"No such file or directory (the file system is mounted at {self.mount})", path)
        names = full[len(self.mount) + 1:].split("/") if full != self.mount else []
        if any(len(n.encode()) > self._lat["name_max_bytes"] for n in names):
            raise _error(OSError, errno.ENAMETOOLONG, "File name too long", path)
        return names

    def _folder(self, names, path):
        at = self._root
        for name in names:
            at = at.get(name)
            if at is None:
                raise _error(builtins.FileNotFoundError, errno.ENOENT, "No such file or directory", path)
            if not isinstance(at, dict):
                raise _error(builtins.NotADirectoryError, errno.ENOTDIR, "Not a directory", path)
        return at

    def _entry(self, path):
        """(the folder holding it, its name, what is there or None)."""
        names = self._names(path)
        if not names:
            return None, "", self._root
        folder = self._folder(names[:-1], path)
        return folder, names[-1], folder.get(names[-1])

    def _existing(self, path):
        folder, name, found = self._entry(path)
        if found is None:
            raise _error(builtins.FileNotFoundError, errno.ENOENT, "No such file or directory", path)
        return folder, name, found

    def _unleased(self, file, given="lease"):
        """A leased file is written, removed or moved only by the holder of its lease (Azure Files). `given`: which of
        the ids that came with the request is this file's."""
        if file.lease is not None and self._given.get(given) != file.lease:
            raise PermissionError(errno.EACCES, "there is a lease on the file and no matching lease id was given")

    # ---- the calls ------------------------------------------------------------------------------------------------
    def _do_open(self, path, kind):
        """kind: the mode's letter, r, w, a or x. Returns a handle."""
        folder, name, found = self._entry(path)
        if isinstance(found, dict):
            raise _error(builtins.IsADirectoryError, errno.EISDIR, "Is a directory", path)
        if found is not None and kind == "x":
            raise _error(builtins.FileExistsError, errno.EEXIST, "File exists", path)
        if found is None:
            if kind == "r":
                raise _error(builtins.FileNotFoundError, errno.ENOENT, "No such file or directory", path)
            found = folder[name] = _File(self._clock.epoch_ms)
        elif kind == "w":
            self._unleased(found)
            found.data.clear()
            found.mtime = self._clock.epoch_ms
        self._handles += 1
        self._open_files[self._handles] = found
        return self._handles

    def _file(self, handle):
        found = self._open_files.get(handle)
        if found is None:
            raise ValueError("I/O operation on closed file")
        return found

    def _do_read(self, handle, at, size):
        data = self._file(handle).data
        return bytes(data[at:] if size < 0 else data[at:at + size])

    def _do_write(self, handle, at, chunk):
        """at None appends: the end is taken when the write happens, so two appenders lose nothing."""
        file = self._file(handle)
        self._unleased(file)
        at = len(file.data) if at is None else at
        if at > len(file.data):
            file.data.extend(bytes(at - len(file.data)))
        file.data[at:at + len(chunk)] = chunk
        file.mtime = self._clock.epoch_ms
        return at + len(chunk)

    def _do_flock(self, handle, flags):
        file = self._file(handle)
        kind = flags & ~LOCK_NB
        if kind == LOCK_UN:
            file.locks.pop(handle, None)
            return None
        if kind not in (LOCK_SH, LOCK_EX):
            raise OSError(errno.EINVAL, "Invalid argument")
        others = [k for h, k in file.locks.items() if h != handle]
        if others and (kind == LOCK_EX or LOCK_EX in others):
            if flags & LOCK_NB:
                raise builtins.BlockingIOError(errno.EAGAIN, "Resource temporarily unavailable")
            raise OSError(errno.ENOLCK, "waiting for a lock is not available here: add LOCK_NB and try again later")
        if handle not in file.locks and len(file.locks) >= self._lat["locks_max"]:
            raise OSError(errno.ENOLCK, "No locks available")
        file.locks[handle] = kind
        return None

    def _do_close(self, handle):
        file = self._open_files.pop(handle, None)
        if file is not None:
            file.locks.pop(handle, None)

    def _do_listdir(self, path):
        return sorted(self._folder(self._names(path), path))

    def _do_stat(self, path):
        """(is a folder, size, modification time in epoch ms)."""
        found = self._existing(path)[2]
        return (True, 0, 0) if isinstance(found, dict) else (False, len(found.data), found.mtime)

    def _do_mkdir(self, path, parents, exist_ok):
        names = self._names(path)
        if parents:
            at = self._root
            for name in names[:-1]:
                at = at.setdefault(name, {})
                if not isinstance(at, dict):
                    raise _error(builtins.NotADirectoryError, errno.ENOTDIR, "Not a directory", path)
        folder, name, found = self._entry(path)
        if found is None:
            folder[name] = {}
        elif not (exist_ok and isinstance(found, dict)):
            raise _error(builtins.FileExistsError, errno.EEXIST, "File exists", path)

    def _do_rmdir(self, path):
        folder, name, found = self._existing(path)
        if not isinstance(found, dict):
            raise _error(builtins.NotADirectoryError, errno.ENOTDIR, "Not a directory", path)
        if found or folder is None:
            raise _error(OSError, errno.ENOTEMPTY, "Directory not empty", path)
        del folder[name]

    def _do_remove(self, path):
        folder, name, found = self._existing(path)
        if isinstance(found, dict):
            raise _error(builtins.IsADirectoryError, errno.EISDIR, "Is a directory", path)
        self._unleased(found)
        del folder[name]

    def _do_rename(self, source, target):
        from_folder, from_name, moved = self._existing(source)
        to_folder, to_name, there = self._entry(target)
        if from_folder is None or to_folder is None:
            raise _error(OSError, errno.EBUSY, "the mount itself cannot be renamed", source)
        if moved is there:
            return
        if there is not None and self._given.get("replace") is False:
            raise _error(builtins.FileExistsError, errno.EEXIST, "File exists", target)
        for file, given in ((moved, "lease"), (there, "target_lease")):
            if isinstance(file, _File):
                self._unleased(file, given)
        if isinstance(moved, dict):
            if there is not None and not isinstance(there, dict):
                raise _error(builtins.NotADirectoryError, errno.ENOTDIR, "Not a directory", target)
            if (self._names(target))[:len(self._names(source))] == self._names(source):
                raise _error(OSError, errno.EINVAL, "a folder cannot be moved into itself", target)
            if there:
                raise _error(OSError, errno.ENOTEMPTY, "Directory not empty", target)
        elif isinstance(there, dict):
            raise _error(builtins.IsADirectoryError, errno.EISDIR, "Is a directory", target)
        to_folder[to_name] = moved
        del from_folder[from_name]

    # ---- the world's actions --------------------------------------------------------------------------------------
    def flush(self):
        self._root.clear()
        self._open_files.clear()

    def snapshot(self):
        files, folders = {}, []

        def walk(folder, prefix):
            for name, found in sorted(folder.items()):
                path = f"{prefix}/{name}"
                if isinstance(found, dict):
                    folders.append(path)
                    walk(found, path)
                else:
                    files[path] = found.data.decode("utf-8", "replace")

        walk(self._root, self.mount)
        return {"files": files, "folders": folders}

    def sizes(self):
        return {"files": len(self.snapshot()["files"])}

    def stats(self):
        return dict(self._stats)
