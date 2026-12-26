"""A small, safe Lua: the part of the language a Redis script for a cache design needs, in plain Python.

Why our own: the runtime has no Lua and takes no new package. It never hands text to Python's eval: the source is
parsed into tuples and walked. Why a subset with a named refusal: anything outside it (functions of your own, metatables,
patterns, cjson ...) must be refused with a clear text, never run half right. A step limit ends a loop that never ends.

Values: nil is None, booleans are bool, every number is a float (Lua 5.1), strings are str, a table is LuaTable.
"""

import math
import re

MAX_STEPS = 200_000          # Why: a real Redis complains about a script after 5 s; this is far past any honest one
MAX_STRING = 1 << 20         # Why: `s = s .. s` doubles; 1 MB is far past what a script builds
MAX_DEPTH = 100              # Why: nesting deeper than this is not hand-written code, and Python's stack has an end


class Unsupported(Exception):
    """The script uses Lua outside the subset (found while parsing, before anything runs)."""


class LuaError(Exception):
    """A run-time error of the script, or `error(...)`. `value` is what was raised."""

    def __init__(self, value, line=1):
        super().__init__(str(value))
        self.value = value
        self.line = line


class _Break(Exception):
    pass


class _Return(Exception):
    def __init__(self, value):
        super().__init__()
        self.value = value


# Why a boolean key is wrapped: in Python True == 1, in Lua t[true] and t[1] are two keys
def _key(k):
    return ("bool", k) if isinstance(k, bool) else k


class LuaTable:
    __slots__ = ("data",)

    def __init__(self, items=None):
        self.data = {} if items is None else {float(i + 1): v for i, v in enumerate(items) if v is not None}

    def get(self, k):
        return None if k is None else self.data.get(_key(k))

    def put(self, k, v):
        if k is None or k != k:
            raise LuaError("table index is nil")
        if v is None:
            self.data.pop(_key(k), None)
        else:
            self.data[_key(k)] = v

    def length(self):
        n = 0
        while float(n + 1) in self.data:
            n += 1
        return n

    def array(self):
        """The values at 1, 2, ... up to the first nil."""
        out, i = [], 1.0
        while i in self.data:
            out.append(self.data[i])
            i += 1
        return out


class Builtin:
    """A function the script may call. Why a wrapper: `type(f)` and calling a non-function behave as in Lua."""

    __slots__ = ("run",)

    def __init__(self, run):
        self.run = run


# ---- reading the source ------------------------------------------------------------------------------------------
_TOKEN = re.compile(r"""
    (?P<space>\s+|--\[(?P<c>=*)\[.*?\](?P=c)\]|--[^\n]*)
  | (?P<long>\[(?P<l>=*)\[(?P<body>.*?)\](?P=l)\])
  | (?P<number>0[xX][0-9a-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)
  | (?P<name>[A-Za-z_]\w*)
  | (?P<string>"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')
  | (?P<op>\.\.\.|\.\.|==|~=|<=|>=|[-+*/%^\#<>=(){}\[\];:,.])
""", re.VERBOSE | re.DOTALL)
_KEYWORDS = frozenset("and break do else elseif end false for function if in local nil not or repeat return then true "
                      "until while goto".split())
_ESCAPES = {"n": "\n", "t": "\t", "r": "\r", "a": "\a", "b": "\b", "f": "\f", "v": "\v", "\\": "\\", '"': '"', "'": "'",
            "\n": "\n"}


def _unescape(text):
    def one(m):
        if m.group(1):
            return chr(int(m.group(1)))
        if m.group(2) not in _ESCAPES:
            raise Unsupported(f"the string escape \\{m.group(2)}")
        return _ESCAPES[m.group(2)]
    return re.sub(r"\\(?:(\d{1,3})|(.))", one, text, flags=re.DOTALL)


