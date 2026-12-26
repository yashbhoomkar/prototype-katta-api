"""Value rules every cache command file shares: Redis' number parsing and formatting, sizes, index ranges, patterns.

Why its own file: the command files (cache_commands, cache_sets, cache_geo), the Lua runner and the part all need the
same rules, and they must not import each other in a circle.
"""

import re
from fractions import Fraction

from ..errors import ResponseError

WRONGTYPE = "WRONGTYPE Operation against a key holding the wrong kind of value"
NOT_INT = "value is not an integer or out of range"
NOT_FLOAT = "value is not a valid float"
INT64_MIN, INT64_MAX = -(2 ** 63), 2 ** 63 - 1
# Why: Redis accepts no spaces, no '+', no leading zeros as integers
_INT_TEXT = re.compile(r"^(0|-?[1-9][0-9]*)$")


def blen(text):
    """Bytes of a string; ASCII (the common case) needs no encoding. Why surrogateescape: a bitmap may hold any byte."""
    return len(text) if text.isascii() else len(text.encode("utf-8", "surrogateescape"))


def to_bytes(text):
    """The bytes Redis would hold for a stored string."""
    return text.encode("utf-8", "surrogateescape")


def from_bytes(data):
    """The stored form of raw bytes. Why not an error here: only reading them as text fails, as with redis-py."""
    return bytes(data).decode("utf-8", "surrogateescape")


# Why Redis' own integer rule: ' 5', '+5' and '05' are errors in Redis, and a reader's string-built numbers must fail the same way.
def to_int(text):
    if not isinstance(text, str) or not _INT_TEXT.match(text) or not (INT64_MIN <= int(text) <= INT64_MAX):
        raise ResponseError(NOT_INT)
    return int(text)


# Why NaN refused: Redis does, and a NaN score would break the sorted order.
def to_float(text, message=NOT_FLOAT):
    try:
        value = float(text)
    except (TypeError, ValueError):
        raise ResponseError(message) from None
    if value != value:
        raise ResponseError(message)
    return value


def score_bound(text):
    """`1.5`, `(1.5` (exclusive), `-inf`, `+inf` -> (number, is_open)."""
    text = str(text)
    open_ = text.startswith("(")
    # Why this message: Redis names both ends, not the one bad value
    return to_float(text[1:] if open_ else text, "min or max is not a float"), open_


def index_range(n, start, stop):
    """Redis index range (negatives count from the end, stop inclusive) as [a, b) or None when empty."""
    if start < 0:
        start = max(n + start, 0)
    if stop < 0:
        stop = n + stop
    if start > stop or start >= n or stop < 0:
        return None
    return start, min(stop, n - 1) + 1


def score_text(value):
    """A double as Redis writes it in a reply (%.17g)."""
    if value in (float("inf"), float("-inf")):
        return "inf" if value > 0 else "-inf"
    return "%.17g" % value


# ---- INCRBYFLOAT: Redis adds in C `long double` (64 bits of precision) and prints 17 decimals ------------------

def _round64(x):
    """The nearest x86 long double to the fraction `x`. Why: with Python's doubles 0.1 + 0.2 would read
    0.30000000000000004, while real Redis answers 0.3."""
    if x == 0:
        return x
    n, d = abs(x.numerator), x.denominator
    shift = 64 - (n.bit_length() - d.bit_length())
    while True:
        scaled = Fraction(n << shift, d) if shift >= 0 else Fraction(n, d << -shift)
        if scaled >= 2 ** 64:
            shift -= 1
        elif scaled < 2 ** 63:
            shift += 1
        else:
            break
    out = Fraction(round(scaled)) / Fraction(2) ** shift
    return -out if x < 0 else out


def add_long_double(old, amount):
    """`old + amount` (two texts) as Redis' INCRBYFLOAT formats it."""
    parts = []
    for text in (old, amount):
        value = to_float(text)
        if value in (float("inf"), float("-inf")) or text != text.strip():
            raise ResponseError("increment would produce NaN or Infinity" if value - value != 0 else NOT_FLOAT)
        try:
            exact = Fraction(text.replace("_", "x"))   # Why: Python reads "1_0", Redis does not
        except ValueError:
            exact = Fraction(value)
        parts.append(_round64(exact))
    total = _round64(parts[0] + parts[1])
    scaled = round(abs(total) * 10 ** 17)
    whole, frac = divmod(scaled, 10 ** 17)
    digits = f"{whole}.{frac:017d}".rstrip("0").rstrip(".")
    return "-" + digits if total < 0 and scaled else digits


def glob_regex(pattern):
    """A Redis MATCH pattern (*, ?, [abc], [^a], backslash) as a compiled regex. Why not fnmatch: it has other escapes."""
    out, i, n = [], 0, len(pattern)
    while i < n:
        c = pattern[i]
        i += 1
        if c == "*":
            out.append(".*")
        elif c == "?":
            out.append(".")
        elif c == "\\" and i < n:
            out.append(re.escape(pattern[i]))
            i += 1
        elif c == "[":
            end = pattern.find("]", i)
            body = pattern[i:end if end >= 0 else n]
            i = end + 1 if end >= 0 else n
            negate = body.startswith("^")
            body = body[1:] if negate else body
            # Why each character escaped but '-': a class may hold ']' or '\' which mean something else to Python
            inner = "".join(ch if ch == "-" else re.escape(ch) for ch in body)
            out.append(f"[{'^' if negate else ''}{inner}]" if inner else (".") if negate else "(?!)")
        else:
            out.append(re.escape(c))
    try:
        return re.compile("".join(out) + r"\Z", re.DOTALL)
    except re.error:
        return re.compile("(?!)")   # Why: a broken class such as [z-a] matches nothing in Redis, it is not an error
