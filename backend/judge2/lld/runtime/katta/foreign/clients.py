"""What a compiled program may ask of a part, and how each question becomes the call our Python clients make.

Why the same calls and not a second way in: `world.call_part` is where latency, faults, transactions, the meter, the
trace and the race runner live, so a C++ design meets exactly the world a Python one meets.
Why every argument is checked here: a program is a stranger's; it can send any text through its door.
"""

import datetime
import decimal
import functools
import re
import uuid

from ..errors import ProgrammingError

# Why: what a client's name in the program means on the canvas, for "there is no ... called" and the arrow check
KINDS = {"sql": ("sql-database", "SQL database")}

# Strings, quoted names, comments and dollar-quoted text are passed over; what is left of `$1` is a value's place.
_SQL = re.compile(r"""'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|/\*.*?\*/|\$(?P<number>\d+)|(?P<tag>\$[A-Za-z_]*\$).*?(?P=tag)|%""",
                  re.DOTALL)


def plain(value):
    """A part's answer as JSON values. Why only these: they are what our stores answer with; anything else would be a
    mistake of ours, and json.dumps then says so."""
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, (list, tuple, set, frozenset)):
        return [plain(v) for v in value]
    if isinstance(value, dict):
        return {str(k): plain(v) for k, v in value.items()}
    if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, decimal.Decimal):
        return float(value)
    if isinstance(value, uuid.UUID):
        return str(value)
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value).hex()
    return value


@functools.lru_cache(maxsize=256)
def translate_sql(text):
    """A statement with PostgreSQL's `$1` as (text with `%s`, the numbers in the order they stand).

    Why translated: our SQL part reads psycopg's placeholders. Why `%` is doubled, inside strings too: psycopg reads it
    as the start of a placeholder wherever it stands, and PostgreSQL's own form does not.
    """
    order = []

    def one(found):
        if found["number"] is None:
            return found[0].replace("%", "%%")
        order.append(int(found["number"]))
        return "%s"
    out = _SQL.sub(one, text)
    return (out, tuple(order)) if order else (text, ())


def _sql_execute(call, args):
    text, values = args
    if not isinstance(text, str) or not isinstance(values, list):
        raise TypeError("a statement is text and a list of values")
    sent, order = translate_sql(text)
    needed = max(order, default=0)
    # Why both ways: PostgreSQL refuses a value too few and a value the statement never uses
    if needed != len(values) or len(set(order)) != needed:
        raise ProgrammingError(f"the statement uses {f'$1 to ${needed}' if needed else 'no $1'} but was given {len(values)} value{'s' if len(values) != 1 else ''}")
    reply = call("execute", (sent, tuple(values[n - 1] for n in order) if order else None))
    return {"columns": reply["columns"], "rows": reply["rows"], "rowcount": reply["rowcount"]}


# Why the depth is checked: a forged number would end a transaction the program never opened
def _sql_exit(call, args):
    token, keep = args
    if type(token) is not int or token < 0 or type(keep) is not bool:
        raise TypeError("a transaction is ended with its number and whether to keep it")
    return call("exit", (token, keep))


# client -> operation -> what it does with `call(op, args)`, the part's door, and the program's arguments
CALLS = {
    "sql": {
        "execute": _sql_execute,
        "enter": lambda call, args: call("enter", ()),
        "exit": _sql_exit,
    },
}
