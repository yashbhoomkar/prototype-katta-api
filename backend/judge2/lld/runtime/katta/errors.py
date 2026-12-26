"""The error classes the reader can catch: the names of psycopg, redis-py, botocore, pymongo, cassandra-driver,
opensearch-py and kafka-python.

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


# Why the classes below: each is the psycopg name of a SQLSTATE a reader's `except` can ask for
class SerializationFailure(OperationalError):
    """REPEATABLE READ or SERIALIZABLE met another transaction's change (Spanner: ABORTED)."""

    sqlstate = "40001"


class GroupingError(ProgrammingError):
    sqlstate = "42803"


class InvalidColumnReference(ProgrammingError):
    sqlstate = "42P10"


class CardinalityViolation(ProgrammingError):
    sqlstate = "21000"


class InvalidDatetimeFormat(DataError):
    sqlstate = "22007"


class DatetimeFieldOverflow(DataError):
    sqlstate = "22008"


class InvalidRowCountInLimitClause(DataError):
    sqlstate = "2201W"


class InvalidRowCountInResultOffsetClause(DataError):
    sqlstate = "2201X"


class ActiveSqlTransaction(InternalError):
    sqlstate = "25001"


class NoActiveSqlTransaction(InternalError):
    sqlstate = "25P01"


class InvalidSavepointSpecification(InternalError):
    sqlstate = "3B001"


# Why: a connection attempt that gave up waiting; a subclass of OperationalError like psycopg's
class ConnectionTimeout(OperationalError):
    pass


# Why: psycopg's class for a statement sent while the transaction is aborted by an earlier error (25P02)
class InFailedSqlTransaction(InternalError):
    sqlstate = "25P02"


# Why: psycopg's class for a write or a row lock asked of a read-only server, such as a standby (25006)
class ReadOnlySqlTransaction(InternalError):
    sqlstate = "25006"


# Why: two transactions that wait for each other's rows; the retry a reader writes catches this name
class DeadlockDetected(OperationalError):
    sqlstate = "40P01"


# Why: FOR UPDATE NOWAIT on a row another transaction holds
class LockNotAvailable(OperationalError):
    sqlstate = "55P03"


class Rollback(Exception):
    """psycopg.Rollback: raised inside `with db.transaction():` to roll it back without an error leaving the block.
    Why not a database Error: psycopg's is a plain control signal, so `except Error` must not catch it."""

    # Why a class default: a reader's subclass may not call `__init__`
    transaction = None

    def __init__(self, transaction=None):
        super().__init__()
        self.transaction = transaction


# ---- cache: redis-py ---------------------------------------------------------------------------------------------

# Why redis-py's tree: `except RedisError` catches everything the cache client raises, and each subclass name is what readers catch.
class RedisError(Exception):
    """redis.exceptions.RedisError: the base of every cache client error."""


class ResponseError(RedisError):
    """A server error reply; the text starts with the RESP error prefix when redis-py keeps it (WRONGTYPE)."""


# Why a ResponseError subclass: the server's OOM reply is an error reply; redis-py gives it its own class.
class OutOfMemoryError(ResponseError):
    pass


# Why redis-py's names: a reader catches `WatchError` to retry, and `NoScriptError` to load a script again
class WatchError(RedisError):
    """A watched key changed, so EXEC did nothing."""


class NoScriptError(ResponseError):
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

# ---- key-value store: botocore (24-FORMATS.md section 3.4) --------------------------------------------------------

class BotoCoreError(Exception):
    """botocore.exceptions.BotoCoreError: the base of the SDK's own (not service) errors, such as a read timeout."""


# Why its own class (not a ClientError): botocore raises it when the socket waits longer than `read_timeout`; the
# service never answered, so there is no error code. 24 section 3.4 names it for the timeout case.
class ReadTimeoutError(BotoCoreError):
    # Why endpoint_url: botocore's message names the URL the client was waiting on.
    def __init__(self, endpoint_url):
        super().__init__(f'Read timeout on endpoint URL: "{endpoint_url}"')
        self.endpoint_url = endpoint_url


