# The real side: the same names as our `files()` client over this container's POSIX file system (ext4), in an empty
# folder per case. NFS adds only when another machine sees a change, which these cases do not ask about.
import builtins
import fcntl
import os
import platform
import tempfile

PRODUCT = f"Linux {platform.release()} file system, Python {platform.python_version()}"


class Stat:
    def __init__(self, path):
        self.folder, info = os.path.isdir(path), os.stat(path)
        self.st_size = 0 if self.folder else info.st_size

    def is_dir(self):
        return self.folder


class Fs:
    LOCK_SH, LOCK_EX, LOCK_NB, LOCK_UN = fcntl.LOCK_SH, fcntl.LOCK_EX, fcntl.LOCK_NB, fcntl.LOCK_UN
    mkdir, makedirs, rmdir = staticmethod(os.mkdir), staticmethod(os.makedirs), staticmethod(os.rmdir)
    remove, unlink = staticmethod(os.remove), staticmethod(os.unlink)
    rename, replace = staticmethod(os.rename), staticmethod(os.replace)
    exists = staticmethod(os.path.exists)

    def open(self, path, mode="r", encoding="utf-8"):
        return builtins.open(path, mode, encoding=None if "b" in mode else encoding)

    def flock(self, file, operation):
        fcntl.flock(file.fileno(), operation)

    # Why sorted: the file system gives no order, and ours sorts
    def listdir(self, path="."):
        return sorted(os.listdir(path))

    def stat(self, path):
        return Stat(path)


def setup(n, case):
    os.chdir(tempfile.mkdtemp())
    return {"fs": Fs()}