def _tokens(source):
    out, at, line = [], 0, 1
    while at < len(source):
        m = _TOKEN.match(source, at)
        if m is None:
            raise Unsupported(f"the character {source[at]!r}")
        kind, text = m.lastgroup, m.group()
        if m.group("space") is None:
            if m.group("long") is not None:
                out.append(("string", m.group("body").removeprefix("\n"), line))
            elif m.group("number") is not None:
                out.append(("number", float(int(text, 16)) if text[:2] in ("0x", "0X") else float(text), line))
            elif m.group("string") is not None:
                out.append(("string", _unescape(text[1:-1]), line))
            elif m.group("name") is not None:
                out.append((text if text in _KEYWORDS else "name", text, line))
            else:
                out.append((m.group("op") and text, text, line))
        line += text.count("\n")
        at = m.end()
    out.append(("eof", "", line))
    return out


# Why: binding strength of each binary operator (Lua's table); `..` and `^` bind to the right
_BINARY = {"or": (1, 1), "and": (2, 2), "<": (3, 3), ">": (3, 3), "<=": (3, 3), ">=": (3, 3), "~=": (3, 3),
           "==": (3, 3), "..": (5, 4), "+": (6, 6), "-": (6, 6), "*": (7, 7), "/": (7, 7), "%": (7, 7), "^": (10, 9)}
_UNARY = 8