# Why: botocore checks the reader's arguments before sending (an unknown or missing parameter, a wrong type); the
# message lists every problem, as the real one does.
class ParamValidationError(BotoCoreError):
    def __init__(self, report):
        super().__init__(f"Parameter validation failed:\n{report}")
        self.report = report


class ClientError(Exception):
    """botocore.exceptions.ClientError: every error DynamoDB answers with. The code is in `e.response["Error"]["Code"]`.

    Why the real constructor (error_response, operation_name): readers copy `e.response["Error"]["Code"] ==
    "ConditionalCheckFailedException"` from production code, and the message format is botocore's own.
    """

    # Why the HTTP status inside ResponseMetadata: botocore puts it there, and retry code reads it.
    def __init__(self, error_response, operation_name):
        err = error_response.get("Error", {})
        super().__init__(f"An error occurred ({err.get('Code', 'Unknown')}) when calling the {operation_name} "
                         f"operation: {err.get('Message', 'Unknown')}")
        self.response = error_response
        self.operation_name = operation_name


# Why modelled subclasses: botocore builds one ClientError subclass per error code the service models, so both
# `except ClientError` with a code check and `except table.meta.client.exceptions.ConditionalCheckFailedException`
# work. Only the codes the simulator raises are defined.
class ConditionalCheckFailedException(ClientError):
    pass


# Why: the modelled error for a table that does not exist (a `kv("name")` that matches no table on the canvas)
class ResourceNotFoundException(ClientError):
    pass


# ---- document database: pymongo and bson (24-FORMATS.md section 4.4) -----------------------------------------------

class PyMongoError(Exception):
    """pymongo.errors.PyMongoError: the base of every driver error, so `except PyMongoError` catches them all."""

    # Why: the labels a server puts on an error; "TransientTransactionError" says the whole transaction may be retried
    labels = ()

    def has_error_label(self, label):
        return label in self.labels


# Why: the base of "could not reach the server"; a retry loop is written against it
class ConnectionFailure(PyMongoError):
    pass


# Why: pymongo's "the operation may succeed if retried" class, parent of the two timeouts below
class AutoReconnect(ConnectionFailure):
    pass


# Why: a socket read that waited longer than socketTimeoutMS (a slow server)
class NetworkTimeout(AutoReconnect):
    pass


# Why: no server answered within serverSelectionTimeoutMS (a stopped server)
class ServerSelectionTimeoutError(AutoReconnect):
    pass


# Why: pymongo raises it for a wrong client set-up; here a `docs(name)` that names no collection or database
class ConfigurationError(PyMongoError):
    pass


# Why: pymongo raises it for a misuse of a cursor (an option set after it started returning documents)
class InvalidOperation(PyMongoError):
    pass


class OperationFailure(PyMongoError):
    """pymongo.errors.OperationFailure: the server refused the operation. `code` is the server's error number."""

    # Why code and details: readers check `e.code == 11000`, and `details` carries the server's whole reply.
    def __init__(self, error, code=None, details=None):
        super().__init__(error)
        self.code = code
        self.details = details if details is not None else {"ok": 0.0, "errmsg": error, "code": code}

    # Why a property: pymongo exposes the message as `e._message`/str(e) and the raw reply as `details`.
    @property
    def message(self):
        return self.args[0] if self.args else ""


# Why: a single write the server refused (a bad update operator), the parent of DuplicateKeyError
class WriteError(OperationFailure):
    pass


# Why its own class: `except DuplicateKeyError` is how a reader handles a taken name or a second claim (code 11000)
class DuplicateKeyError(WriteError):
    pass


# Why: insert_many reports its failures together, with the index of each failed document in `details`
class BulkWriteError(OperationFailure):
    pass


# Why: a query that ran past its max_time_ms (server code 50)
class ExecutionTimeout(OperationFailure):
    pass


class BSONError(Exception):
    """bson.errors.BSONError: the base of encoding errors, raised before anything reaches the server."""


# Why: a value BSON cannot hold (a date without a time, a Decimal, a set) fails in the driver, as here
class InvalidDocument(BSONError):
    pass


# Why: bson raises it for `ObjectId("not hex")`, the usual result of a bad id in a URL
class InvalidId(BSONError):
    pass


