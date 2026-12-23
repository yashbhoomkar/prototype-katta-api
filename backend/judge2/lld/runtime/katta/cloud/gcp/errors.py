"""google.api_core.exceptions for the reader, and the parts' errors turned into them.

Why the real tree and attributes (code, message, errors, details): code from the official docs catches `NotFound` or
`PreconditionFailed` and reads `e.code`, and must work unchanged. Read from google-api-core as installed with
google-cloud-storage 3.18.2 (2026-12-23).
"""

from ...errors import ReadTimeoutError


class GoogleAPIError(Exception):
    """The base of every Google client error."""


class GoogleAPICallError(GoogleAPIError):
    """A call the service answered with an error. `code` is the HTTP status, as in google.api_core."""

    code = None
    grpc_status_code = None

    # Why this signature: api_core's own, so a reader (or a test double of theirs) can raise one too
    def __init__(self, message, errors=(), details=(), response=None, error_info=None):
        super().__init__(message)
        self.message = message
        self._errors = list(errors)
        self._details = list(details)
        self.response = response
        self.reason = self.domain = self.metadata = None

    # Why: api_core exposes them as properties
    @property
    def errors(self):
        return list(self._errors)

    # Why: api_core exposes it as a read-only copy, and error handlers log it
    @property
    def details(self):
        return list(self._details)

    # Why: api_core prints "404 message", and readers log str(e)
    def __str__(self):
        return self.message if self.code is None else f"{self.code} {self.message}"


class RetryError(GoogleAPIError):
    """A retry deadline passed."""

    # Why: the SDK's fields
    def __init__(self, message, cause=None):
        super().__init__(message)
        self.message = message
        self.cause = cause

    # Why: readers log str(e)
    def __str__(self):
        return f"{self.message}, last exception: {self.cause}"


def _kind(name, base, code=None, doc=""):
    """One class of the tree. Why made in one line each: api_core's classes differ only in base and status."""
    body = {"__doc__": doc or name}
    if code is not None:
        body["code"] = code
    return type(name, (base,), body)


Redirection = _kind("Redirection", GoogleAPICallError)
MovedPermanently = _kind("MovedPermanently", Redirection, 301)
NotModified = _kind("NotModified", Redirection, 304, "What `if_generation_not_match` reads find.")
TemporaryRedirect = _kind("TemporaryRedirect", Redirection, 307)
ResumeIncomplete = _kind("ResumeIncomplete", Redirection, 308)
ClientError = _kind("ClientError", GoogleAPICallError)
BadRequest = _kind("BadRequest", ClientError, 400)
InvalidArgument = _kind("InvalidArgument", BadRequest)
FailedPrecondition = _kind("FailedPrecondition", BadRequest)
OutOfRange = _kind("OutOfRange", BadRequest)
Unauthorized = _kind("Unauthorized", ClientError, 401)
Unauthenticated = _kind("Unauthenticated", Unauthorized)
Forbidden = _kind("Forbidden", ClientError, 403)
PermissionDenied = _kind("PermissionDenied", Forbidden)
NotFound = _kind("NotFound", ClientError, 404)
MethodNotAllowed = _kind("MethodNotAllowed", ClientError, 405)
Conflict = _kind("Conflict", ClientError, 409)
AlreadyExists = _kind("AlreadyExists", Conflict)
Aborted = _kind("Aborted", Conflict)
LengthRequired = _kind("LengthRequired", ClientError, 411)
PreconditionFailed = _kind("PreconditionFailed", ClientError, 412)
RequestRangeNotSatisfiable = _kind("RequestRangeNotSatisfiable", ClientError, 416)
TooManyRequests = _kind("TooManyRequests", ClientError, 429)
ResourceExhausted = _kind("ResourceExhausted", TooManyRequests)
Cancelled = _kind("Cancelled", ClientError, 499)
ServerError = _kind("ServerError", GoogleAPICallError)
InternalServerError = _kind("InternalServerError", ServerError, 500)
Unknown = _kind("Unknown", InternalServerError)
DataLoss = _kind("DataLoss", InternalServerError)
MethodNotImplemented = _kind("MethodNotImplemented", ServerError, 501)
Unimplemented = MethodNotImplemented
BadGateway = _kind("BadGateway", ServerError, 502)
ServiceUnavailable = _kind("ServiceUnavailable", ServerError, 503)
GatewayTimeout = _kind("GatewayTimeout", ServerError, 504)
DeadlineExceeded = _kind("DeadlineExceeded", GatewayTimeout)

# Why listed: `from katta.gcp import exceptions` hands out exactly these
ALL = (GoogleAPIError, GoogleAPICallError, RetryError, Redirection, MovedPermanently, NotModified, TemporaryRedirect,
       ResumeIncomplete, ClientError, BadRequest, InvalidArgument, FailedPrecondition, OutOfRange, Unauthorized,
       Unauthenticated, Forbidden, PermissionDenied, NotFound, MethodNotAllowed, Conflict, AlreadyExists, Aborted,
       LengthRequired, PreconditionFailed, RequestRangeNotSatisfiable, TooManyRequests, ResourceExhausted, Cancelled,
       ServerError, InternalServerError, Unknown, DataLoss, MethodNotImplemented, BadGateway, ServiceUnavailable,
       GatewayTimeout, DeadlineExceeded)

# Why two tables: the JSON services (Storage) raise the HTTP status's class, the gRPC ones (Pub/Sub, Tasks, Scheduler,
# Eventarc) the status code's, which is the narrower class of the same status
_HTTP = {304: NotModified, 400: BadRequest, 401: Unauthorized, 403: Forbidden, 404: NotFound, 409: Conflict,
         412: PreconditionFailed, 416: RequestRangeNotSatisfiable, 429: TooManyRequests, 500: InternalServerError,
         503: ServiceUnavailable}
_GRPC = {400: InvalidArgument, 401: Unauthenticated, 403: PermissionDenied, 404: NotFound, 409: AlreadyExists,
         412: FailedPrecondition, 429: ResourceExhausted, 500: InternalServerError, 503: ServiceUnavailable}


def translate(err, grpc=False):
    """A part's error (botocore's shape, which the simulators speak) as the Google client would raise it."""
    if isinstance(err, ReadTimeoutError):
        return DeadlineExceeded(f"Deadline Exceeded ({err})")
    if not hasattr(err, "response"):
        return ServiceUnavailable(str(err))
    body = err.response["Error"]
    status = err.response["ResponseMetadata"]["HTTPStatusCode"]
    code, message = body.get("Code", ""), body.get("Message", "")
    # Why by name: the gRPC services tell these apart from a plain bad argument or a taken name
    named = {"FailedPrecondition": FailedPrecondition, "Aborted": Aborted, "Forbidden": Forbidden,
             "DeadlineExceeded": DeadlineExceeded}.get(code)
    cls = named or (_GRPC if grpc else _HTTP).get(status, GoogleAPICallError)
    return cls(message)