class _Parser:
    def __init__(self, source):
        self.tokens = _tokens(source)
        self.at = 0
        self.depth = 0

    @property
    def kind(self):
        return self.tokens[self.at][0]

    def take(self, kind=None):
        token = self.tokens[self.at]
        if kind is not None and token[0] != kind:
            raise Unsupported(f"'{token[1] or 'the end'}' on line {token[2]} where '{kind}' was expected")
        self.at += 1
        return token

    def accept(self, kind):
        if self.kind == kind:
            self.at += 1
            return True
        return False

    def deeper(self):
        self.depth += 1
        if self.depth > MAX_DEPTH:
            raise Unsupported("nesting this deep")

    def block(self):
        out = []
        self.deeper()
        while self.kind not in ("eof", "end", "else", "elseif", "until"):
            if not self.accept(";"):
                out.append(self.statement())
        self.depth -= 1
        return out

    def statement(self):
        line = self.tokens[self.at][2]
        kind = self.kind
        if kind == "local":
            self.take()
            if self.kind == "function":
                raise Unsupported("functions of your own")
            names = [self.take("name")[1]]
            while self.accept(","):
                names.append(self.take("name")[1])
            return ("local", line, names, self.expressions() if self.accept("=") else [])
        if kind == "if":
            self.take()
            branches, other = [], []
            while True:
                condition = self.expression()
                self.take("then")
                branches.append((condition, self.block()))
                if not self.accept("elseif"):
                    break
            if self.accept("else"):
                other = self.block()
            self.take("end")
            return ("if", line, branches, other)
        if kind == "while":
            self.take()
            condition = self.expression()
            self.take("do")
            body = self.block()
            self.take("end")
            return ("while", line, condition, body)
        if kind == "repeat":
            self.take()
            body = self.block()
            self.take("until")
            return ("repeat", line, body, self.expression())
        if kind == "for":
            self.take()
            names = [self.take("name")[1]]
            if self.accept("="):
                limits = self.expressions()
                if len(limits) not in (2, 3):
                    raise Unsupported("this form of for")
                node = ("fornum", line, names[0], limits)
            else:
                while self.accept(","):
                    names.append(self.take("name")[1])
                self.take("in")
                node = ("forin", line, names, self.expressions())
            self.take("do")
            body = self.block()
            self.take("end")
            return (*node, body)
        if kind == "do":
            self.take()
            body = self.block()
            self.take("end")
            return ("do", line, body)
        if kind == "return":
            self.take()
            values = [] if self.kind in ("eof", "end", "else", "elseif", "until", ";") else self.expressions()
            return ("return", line, values)
        if kind == "break":
            self.take()
            return ("break", line)
        if kind in ("function", "goto"):
            raise Unsupported("functions of your own" if kind == "function" else "goto")
        target = self.suffixed()
        if self.kind in ("=", ","):
            targets = [target]
            while self.accept(","):
                targets.append(self.suffixed())
            self.take("=")
            if any(t[0] not in ("var", "index") for t in targets):
                raise Unsupported(f"an assignment to a call on line {line}")
            return ("assign", line, targets, self.expressions())
        if target[0] not in ("call", "method"):
            raise Unsupported(f"the statement on line {line}")
        return ("do_call", line, target)

    def expressions(self):
        out = [self.expression()]
        while self.accept(","):
            out.append(self.expression())
        return out

    def expression(self, limit=0):
        self.deeper()
        line = self.tokens[self.at][2]
        if self.kind in ("not", "-", "#"):
            op = self.take()[0]
            left = ("unary", op, self.expression(_UNARY), line)
        else:
            left = self.simple()
        while self.kind in _BINARY and _BINARY[self.kind][0] > limit:
            op, _, line = self.take()
            left = ("binary", op, left, self.expression(_BINARY[op][1]), line)
        self.depth -= 1
        return left

    def simple(self):
        kind, value = self.kind, self.tokens[self.at][1]
        if kind in ("number", "string"):
            self.take()
            return ("value", value)
        if kind in ("nil", "true", "false"):
            self.take()
            return ("value", {"nil": None, "true": True, "false": False}[kind])
        if kind == "{":
            return self.table()
        if kind in ("function", "..."):
            raise Unsupported("functions of your own")
        return self.suffixed()

    def table(self):
        self.take("{")
        items, pairs = [], []
        while not self.accept("}"):
            if self.accept("["):
                k = self.expression()
                self.take("]")
                self.take("=")
                pairs.append((k, self.expression()))
            elif self.kind == "name" and self.tokens[self.at + 1][0] == "=":
                k = ("value", self.take()[1])
                self.take()
                pairs.append((k, self.expression()))
            else:
                items.append(self.expression())
            if not (self.accept(",") or self.accept(";")):
                self.take("}")
                break
        return ("table", items, pairs)

    def suffixed(self):
        line = self.tokens[self.at][2]
        if self.accept("("):
            node = ("first", self.expression())   # Why: brackets keep only the first value
            self.take(")")
        else:
            node = ("var", self.take("name")[1], line)
            if node[1] in _ABSENT:
                raise Unsupported(node[1])
        while True:
            line = self.tokens[self.at][2]
            if self.accept("."):
                name = self.take("name")[1]
                # Why while parsing: a missing function must refuse the script before it has written anything
                if node[0] == "var" and node[1] in _MEMBERS and name not in _MEMBERS[node[1]]:
                    raise Unsupported(f"{node[1]}.{name}")
                node = ("index", node, ("value", name), line)
            elif self.accept("["):
                node = ("index", node, self.expression(), line)
                self.take("]")
            elif self.accept(":"):
                name = self.take("name")[1]
                if name not in _STRING:
                    raise Unsupported(f"the method :{name}()")
                node = ("method", node, name, self.arguments(), line)
            elif self.kind in ("(", "string", "{"):
                node = ("call", node, self.arguments(), line)
            else:
                return node

    def arguments(self):
        if self.kind == "string":
            return [("value", self.take()[1])]
        if self.kind == "{":
            return [self.table()]
        self.take("(")
        if self.accept(")"):
            return []
        out = self.expressions()
        self.take(")")
        return out


def parse(source):
    """The syntax tree of a script; Unsupported for anything outside the subset."""
    parser = _Parser(source)
    try:
        tree = parser.block()
    except RecursionError:
        raise Unsupported("nesting this deep") from None
    parser.take("eof")
    return tree


# ---- running it --------------------------------------------------------------------------------------------------
def truthy(v):
    return v is not None and v is not False


def type_name(v):
    if v is None:
        return "nil"
    if isinstance(v, bool):
        return "boolean"
    if isinstance(v, float):
        return "number"
    if isinstance(v, str):
        return "string"
    return "table" if isinstance(v, LuaTable) else "function"


def number_text(n):
    """A number as Lua 5.1 prints it (%.14g)."""
    if n != n:
        return "nan"
    if n in (math.inf, -math.inf):
        return "inf" if n > 0 else "-inf"
    return "%.14g" % n