# Why a subclass of InvalidDocument: pymongo's DocumentTooLarge is one, so either catch works
class DocumentTooLarge(InvalidDocument):
    pass


# ---- wide-column database: cassandra-driver (24-FORMATS.md section 5.4) --------------------------------------------

class DriverException(Exception):
    """cassandra.DriverException: the base of the driver's errors."""


# Why the driver's tree: `except Timeout` catches both server timeouts, `except RequestValidationException` every bad query.
class RequestExecutionException(DriverException):
    pass


# Why: not enough replicas alive for the consistency level (kept for `except Unavailable` in copied code)
class Unavailable(RequestExecutionException):
    pass


# Why: the parent of ReadTimeout and WriteTimeout, so `except Timeout` catches a slow cluster either way
class Timeout(RequestExecutionException):
    pass


# Why: replicas did not answer a read within read_request_timeout (a slow cluster)
class ReadTimeout(Timeout):
    pass


# Why: replicas did not acknowledge a write within write_request_timeout (a slow cluster)
class WriteTimeout(Timeout):
    pass


# Why: the parent of the replica failures below, as in the driver
class CoordinationFailure(RequestExecutionException):
    pass


# Why kept: a replica failed a read; defined so copied `except ReadFailure` code does not raise NameError
class ReadFailure(CoordinationFailure):
    pass


# Why kept: a replica failed a write; same reason as ReadFailure
class WriteFailure(CoordinationFailure):
    pass


# Why: the parent of the "your query is wrong" errors, which are never worth a retry
class RequestValidationException(DriverException):
    pass


# Why: a query outside CQL or outside the subset, or a value of the wrong type for its column
class InvalidRequest(RequestValidationException):
    pass


# Why: CQL text the server cannot parse (the driver's cassandra.protocol.SyntaxException)
class SyntaxException(RequestValidationException):
    pass


# Why kept: the simulated cluster has no users, so it is never raised; defined for copied code
class Unauthorized(RequestValidationException):
    pass


# Why: the parent of AlreadyExists, as in the driver
class ConfigurationException(RequestValidationException):
    pass


# Why: a CREATE TABLE for a table the .cql file already made
class AlreadyExists(ConfigurationException):
    pass


# Why kept: the driver's own request timeout; the cluster's shorter timeouts fire first here, as in production
class OperationTimedOut(DriverException):
    pass


class NoHostAvailable(Exception):
    """cassandra.cluster.NoHostAvailable: no node could be reached. `errors` maps each host to its error."""

    # Why errors: the driver puts the per-host reason there, and readers log it.
    def __init__(self, message, errors):
        super().__init__(message, errors)
        self.errors = errors


# ---- object storage: botocore's S3 client (24-FORMATS.md section 6.4) -------------------------------------------

# Why modelled subclasses of ClientError: boto3's S3 client models these two codes, so `except s3.exceptions.NoSuchKey`
# and `except ClientError` with `e.response["Error"]["Code"] == "NoSuchKey"` both work, as at work. PreconditionFailed
# and ConditionalRequestConflict are not modelled by boto3 and stay plain ClientErrors.
class NoSuchKey(ClientError):
    pass


# Why: a `blob("name")` whose bucket no object-storage part declares answers this at its first call
class NoSuchBucket(ClientError):
    pass


# ---- queue and pub/sub: botocore's SQS and SNS clients (24-FORMATS.md sections 8.4 and 9.4) -----------------------

# Why its own class: botocore raises it when the endpoint refuses the connection (a killed queue or topic part); the
# service never answered, so there is no error code (24 8.4 "The queue part is down").
class EndpointConnectionError(BotoCoreError):
    # Why endpoint_url: botocore's message names the URL it could not reach.
    def __init__(self, endpoint_url):
        super().__init__(f'Could not connect to the endpoint URL: "{endpoint_url}"')
        self.endpoint_url = endpoint_url


# Why modelled subclasses of ClientError: boto3's SQS client models these codes, so `except sqs.exceptions.OverLimit`
# and `except ClientError` with a code check both work (24 8.4). Codes the SQS model leaves plain (InvalidParameterValue,
# MissingParameter, UnsupportedOperation) are raised as plain ClientErrors.
class QueueDoesNotExist(ClientError):
    pass


