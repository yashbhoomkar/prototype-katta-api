"""WATCH / MULTI / EXEC, pipelines and Lua scripts of the cache.

Why they are single calls of the part: Redis runs a transaction and a script without letting another client in between,
and the race runner switches requests only between calls, so one call here is exactly that. Between WATCH and EXEC
there are several calls, and another request may change the watched key there.
"""

import hashlib

from ..errors import NoScriptError, OutOfMemoryError, ResponseError
from . import cache_lua as lua
from .cache_script import command, wire_reply
from .cache_values import score_text, to_int

_OOM = "command not allowed when used memory > 'maxmemory'."


def _queued_bytes(args):
    total = 0
    for a in args:
        if isinstance(a, (list, tuple)):
            total += _queued_bytes(a)
        elif isinstance(a, dict):
            total += _queued_bytes([x for pair in a.items() for x in pair])
        else:
            total += len(str(a).encode("utf-8", "surrogateescape"))
    return total


class BatchCommands:
    """EXEC, PIPELINE, WATCH, EVAL, EVALSHA and SCRIPT."""

    # Why a table: these take whole commands as arguments, so they do their own memory checks per command.
    def batch_commands(self):
        return {
            "WATCH": (self._cmd_watch, False), "EXEC": (self._cmd_exec, False),
            "PIPELINE": (self._cmd_pipeline, False), "EVAL": (self._cmd_eval, False),
            "EVALSHA": (self._cmd_evalsha, False), "SCRIPT LOAD": (self._cmd_script_load, False),
            "SCRIPT EXISTS": (self._cmd_script_exists, False),
        }

    def _cmd_watch(self, *keys):
        """A version number per key; EXEC compares them. Why counted only for watched keys: nobody else needs it."""
        return {key: self._versions.setdefault(key, 0) for key in keys}

    def _cmd_pipeline(self, commands):
        """Many commands in one trip; an error does not stop the ones after it."""
        out = []
        for op, args, kwargs in commands:
            try:
                out.append(self._execute(op, args, kwargs))
            except ResponseError as error:
                out.append(error)
        return out

    def _cmd_exec(self, commands, watched):
        """MULTI ... EXEC: None (and nothing done) when a watched key changed, else every command, none in between."""
        if any(self._versions.get(key, 0) != version for key, version in watched.items()):
            return None
        incoming, writes = 0, False
        for number, (op, args, _) in enumerate(commands):
            # Why before anything runs: a command Redis cannot queue makes it discard the whole transaction
            problem = self._queue_error(op, args)
            if problem is not None:
                return [(number, ResponseError(problem))]
            if self._is_write(op):
                # Why every argument, small ones too: the whole queue is in Redis' memory until EXEC runs it
                writes, incoming = True, incoming + _queued_bytes(args)
        if self.maxmemory and writes:
            self._make_room(False, incoming)
            if self.used + incoming > self.maxmemory:
                self._stats["oom_errors"] += 1
                first = next(i for i, c in enumerate(commands) if self._is_write(c[0]))
                return [(first, OutOfMemoryError(_OOM))]
        out = []
        for op, args, kwargs in commands:
            try:
                out.append(self._execute(op, args, kwargs, check_memory=False))
            except ResponseError as error:
                out.append(error)   # Why no rollback: Redis runs the rest and keeps what was done
        return {"replies": out}

    # ---- Lua ---------------------------------------------------------------------------------------------------
    def _compile(self, script):
        sha = hashlib.sha1(script.encode("utf-8", "surrogateescape")).hexdigest()
        tree = self._scripts.get(sha)
        if tree is None:
            try:
                tree = self._scripts[sha] = lua.parse(script)
            except lua.Unsupported as what:
                raise ResponseError(
                    f"Error compiling script: {what} is not available in the simulated cache's Lua (it runs local, if, "
                    "for, while, tables, string and math basics, redis.call and redis.pcall)") from None
        return sha, tree

    def _cmd_script_load(self, script):
        return self._compile(script)[0]

    def _cmd_script_exists(self, *shas):
        return [sha in self._scripts for sha in shas]

    def _cmd_eval(self, script, numkeys, *rest):
        return self._run_script(*self._compile(script), numkeys, rest)

    def _cmd_evalsha(self, sha, numkeys, *rest):
        tree = self._scripts.get(sha.lower())
        if tree is None:
            raise NoScriptError("No matching script. Please use EVAL.")
        return self._run_script(sha.lower(), tree, numkeys, rest)

    def _run_script(self, sha, tree, numkeys, rest):
        count = to_int(numkeys)
        if count > len(rest):
            raise ResponseError("Number of keys can't be greater than number of args")
        if count < 0:
            raise ResponseError("Number of keys can't be negative")
        # Why once, at the start: Redis decides then whether a script may write when memory is full
        full = False
        if self.maxmemory:
            incoming = self._incoming(rest)
            self._make_room(False, incoming)
            full = self.used + incoming > self.maxmemory

        def run(words, protected):
            try:
                if not words:
                    raise ResponseError("Please specify at least one argument for this redis lib call")
                if any(not isinstance(w, (str, float)) for w in words):
                    raise ResponseError("Lua redis lib command arguments must be strings or integers")
                text = [w if isinstance(w, str) else score_text(w) for w in words]
                op, args, kwargs = command(text)
                if full and self._is_write(op):
                    raise OutOfMemoryError(_OOM)
                self._script_keys.extend(args[:1])
                self._script_ops += 1
                self._script_wrote |= self._is_write(op)
                reply = self._execute(op, args, kwargs, check_memory=False)
                # Why the stored text: Redis answers these with its 17-decimal text, which a double would lengthen
                if op == "INCRBYFLOAT":
                    reply = self._data[args[0]].value
                elif op == "HINCRBYFLOAT":
                    reply = self._data[args[0]].value[args[1]]
                return (_to_lua(wire_reply(text[0], reply)),)
            except ResponseError as error:
                message = str(error)
                # Why the code word: inside Lua an error carries it (ERR, WRONGTYPE, OOM)
                if isinstance(error, OutOfMemoryError):
                    message = f"OOM {message}"
                elif not message.startswith("WRONGTYPE"):
                    message = f"ERR {message}"
                if protected:
                    return (_error_table(message),)
                raise lua.LuaError(_error_table(message)) from None

        library = lua.LuaTable()
        for name, function in (("call", lambda a: run(a, False)), ("pcall", lambda a: run(a, True)),
                               ("error_reply", lambda a: (_error_table(a[0] if a else ""),)),
                               ("status_reply", lambda a: (_table("ok", a[0] if a else ""),))):
            library.put(name, lua.Builtin(function))
        names = lua.standard_globals()
        names.update(redis=library, KEYS=lua.LuaTable(rest[:count]), ARGV=lua.LuaTable(rest[count:]))
        interpreter = lua.Interpreter(names)
        try:
            return _from_lua(interpreter.run(tree), sha, 0)
        except lua.LuaError as error:
            value = error.value
            if isinstance(value, lua.LuaTable) and value.get("err") is not None:
                text = lua.to_string(value.get("err"))
            else:
                text = f"ERR user_script:{error.line}: {lua.to_string(value) if isinstance(value, (str, float)) else 'error'}"
            raise _reply_error(f"{text} script: {sha}, on @user_script:{error.line}.") from None
        except lua.Unsupported as what:
            raise ResponseError(f"{what} is not available in the simulated cache's Lua") from None
        except RecursionError:
            raise ResponseError("the script nests too deeply for the simulated cache") from None
        finally:
            self._touched += interpreter.steps // 100


