"""The error classes the reader can catch: the names of `psycopg.errors` and `redis.exceptions`.

Why they exist: a reader's `except UniqueViolation:` or `except redis.ConnectionError` must work in the simulated
world exactly as it does against the real driver (plan section 5: "their errors are real too"). The class names and
the SQLSTATE codes are the contract (24-FORMATS.md sections 1.4 and 2.4); the messages follow the real ones.

Why this file imports nothing from the sandbox: `sandbox/rules.py` needs the list of public names, and the sandbox
needs this file; keeping it dependency-free avoids an import cycle.
"""

import builtins as _builtins


# ---- SQL: psycopg ------------------------------------------------------------------------------------------------

class Error(Exception):
    """psycopg.Error: the base of every database error. `sqlstate` is the five-character code, or None."""

    # Why a class attribute: every subclass names its SQLSTATE once, and `e.sqlstate` works on any instance.
    sqlstate = None


# Why the DB-API base classes: a reader's `except IntegrityError` or `except DatabaseError` must catch the specific errors below, as in psycopg.
class InterfaceError(Error):
    pass


# Why: the DB-API base of every error the server reports; a reader's `except DatabaseError` is the broad catch
class DatabaseError(Error):
    pass


# Why: bad value or arithmetic (out of range, too long, division by zero); `except DataError` catches those together
class DataError(DatabaseError):
    pass


# Why: constraint failures; `except IntegrityError` is how a reader handles a duplicate or a missing parent
class IntegrityError(DatabaseError):
    pass


# Why: mistakes in the statement itself (unknown table, syntax); never retry-able, unlike OperationalError
class ProgrammingError(DatabaseError):
    pass


# Why: the database is unreachable, slow or stopped; the class a retry loop is written against
class OperationalError(DatabaseError):
    pass


# Why: kept for DB-API completeness so `except InternalError` in copied code does not raise NameError
class InternalError(DatabaseError):
    pass


# Why: kept for DB-API completeness so `except NotSupportedError` in copied code does not raise NameError
class NotSupportedError(DatabaseError):
    pass


# Why one class per SQLSTATE: psycopg raises a class per code, and a reader's `except UniqueViolation` is the idiom for 'alias taken'.
class UniqueViolation(IntegrityError):
    sqlstate = "23505"


# Why: a NULL in a NOT NULL column or a primary key (a missing id or field)
class NotNullViolation(IntegrityError):
    sqlstate = "23502"


# Why: a CHECK constraint failed (clicks >= 0, a boolean column)
class CheckViolation(IntegrityError):
    sqlstate = "23514"


# Why: a reference to a row that does not exist, or a delete of a row still referenced
class ForeignKeyViolation(IntegrityError):
    sqlstate = "23503"


# Why these four: the 'no such name' and 'bad syntax' errors a typo in a handler produces.
class UndefinedTable(ProgrammingError):
    sqlstate = "42P01"


# Why: a column name that is not in the table, the typo a handler most often has
class UndefinedColumn(ProgrammingError):
    sqlstate = "42703"


# Why: a column name two joined tables both have, unqualified
class AmbiguousColumn(ProgrammingError):
    sqlstate = "42702"


# Why: a function the database does not have (SQLite-only or misspelled)
class UndefinedFunction(ProgrammingError):
    sqlstate = "42883"


# Why: a type clash, e.g. comparing incompatible types
class DatatypeMismatch(ProgrammingError):
    sqlstate = "42804"


# Why: the statement does not parse, or is refused as outside the subset (24-FORMATS.md 1.4)
class _PgSyntaxError(ProgrammingError):
    # Why a private name renamed below: the module must not shadow Python's own `SyntaxError` for the code in this
    # file, but psycopg's class is called `SyntaxError` and a reader's `except SyntaxError` after
    # `from katta import SyntaxError` must find it by that name.
    sqlstate = "42601"