# Why: a receipt handle that this queue never issued (a typo, another queue's handle)
class ReceiptHandleIsInvalid(ClientError):
    pass


# Why: change_message_visibility on a message whose visibility already ran out
class MessageNotInflight(ClientError):
    pass


# Why: too many messages received and not deleted (the in-flight cap), on a short-poll receive
class OverLimit(ClientError):
    pass


# Why: a body with characters SQS does not accept (control characters other than tab, newline, return)
class InvalidMessageContents(ClientError):
    pass


# Why the SNS codes as modelled classes: boto3's SNS client models them (24 9.4), and readers catch them by name.
class NotFoundException(ClientError):
    pass


# Why: a publish SNS refuses (empty or too long message, FIFO parameters on a standard topic or missing on a FIFO one)
class InvalidParameterException(ClientError):
    pass


# Why: a message attribute SNS refuses (bad DataType, empty value)
class InvalidParameterValueException(ClientError):
    pass


# ---- event stream: kafka-python (24-FORMATS.md section 10.4) ------------------------------------------------------

class KafkaError(RuntimeError):
    """kafka.errors.KafkaError: the base of every client error. `retriable` says whether a retry may succeed.

    Why RuntimeError: kafka-python's base class derives from it, so `except RuntimeError` in copied code still works.
    """

    retriable = False
    invalid_metadata = False


# Why kept although kafka-python marks retriability with an attribute: 24 section 10.4 lists it from the source read,
# and code that catches it must find it; the retriable errors below derive from it.
class RetriableError(KafkaError):
    retriable = True


# Why: send(...).get() or a commit that did not finish in time, and a send to a topic whose metadata never came
class KafkaTimeoutError(RetriableError):
    pass


# Why: the broker could not be reached
class KafkaConnectionError(RetriableError):
    invalid_metadata = True


# Why: a commit after the group gave this member's partitions to another member (a rebalance)
class CommitFailedError(KafkaError):
    pass


# Why: a partition with no committed offset and an auto_offset_reset that is neither earliest nor latest
class NoOffsetForPartitionError(KafkaError):
    pass


# Why: a call the consumer's state does not allow (position or seek on a partition it is not assigned)
class IllegalStateError(KafkaError):
    pass


# Why: a consumer or producer setting the client refuses at construction
class KafkaConfigurationError(KafkaError):
    pass


# Why: a record bigger than the stream's limit; kafka-python raises it from send() before anything is sent
class MessageSizeTooLargeError(KafkaError):
    errno = 10


# Why: kafka-python raises it when no broker can be reached at all; here `stream(...)` with no event stream on the canvas
class NoBrokersAvailable(KafkaError):
    pass


# ---- search engine: opensearch-py (24-FORMATS.md section 7.4) ------------------------------------------------------

class OpenSearchException(Exception):
    """opensearchpy.exceptions.OpenSearchException: the base of every client error."""


# Why its own class: opensearch-py raises it at set-up for a client that cannot work; here `search("x")` with no search
# engine or index called x on the canvas, so the wiring mistake surfaces on the reader's own line.
class ImproperlyConfigured(Exception):
    pass


# Why: the body could not be turned into JSON (a set, an object); the client refuses it before sending, as the real one
class SerializationError(OpenSearchException):
    pass


class TransportError(OpenSearchException):
    """opensearchpy.exceptions.TransportError: an HTTP error answer. args are (status_code, error, info).

    Why the real three-argument shape and __str__: readers check `e.status_code == 404` and `e.error`, and log str(e),
    which opensearch-py builds from the status, the error type and the root cause's reason.
    """

    # Why properties over args: opensearch-py stores the three values in args and reads them back this way.
    @property
    def status_code(self):
        return self.args[0]

    @property
    def error(self):
        return self.args[1]

    @property
    def info(self):
        return self.args[2] if len(self.args) > 2 else None

    def __str__(self):
        cause = ""
        info = self.info
        if isinstance(info, dict) and isinstance(info.get("error"), dict):
            root = (info["error"].get("root_cause") or [{}])[0]
            cause = repr(root.get("reason")) if root.get("reason") is not None else ""
        return "%s(%s)" % (type(self).__name__, ", ".join(x for x in (str(self.status_code), repr(self.error), cause) if x))