def _table(field, value):
    table = lua.LuaTable()
    table.put(field, value)
    return table


def _error_table(message):
    return _table("err", message)


# Why redis-py's rule: it drops the "ERR " code word and keeps the others; OOM has its own class
def _reply_error(text):
    if text.startswith("OOM "):
        return OutOfMemoryError(text[4:])
    return ResponseError(text[4:] if text.startswith("ERR ") else text)


def _to_lua(value):
    """A reply as Lua sees it (Redis' conversion table): nil is false, a number stays, a status is {ok=...}."""
    if value is None:
        return False
    if isinstance(value, int):
        return float(value)
    if isinstance(value, dict):
        return _table("ok", value["ok"])
    if isinstance(value, list):
        return lua.LuaTable([_to_lua(v) for v in value])
    return value


def _from_lua(value, sha, depth):
    """A script's return value as the client reads it: numbers are cut to whole ones, a table stops at its first nil."""
    if value is None or value is False:
        return None
    if value is True:
        return 1
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            return -(2 ** 63)
        return int(value)
    if isinstance(value, str):
        return value
    if not isinstance(value, lua.LuaTable) or depth > lua.MAX_DEPTH:
        return None
    if value.get("err") is not None:
        raise _reply_error(lua.to_string(value.get("err")))
    if value.get("ok") is not None:
        return lua.to_string(value.get("ok"))
    return [_from_lua(v, sha, depth + 1) for v in value.array()]