_PgSyntaxError.__name__ = _PgSyntaxError.__qualname__ = "SyntaxError"


# Why these four: the value errors the type table of 24-FORMATS.md 1.2 adds checks for, and the division by zero
# PostgreSQL raises where SQLite quietly returns NULL (a reader's `total / count` bug must fail here as at work).
class DivisionByZero(DataError):
    sqlstate = "22012"


# Why: a VARCHAR(n) column given a longer value
class StringDataRightTruncation(DataError):
    sqlstate = "22001"


# Why: an integer outside the column's range (SMALLINT, INTEGER, BIGINT)
class NumericValueOutOfRange(DataError):
    sqlstate = "22003"


# Why: text that is not a valid uuid, json or integer for its column
class InvalidTextRepresentation(DataError):
    sqlstate = "22P02"


# Why kept though unused by default: the refusal error is one switch away (REFUSED_STATEMENT_ERROR in sql_statement.py).
class FeatureNotSupported(NotSupportedError):
    sqlstate = "0A000"


# Why the OperationalError family: a slow or stopped database, not a bad statement.
class QueryCanceled(OperationalError):
    sqlstate = "57014"


# Why: the server is shutting down: the error a stopped database gives to open connections
class AdminShutdown(OperationalError):
    sqlstate = "57P01"


# Why: a connection attempt that gave up waiting; a subclass of OperationalError like psycopg's
class ConnectionTimeout(OperationalError):
    pass


# ---- cache: redis-py ---------------------------------------------------------------------------------------------

# Why redis-py's tree: `except RedisError` catches everything the cache client raises, and each subclass name is what readers catch.
class RedisError(Exception):
    """redis.exceptions.RedisError: the base of every cache client error."""


class ResponseError(RedisError):
    """A server error reply; the text starts with the RESP error prefix when redis-py keeps it (WRONGTYPE)."""


# Why a ResponseError subclass: the server's OOM reply is an error reply; redis-py gives it its own class.
class OutOfMemoryError(ResponseError):
    pass


# Why they subclass the builtins too: redis-py's own classes do not, but a reader that writes plain
# `except ConnectionError:` or `except TimeoutError:` (the builtins) expects to catch a cache outage; being a
# subclass makes both spellings work.
class ConnectionError(RedisError, _builtins.ConnectionError):
    pass


# Why: a read or write that waited longer than the client's socket timeout (a slow cache)
class TimeoutError(RedisError, _builtins.TimeoutError):
    pass


class RedisDataError(RedisError):
    """redis.exceptions.DataError (the client refused an argument). Exported as `RedisDataError` because psycopg's
    `DataError` already owns that flat name; the class itself is called `DataError`, as in redis-py."""


RedisDataError.__name__ = RedisDataError.__qualname__ = "DataError"

# Why one table of the public names: `sandbox/rules.py` builds PUBLIC_NAMES from it and the katta facade copies the
# classes from it, so a class added here is importable and nothing else is.
PUBLIC_ERRORS = {cls.__name__ if cls is not RedisDataError else "RedisDataError": cls for cls in (
    Error, InterfaceError, DatabaseError, DataError, IntegrityError, ProgrammingError, OperationalError,
    InternalError, NotSupportedError, UniqueViolation, NotNullViolation, CheckViolation, ForeignKeyViolation,
    UndefinedTable, UndefinedColumn, AmbiguousColumn, UndefinedFunction, DatatypeMismatch, _PgSyntaxError,
    DivisionByZero, StringDataRightTruncation, NumericValueOutOfRange, InvalidTextRepresentation, FeatureNotSupported,
    QueryCanceled, AdminShutdown, ConnectionTimeout,
    RedisError, ResponseError, OutOfMemoryError, ConnectionError, TimeoutError, RedisDataError)}

# Why exported under these names for the rest of the runtime: the SQL simulator raises the psycopg syntax error
# without a name clash against Python's own.
SqlSyntaxError = _PgSyntaxError
