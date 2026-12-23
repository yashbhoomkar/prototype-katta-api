"""azure.core.exceptions for the reader, and the parts' errors turned into them.

Why the real tree and attributes (status_code, error_code, message, reason, response): code from the official docs
catches `ResourceExistsError` or reads `e.status_code`, and must work unchanged. Which class a status becomes follows
azure-storage-blob's process_storage_error and azure-data-tables' _decode_error (12.31.1 and 12.7.0, read 2026-12-23).
"""

from ...errors import ReadTimeoutError

# Why HTTP's own phrases: the SDK's `reason` is the response's status line.
_REASONS = {304: "Not Modified", 400: "Bad Request", 401: "Unauthorized", 404: "Not Found", 409: "Conflict",
            412: "Precondition Failed", 413: "Payload Too Large", 416: "Range Not Satisfiable",
            429: "Too Many Requests", 503: "Service Unavailable"}


class HttpResponse:
    """The part of the SDK's response object that error handling reads (`e.response.status_code`, headers)."""

    __slots__ = ("status_code", "reason", "headers")

    # Why the error code header: code copied from work reads `x-ms-error-code` from it.
    def __init__(self, status_code, error_code=None):
        self.status_code = status_code
        self.reason = _REASONS.get(status_code, "")
        self.headers = {} if error_code is None else {"x-ms-error-code": error_code}


class AzureError(Exception):
    """azure.core.exceptions.AzureError: the base of every SDK error, so `except AzureError` is the broad catch."""

    # Why `message`: the SDK's errors carry their text as an attribute too
    def __init__(self, message=None, *args, **kwargs):
        super().__init__(message, *args)
        self.message = str(message)

    # Why the message only: the SDK prints the text, not the argument tuple
    def __str__(self):
        return self.message


class HttpResponseError(AzureError):
    """The service answered with an error status."""

    # Why this signature: azure-core's own, so a reader (or a test double of theirs) can raise one too
    def __init__(self, message=None, response=None, **kwargs):
        super().__init__(message)
        self.response = response
        self.status_code = None if response is None else response.status_code
        self.reason = None if response is None else response.reason
        self.error_code = kwargs.get("error_code")


class ResourceExistsError(HttpResponseError):
    """409: what was to be created is already there (or is leased, or holds snapshots)."""


class ResourceNotFoundError(HttpResponseError):
    """404: no such blob, container, entity or table."""


class ResourceModifiedError(HttpResponseError):
    """412: an ETag or date condition did not hold; somebody else wrote first."""


class ResourceNotModifiedError(HttpResponseError):
    """304: an `IfModified` read found the same version."""


class ClientAuthenticationError(HttpResponseError):
    """401: kept so `except ClientAuthenticationError` in copied code resolves; nothing here refuses a credential."""


class ServiceRequestError(AzureError):
    """The request never reached the service."""


class ServiceResponseError(AzureError):
    """The request went out and no usable answer came back."""


class ServiceRequestTimeoutError(ServiceRequestError):
    """Connecting took too long."""


class ServiceResponseTimeoutError(ServiceResponseError):
    """The answer took too long: what a slow part gives."""


# Why the status decides first: azure's generated clients map 304, 404 and 409 to these whatever the error code is.
_BY_STATUS = {304: ResourceNotModifiedError, 404: ResourceNotFoundError, 409: ResourceExistsError}
# Why apart from the status: of the 412s only the version conditions are "modified"; lease and position ones are plain.
_MODIFIED = frozenset({"ConditionNotMet", "UpdateConditionNotSatisfied"})


def error(status, code, message, cls=None):
    """One SDK error as the service would cause it. Why the code inside the message: the SDK appends it, and readers
    log `str(e)`."""
    cls = cls or _BY_STATUS.get(status) or (ResourceModifiedError if code in _MODIFIED else HttpResponseError)
    err = cls(f"{message}\nErrorCode:{code}", HttpResponse(status, code))
    err.error_code = code
    return err


def translate(err):
    """A part's error (botocore's shape, which the simulators speak) as the Azure SDK would raise it."""
    if isinstance(err, ReadTimeoutError):
        return ServiceResponseTimeoutError(f"Read timed out. ({err})")
    body = err.response["Error"]
    status = err.response["ResponseMetadata"]["HTTPStatusCode"]
    code, message = body["Code"], body.get("Message", "")
    if code == "ServiceUnavailable":
        # Why renamed: a storage account that cannot serve (down, throttled) answers 503 ServerBusy
        code, message = "ServerBusy", "The server is busy."
    return error(status, code, message)