class SearchConnectionError(TransportError):
    """opensearchpy.exceptions.ConnectionError: the cluster could not be reached (a killed search part).

    Why exported as `OpenSearchConnectionError`: the katta door is one namespace and `ConnectionError` is already
    redis-py's; the class still prints as ConnectionError, and `except TransportError` catches it as in opensearch-py.
    """

    # Why opensearch-py's own text: "ConnectionError(<reason>) caused by: <cause>".
    def __str__(self):
        return "ConnectionError(%s) caused by: %s" % (self.error, self.info)


SearchConnectionError.__name__ = SearchConnectionError.__qualname__ = "ConnectionError"


class SearchConnectionTimeout(SearchConnectionError):
    """opensearchpy.exceptions.ConnectionTimeout: no answer within the client's timeout (a slow search part).

    Why exported as `OpenSearchConnectionTimeout`: `ConnectionTimeout` is already psycopg's name at the katta door.
    """

    # Why opensearch-py's own text: "ConnectionTimeout caused by - <cause>".
    def __str__(self):
        return "ConnectionTimeout caused by - %s" % (self.info,)


SearchConnectionTimeout.__name__ = SearchConnectionTimeout.__qualname__ = "ConnectionTimeout"


# Why the three status classes: opensearch-py maps 404, 409 and 400 to them, and readers catch them by name.
class NotFoundError(TransportError):
    pass


# Why: 409, a version conflict or `op_type="create"` on an id that exists
class ConflictError(TransportError):
    pass


# Why: 400, a query or a document the engine refuses
class RequestError(TransportError):
    pass


# Why a table of export names: three classes print under a library's own name but are exported under another, because
# the katta door is one namespace shared by every library (psycopg, redis-py and opensearch-py share some names).
_EXPORTED_AS = {RedisDataError: "RedisDataError", SearchConnectionError: "OpenSearchConnectionError",
                SearchConnectionTimeout: "OpenSearchConnectionTimeout"}

# Why one table of the public names: `sandbox/rules.py` builds PUBLIC_NAMES from it and the katta facade copies the
# classes from it, so a class added here is importable and nothing else is.
PUBLIC_ERRORS = {_EXPORTED_AS.get(cls, cls.__name__): cls for cls in (
    Error, InterfaceError, DatabaseError, DataError, IntegrityError, ProgrammingError, OperationalError,
    InternalError, NotSupportedError, UniqueViolation, NotNullViolation, CheckViolation, ForeignKeyViolation,
    UndefinedTable, UndefinedColumn, AmbiguousColumn, UndefinedFunction, DatatypeMismatch, _PgSyntaxError,
    DivisionByZero, StringDataRightTruncation, NumericValueOutOfRange, InvalidTextRepresentation, FeatureNotSupported,
    QueryCanceled, AdminShutdown, ConnectionTimeout, InFailedSqlTransaction, DeadlockDetected, LockNotAvailable,
    ReadOnlySqlTransaction, Rollback,
    SerializationFailure, GroupingError, InvalidColumnReference, CardinalityViolation, InvalidDatetimeFormat,
    DatetimeFieldOverflow, InvalidRowCountInLimitClause, InvalidRowCountInResultOffsetClause, ActiveSqlTransaction,
    NoActiveSqlTransaction, InvalidSavepointSpecification,
    RedisError, ResponseError, OutOfMemoryError, ConnectionError, TimeoutError, RedisDataError, WatchError, NoScriptError,
    BotoCoreError, ReadTimeoutError, ParamValidationError, ClientError, ConditionalCheckFailedException, ResourceNotFoundException,
    PyMongoError, ConnectionFailure, AutoReconnect, NetworkTimeout, ServerSelectionTimeoutError, ConfigurationError,
    InvalidOperation, OperationFailure, WriteError, DuplicateKeyError, BulkWriteError, ExecutionTimeout, BSONError,
    InvalidDocument, InvalidId, DocumentTooLarge,
    DriverException, RequestExecutionException, Unavailable, Timeout, ReadTimeout, WriteTimeout, CoordinationFailure,
    ReadFailure, WriteFailure, RequestValidationException, InvalidRequest, SyntaxException, Unauthorized, ConfigurationException,
    AlreadyExists, OperationTimedOut, NoHostAvailable,
    NoSuchKey, NoSuchBucket,
    OpenSearchException, ImproperlyConfigured, SerializationError, TransportError, SearchConnectionError,
    SearchConnectionTimeout, NotFoundError, ConflictError, RequestError,
    EndpointConnectionError, QueueDoesNotExist, ReceiptHandleIsInvalid, MessageNotInflight, OverLimit,
    InvalidMessageContents, NotFoundException, InvalidParameterException, InvalidParameterValueException,
    KafkaError, RetriableError, KafkaTimeoutError, KafkaConnectionError, CommitFailedError, NoOffsetForPartitionError,
    IllegalStateError, KafkaConfigurationError, MessageSizeTooLargeError, NoBrokersAvailable)}