def to_number(v, base=None):
    if isinstance(v, float) and base is None:
        return v
    if not isinstance(v, str):
        return None
    text = v.strip()
    if base is not None:
        try:
            return float(int(text, int(base)))
        except ValueError:
            return None
    if re.fullmatch(r"[+-]?0[xX][0-9a-fA-F]+", text):
        return float(int(text, 16))
    if re.fullmatch(r"[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?|[+-]?inf", text, re.IGNORECASE):
        return float(text)
    return None


def to_string(v):
    if isinstance(v, str):
        return v
    if isinstance(v, float):
        return number_text(v)
    if v is None:
        return "nil"
    if isinstance(v, bool):
        return "true" if v else "false"
    raise Unsupported("tostring of a table or a function")


def _arg(args, i):
    return args[i] if i < len(args) else None


# Why: C's floor and ceil give infinity and NaN back, Python's raise
def _whole(function, x):
    return float(function(x)) if math.isfinite(x) else x


def _number_arg(args, i, name):
    n = to_number(_arg(args, i))
    if n is None:
        raise LuaError(f"bad argument #{i + 1} to '{name}' (number expected, got {type_name(_arg(args, i))})")
    return n


def _string_arg(args, i, name):
    v = _arg(args, i)
    if isinstance(v, float):
        return number_text(v)
    if not isinstance(v, str):
        raise LuaError(f"bad argument #{i + 1} to '{name}' (string expected, got {type_name(v)})")
    return v


def _table_arg(args, i, name):
    v = _arg(args, i)
    if not isinstance(v, LuaTable):
        raise LuaError(f"bad argument #{i + 1} to '{name}' (table expected, got {type_name(v)})")
    return v


# ---- the library -------------------------------------------------------------------------------------------------
def _sub(args):
    s = _string_arg(args, 0, "sub")
    n = len(s)
    i = int(_number_arg(args, 1, "sub"))
    j = -1 if _arg(args, 2) is None else int(_number_arg(args, 2, "sub"))
    i = max(n + i + 1, 1) if i < 0 else max(i, 1)
    j = n + j + 1 if j < 0 else min(j, n)
    return (s[i - 1:j] if i <= j else "",)


def _rep(args):
    s, n = _string_arg(args, 0, "rep"), int(_number_arg(args, 1, "rep"))
    if len(s) * max(n, 0) > MAX_STRING:
        raise LuaError("string.rep result is too large")
    return (s * max(n, 0),)


def _format(args):
    """string.format with %s, %d, %i, %f, %.Nf, %x, %% only."""
    fmt, used = _string_arg(args, 0, "format"), 1

    def one(m):
        nonlocal used
        if m.group(0) == "%%":
            return "%"
        spec, kind = m.group(1), m.group(2)
        if kind not in "sdifx" or len(spec) > 6:
            raise Unsupported(f"string.format with %{spec}{kind}")
        if kind == "s":
            out = ("%" + spec + "s") % to_string(_arg(args, used))
        elif kind == "f":
            out = ("%" + spec + "f") % _number_arg(args, used, "format")
        else:
            out = ("%" + spec + kind) % int(_number_arg(args, used, "format"))
        used += 1
        return out

    out = re.sub(r"%%|%([-+ #0-9.]*)([a-zA-Z])", one, fmt)
    if len(out) > MAX_STRING:
        raise LuaError("string too long")
    return (out,)


def _concat(args):
    t, sep = _table_arg(args, 0, "concat"), "" if _arg(args, 1) is None else _string_arg(args, 1, "concat")
    items = t.array()
    if any(not isinstance(v, (str, float)) for v in items):
        raise LuaError("invalid value (at index 1) in table for 'concat'")
    out = sep.join(to_string(v) for v in items)
    if len(out) > MAX_STRING:
        raise LuaError("string too long")
    return (out,)


def _insert(args):
    t = _table_arg(args, 0, "insert")
    n = t.length()
    if len(args) == 2:
        t.put(float(n + 1), args[1])
    else:
        at = int(_number_arg(args, 1, "insert"))
        if not 1 <= at <= n + 1:
            raise Unsupported("table.insert outside the array")
        for i in range(n, at - 1, -1):
            t.put(float(i + 1), t.get(float(i)))
        t.put(float(at), _arg(args, 2))
    return ()


