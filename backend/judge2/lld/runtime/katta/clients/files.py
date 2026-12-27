"""`files(name)`: the reader's client of a shared file system, shaped like Python's `open` and `os` over the mount
path (`fs.open`, `fs.listdir`, `fs.rename`, `fs.flock`). Why its own object: the sandbox has no `os`, `open` or
`fcntl`, and each call must reach the part. Errors are Python's own (FileNotFoundError, BlockingIOError, ...)."""

import io

from ..parts.files import LOCK_EX, LOCK_NB, LOCK_SH, LOCK_UN
from .managed import factory

_MODES = frozenset(k + plus + b for k in "rwax" for plus in ("", "+") for b in ("", "b", "t"))


class StatResult:
    __slots__ = ("st_size", "st_mtime", "_folder")

    def __init__(self, folder, size, mtime_ms):
        self._folder, self.st_size, self.st_mtime = folder, size, mtime_ms / 1000

    def is_dir(self):
        return self._folder


class File:
    """An open file. Why each read and write is a call: on a network file system each one crosses the network."""

    __slots__ = ("_call", "_handle", "_binary", "_reads", "_writes", "_appends", "_at", "closed", "name", "mode",
                 "_locked")

    def __init__(self, call, handle, path, mode):
        self._call, self._handle, self.name, self.mode = call, handle, path, mode
        self._binary, plus = "b" in mode, "+" in mode
        self._reads, self._writes, self._appends = plus or "r" in mode, plus or "r" not in mode, "a" in mode
        self._at, self.closed, self._locked = 0, False, False

    def _check(self, allowed, what):
        if self.closed:
            raise ValueError("I/O operation on closed file")
        if not allowed:
            # Why this class: it is what Python raises, and it is both an OSError and a ValueError
            raise io.UnsupportedOperation("not readable" if what == "reading" else "not writable")

    def read(self, size=-1):
        self._check(self._reads, "reading")
        size = -1 if size is None else size
        if self._binary:
            data = self._call("read", self._handle, self._at, size)
            self._at += len(data)
            return data
        # Why all of it for a size: text is counted in characters, the file in bytes
        text = self._call("read", self._handle, self._at, -1).decode("utf-8")
        text = text if size < 0 else text[:size]
        self._at += len(text.encode("utf-8"))
        return text

    def __iter__(self):
        return iter(self.read().splitlines(True))

    def write(self, data):
        self._check(self._writes, "writing")
        if self._binary:
            if not isinstance(data, (bytes, bytearray)):
                raise TypeError(f"a bytes-like object is required, not '{type(data).__name__}'")
            chunk = bytes(data)
        else:
            if not isinstance(data, str):
                raise TypeError(f"write() argument must be str, not {type(data).__name__}")
            chunk = data.encode("utf-8")
        self._at = self._call("write", self._handle, None if self._appends else self._at, chunk)
        return len(data)

    def seek(self, offset, whence=0):
        self._check(True, "seeking")
        if whence not in (0, 1) or type(offset) is not int:
            raise OSError(22, "only seek(position) and seek(offset, 1) are available")
        at = offset if whence == 0 else self._at + offset
        if at < 0:
            raise OSError(22, "Invalid argument")
        self._at = at
        return at

    def tell(self):
        return self._at

    def flush(self):
        """Nothing to do: a write reaches the file system at once."""

    def close(self):
        if not self.closed:
            self.closed = True
            # Why only then: closing has nothing to tell the server unless a lock must be let go
            if self._locked:
                self._call("close", self._handle)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
        return False


class FileSystemClient:
    __slots__ = ("_call",)
    LOCK_SH, LOCK_EX, LOCK_NB, LOCK_UN = LOCK_SH, LOCK_EX, LOCK_NB, LOCK_UN

    def __init__(self, call):
        self._call = call

    def open(self, path, mode="r", encoding="utf-8"):
        if mode not in _MODES:
            raise ValueError(f"invalid mode: {mode!r}")
        if encoding.lower().replace("-", "") != "utf8":
            raise ValueError("only utf-8 is available")
        kind = mode[0]
        handle = self._call("open" if kind == "r" else "create", path, kind)
        return File(self._call, handle, path, mode)

    def flock(self, file, operation):
        """`fcntl.flock` on a file of this file system: LOCK_SH or LOCK_EX with LOCK_NB, and LOCK_UN."""
        if not isinstance(file, File) or file.closed:
            raise ValueError("flock takes an open file of this file system")
        self._call("flock", file._handle, operation)
        if operation & ~LOCK_NB != LOCK_UN:
            file._locked = True

    def listdir(self, path="."):
        return self._call("listdir", path)

    def stat(self, path):
        return StatResult(*self._call("stat", path))

    def exists(self, path):
        try:
            self._call("stat", path)
        # Why both: os.path.exists says False for a path that goes through a file
        except (FileNotFoundError, NotADirectoryError):
            return False
        return True

    def mkdir(self, path):
        self._call("mkdir", path, False, False)

    def makedirs(self, path, exist_ok=False):
        self._call("mkdir", path, True, bool(exist_ok))

    def rmdir(self, path):
        self._call("rmdir", path)

    def remove(self, path):
        self._call("remove", path)

    unlink = remove

    def rename(self, src, dst):
        self._call("rename", src, dst)

    replace = rename


def make_files_client(world):
    return factory(world, "file-storage", "files", FileSystemClient)