# Why exported under these names for the rest of the runtime: the SQL simulator raises the psycopg syntax error
# without a name clash against Python's own.
SqlSyntaxError = _PgSyntaxError


# ---- vector database: the pinecone client's names (L16b) ---------------------------------------------------------

class PineconeException(Exception):
    pass


class PineconeApiException(PineconeException):
    # Why status and reason: the two things the real exception carries
    def __init__(self, status=None, reason=None):
        super().__init__(f"({status}) {reason}")
        self.status = status
        self.reason = reason


# Why not named NotFoundException as in the library: the notification service already has that name here
class PineconeNotFoundException(PineconeApiException):
    pass


class ServiceException(PineconeApiException):
    pass


PUBLIC_ERRORS.update({c.__name__: c for c in (PineconeException, PineconeApiException,
                                              PineconeNotFoundException, ServiceException)})


# ---- time-series database: the influxdb client's name (L16b) -----------------------------------------------------

class ApiException(Exception):
    def __init__(self, status=None, reason=None):
        super().__init__(f"({status}) {reason}")
        self.status = status
        self.reason = reason


PUBLIC_ERRORS["ApiException"] = ApiException


# ---- graph database: the neo4j driver's names (L16b) -------------------------------------------------------------

class Neo4jError(Exception):
    # Why code and message: what the real exception carries
    def __init__(self, code=None, message=None):
        super().__init__(f"{{neo4j_code: {code}}} {{message: {message}}}")
        self.code = code
        self.message = message


# Why the driver's tree: reader code catches its ClientError for every mistake of its own. Why this class name: botocore
# has a ClientError too, so reader code imports this one as Neo4jClientError; its name still reads ClientError.
class Neo4jClientError(Neo4jError):
    pass


Neo4jClientError.__name__ = "ClientError"


class CypherSyntaxError(Neo4jClientError):
    pass


class CypherTypeError(Neo4jClientError):
    pass


class ConstraintError(Neo4jClientError):
    pass


class ServiceUnavailable(Exception):
    pass


PUBLIC_ERRORS.update({c.__name__: c for c in (Neo4jError, CypherSyntaxError, CypherTypeError,
                                             ConstraintError, ServiceUnavailable)})
PUBLIC_ERRORS["Neo4jClientError"] = Neo4jClientError


# ---- coordination service: the python-etcd3 client's names (L16b) ------------------------------------------------

class Etcd3Exception(Exception):
    pass


class ConnectionFailedError(Etcd3Exception):
    pass


class ConnectionTimeoutError(Etcd3Exception):
    pass


class WatchTimedOut(Etcd3Exception):
    pass


# Why one class for refused input: the library raises gRPC's own error there, which the reader cannot import
class InvalidArgumentError(Etcd3Exception):
    pass


# Why ours: the library goes on silently without a lock it did not get; here that is an error
class LockNotAcquiredError(Etcd3Exception):
    pass


PUBLIC_ERRORS.update({c.__name__: c for c in (Etcd3Exception, ConnectionFailedError, ConnectionTimeoutError,
                                              WatchTimedOut, InvalidArgumentError, LockNotAcquiredError)})