def _remove(args):
    t = _table_arg(args, 0, "remove")
    n = t.length()
    if n == 0:
        return (None,)
    at = n if _arg(args, 1) is None else int(_number_arg(args, 1, "remove"))
    if not 1 <= at <= n:
        return (None,)
    out = t.get(float(at))
    for i in range(at, n):
        t.put(float(i), t.get(float(i + 1)))
    t.put(float(n), None)
    return (out,)


def _ipairs(args):
    return (("ipairs", _table_arg(args, 0, "ipairs")),)


def _pairs(args):
    return (("pairs", _table_arg(args, 0, "pairs")),)


def _error(args):
    raise LuaError(_arg(args, 0))


def _library(functions):
    table = LuaTable()
    for name, run in functions.items():
        table.put(name, Builtin(run))
    return table


_STRING = {
    "sub": _sub, "rep": _rep, "format": _format,
    "len": lambda a: (float(len(_string_arg(a, 0, "len"))),),
    "upper": lambda a: (_string_arg(a, 0, "upper").upper(),),
    "lower": lambda a: (_string_arg(a, 0, "lower").lower(),),
}
_MATH = {
    "floor": lambda a: (_whole(math.floor, _number_arg(a, 0, "floor")),),
    "ceil": lambda a: (_whole(math.ceil, _number_arg(a, 0, "ceil")),),
    "abs": lambda a: (abs(_number_arg(a, 0, "abs")),),
    "min": lambda a: (min(_number_arg(a, i, "min") for i in range(max(len(a), 1))),),
    "max": lambda a: (max(_number_arg(a, i, "max") for i in range(max(len(a), 1))),),
}
_UNPACK = Builtin(lambda a: tuple(_table_arg(a, 0, "unpack").array()))


# Why listed: these exist in real Redis Lua and not here, so they are refused by name while parsing, not as a typo
_ABSENT = frozenset("cjson cmsgpack struct bit setmetatable getmetatable pcall xpcall select next assert load loadstring "
                    "rawget rawset rawequal collectgarbage".split())
_MEMBERS = {"string": frozenset(_STRING), "math": frozenset(_MATH) | {"huge"}, "table": frozenset({"insert", "remove", "concat"}),
            "redis": frozenset({"call", "pcall", "error_reply", "status_reply"})}


def standard_globals():
    """The names every script sees, built fresh so one script's writes to a table never reach the next."""
    math_table = _library(_MATH)
    math_table.put("huge", math.inf)
    return {
        "string": _library(_STRING), "math": math_table,
        "table": _library({"insert": _insert, "remove": _remove, "concat": _concat}),
        "tostring": Builtin(lambda a: (to_string(_arg(a, 0)),)),
        "tonumber": Builtin(lambda a: (to_number(_arg(a, 0), _arg(a, 1)),)),
        "type": Builtin(lambda a: (type_name(_arg(a, 0)),)),
        "ipairs": Builtin(_ipairs), "pairs": Builtin(_pairs), "unpack": _UNPACK, "error": Builtin(_error),
    }


class Interpreter:
    def __init__(self, global_values):
        self.globals = global_values
        self.steps = 0

    def step(self, line):
        self.steps += 1
        if self.steps > MAX_STEPS:
            raise LuaError(f"the script ran more than {MAX_STEPS} steps: a loop that does not end stops a real Redis", line)

    def run(self, tree):
        """The script's return value (None when it returns nothing)."""
        try:
            self.block(tree, [{}])
        except _Return as done:
            return done.value
        except _Break:
            raise LuaError("break outside a loop") from None
        return None

    def block(self, statements, scopes):
        for node in statements:
            self.step(node[1])
            getattr(self, "s_" + node[0])(node, scopes)

    def inner(self, statements, scopes, names=None):
        self.block(statements, scopes + [dict(names or {})])

    # Why a list padded with nil: `local a, b = f()` takes as many values as there are names
    def values(self, expressions, scopes, count=None):
        out = []
        for i, expression in enumerate(expressions):
            if i == len(expressions) - 1 and expression[0] in ("call", "method"):
                out.extend(self.call(expression, scopes))
            else:
                out.append(self.value(expression, scopes))
        if count is None:
            return out
        return (out + [None] * count)[:count]

    def s_local(self, node, scopes):
        _, _, names, expressions = node
        for name, value in zip(names, self.values(expressions, scopes, len(names))):
            scopes[-1][name] = value

    def s_assign(self, node, scopes):
        _, line, targets, expressions = node
        for target, value in zip(targets, self.values(expressions, scopes, len(targets))):
            if target[0] == "index":
                table = self.value(target[1], scopes)
                if not isinstance(table, LuaTable):
                    raise LuaError(f"attempt to index a {type_name(table)} value", line)
                table.put(self.value(target[2], scopes), value)
                continue
            scope = next((s for s in reversed(scopes) if target[1] in s), None)
            if scope is None:
                raise LuaError(f"Script attempted to create global variable '{target[1]}'", line)
            scope[target[1]] = value

    def s_if(self, node, scopes):
        for condition, body in node[2]:
            if truthy(self.value(condition, scopes)):
                return self.inner(body, scopes)
        self.inner(node[3], scopes)

    def loop(self, body, scopes, names=None):
        """One turn of a loop; False when `break` ended it."""
        self.step(1)
        try:
            self.inner(body, scopes, names)
        except _Break:
            return False
        return True

    def s_while(self, node, scopes):
        while truthy(self.value(node[2], scopes)):
            if not self.loop(node[3], scopes):
                return

    def s_repeat(self, node, scopes):
        while True:
            self.step(node[1])
            frame = scopes + [{}]
            try:
                self.block(node[2], frame)
            except _Break:
                return
            if truthy(self.value(node[3], frame)):   # Why the body's scope: `until` sees its locals
                return

    def s_fornum(self, node, scopes):
        _, line, name, limits, body = node
        numbers = [to_number(self.value(e, scopes)) for e in limits]
        if None in numbers:
            raise LuaError("'for' initial value must be a number", line)
        i, stop, step = numbers[0], numbers[1], numbers[2] if len(numbers) == 3 else 1.0
        if step == 0:
            raise LuaError("'for' step is zero", line)
        while i <= stop if step > 0 else i >= stop:
            if not self.loop(body, scopes, {name: i}):
                return
            i += step

    def s_forin(self, node, scopes):
        _, line, names, expressions, body = node
        source = self.values(expressions, scopes)
        if not source or not isinstance(source[0], tuple):
            raise Unsupported("a for-in loop over anything but ipairs or pairs")
        kind, table = source[0]
        if kind == "ipairs":
            pairs = ((float(i + 1), v) for i, v in enumerate(table.array()))
        else:
            pairs = [(k[1] if isinstance(k, tuple) else k, v) for k, v in table.data.items()]
        for k, v in pairs:
            frame = dict(zip(names, (k, v)))
            if not self.loop(body, scopes, frame):
                return

    def s_do(self, node, scopes):
        self.inner(node[2], scopes)

    def s_return(self, node, scopes):
        values = self.values(node[2], scopes)
        raise _Return(values[0] if values else None)

    def s_break(self, node, scopes):
        raise _Break

    def s_do_call(self, node, scopes):
        self.call(node[2], scopes)

    def lookup(self, name, scopes, line):
        for scope in reversed(scopes):
            if name in scope:
                return scope[name]
        if name not in self.globals:
            raise LuaError(f"Script attempted to access nonexistent global variable '{name}'", line)
        return self.globals[name]

    def index(self, table, key, line):
        if isinstance(table, LuaTable):
            return table.get(key)
        raise LuaError(f"attempt to index a {type_name(table)} value", line)

    def call(self, node, scopes):
        self.step(node[-1])
        if node[0] == "method":
            _, target, name, arguments, line = node
            owner = self.value(target, scopes)
            if not isinstance(owner, str) or name not in _STRING:
                raise Unsupported(f"the method :{name}()")
            function, first = self.globals["string"].get(name), [owner]
        else:
            _, target, arguments, line = node
            function, first = self.value(target, scopes), []
        if not isinstance(function, Builtin):
            what = target[1] if target[0] == "var" else target[2][1] if target[0] == "index" and target[2][0] == "value" else "?"
            if function is None and what != "?":
                raise Unsupported(f"the function {what}")
            raise LuaError(f"attempt to call a {type_name(function)} value", line)
        try:
            return function.run(first + self.values(arguments, scopes))
        except LuaError as error:
            error.line = line
            raise

    def value(self, node, scopes):
        kind = node[0]
        if kind == "value":
            return node[1]
        if kind == "var":
            return self.lookup(node[1], scopes, node[2])
        if kind == "index":
            table = self.value(node[1], scopes)
            key = self.value(node[2], scopes)
            # Why named: `cjson.decode` or `string.gsub` must say what is missing, not "a nil value"
            found = self.index(table, key, node[3])
            if found is None and node[1][0] == "var" and node[1][1] in ("string", "math", "table", "redis"):
                raise Unsupported(f"{node[1][1]}.{to_string(key)}")
            return found
        if kind in ("call", "method"):
            out = self.call(node, scopes)
            return out[0] if out else None
        if kind == "first":
            return self.value(node[1], scopes)
        if kind == "table":
            table = LuaTable()
            for i, v in enumerate(self.values(node[1], scopes)):
                self.step(1)
                table.put(float(i + 1), v)
            for k, v in node[2]:
                table.put(self.value(k, scopes), self.value(v, scopes))
            return table
        if kind == "unary":
            return self.unary(node, scopes)
        return self.binary(node, scopes)

    def arithmetic(self, v, line):
        n = to_number(v)
        if n is None:
            raise LuaError(f"attempt to perform arithmetic on a {type_name(v)} value", line)
        return n

    def unary(self, node, scopes):
        _, op, operand, line = node
        v = self.value(operand, scopes)
        if op == "not":
            return not truthy(v)
        if op == "-":
            return -self.arithmetic(v, line)
        if isinstance(v, str):
            return float(len(v.encode("utf-8", "surrogateescape")))
        if isinstance(v, LuaTable):
            return float(v.length())
        raise LuaError(f"attempt to get length of a {type_name(v)} value", line)

    def binary(self, node, scopes):
        _, op, left, right, line = node
        self.step(line)
        a = self.value(left, scopes)
        if op == "and":
            return self.value(right, scopes) if truthy(a) else a
        if op == "or":
            return a if truthy(a) else self.value(right, scopes)
        b = self.value(right, scopes)
        if op in ("==", "~="):
            same = type_name(a) == type_name(b) and (a is b if isinstance(a, (LuaTable, Builtin)) else a == b)
            return same if op == "==" else not same
        if op in ("<", ">", "<=", ">="):
            if type_name(a) != type_name(b) or not isinstance(a, (float, str)):
                raise LuaError(f"attempt to compare {type_name(a)} with {type_name(b)}", line)
            return a < b if op == "<" else a > b if op == ">" else a <= b if op == "<=" else a >= b
        if op == "..":
            for v in (a, b):
                if not isinstance(v, (str, float)):
                    raise LuaError(f"attempt to concatenate a {type_name(v)} value", line)
            out = to_string(a) + to_string(b)
            if len(out) > MAX_STRING:
                raise LuaError("string too long", line)
            return out
        x, y = self.arithmetic(a, line), self.arithmetic(b, line)
        if op == "+":
            return x + y
        if op == "-":
            return x - y
        if op == "*":
            return x * y
        if op == "/":
            return x / y if y else math.nan if x == 0 else math.copysign(math.inf, x) * math.copysign(1, y)
        if op == "%":
            return math.nan if y == 0 else x - _whole(math.floor, x / y) * y
        try:
            return float(x ** y)
        except (OverflowError, ZeroDivisionError, TypeError):
            return math.inf
