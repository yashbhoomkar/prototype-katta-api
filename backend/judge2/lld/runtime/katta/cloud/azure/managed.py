"""What the clients of the managed services (secrets, models, realtime, notifications, monitoring and the rest) share:
their errors, the road to a part, the parts an address means and the replies that read as objects and as dicts.
"""

from ...errors import ApiException, ClientError, EndpointConnectionError, ReadTimeoutError
from .. import common as shared
from ..azure_wiring import label
from .errors import (HttpResponseError, ResourceNotFoundError, ServiceRequestError, ServiceResponseTimeoutError,
                     error)

# Why by code: the parts speak botocore's codes; Azure says the same with these statuses
_STATUS = {"ResourceNotFoundException": 404, "NotFoundException": 404, "ExecutionDoesNotExist": 404,
           "GoneException": 404, "ThrottlingException": 429, "Throttling": 429, "LimitExceededException": 429}


def translate(err):
    """A managed part's error (botocore's, or an ApiException) as an Azure SDK raises it."""
    if isinstance(err, ReadTimeoutError):
        return ServiceResponseTimeoutError(f"Read timed out. ({err})")
    if isinstance(err, EndpointConnectionError):
        return ServiceRequestError(f"Failed to establish a connection. ({err})")
    if isinstance(err, ApiException):
        status, code, message = err.status, "BadRequest", str(err.reason)
        if status == 503:
            return ServiceRequestError(f"Failed to establish a connection. ({message})")
        if status == 504:
            return ServiceResponseTimeoutError(f"Read timed out. ({message})")
    else:
        body = err.response["Error"]
        code, message = body["Code"], body.get("Message", "")
        status = _STATUS.get(code, err.response["ResponseMetadata"]["HTTPStatusCode"])
    return error(status, code, message)


def road(world, kind, noun, generic, holders):
    """(find, parts, call) of common.road for a kind of part, with azure-core's errors."""
    def fail(why, message):
        return error(400, "InvalidInput", message) if why == "duplicate" else HttpResponseError(message)

    return shared.road(world, "azure", kind, noun, generic, holders, fail, translate,
                       catch=(ClientError, ReadTimeoutError, EndpointConnectionError, ApiException),
                       nothing=f"there is no Azure {noun} part on the canvas")


def named_or_only(parts, name):
    """The part the address names; with one part of the kind on the canvas, any address means it. Why: a resource's
    host name is made up by Azure, and code reads it from its settings."""
    plain = str(label(name)).replace("-", "_")
    found = [(n, name) for n, _ in parts if n in (label(name), plain)]
    return found or ([(parts[0][0], name)] if len(parts) == 1 else [])


def pick(find, noun, address):
    """The part a client's address means, or the service's 404. Why at the call and not when the client is made: the
    real clients connect to nothing until then."""
    found = find(address)
    if found is None:
        raise error(404, "ResourceNotFound", f"there is no {noun} part for {label(address)!r} on the canvas",
                    ResourceNotFoundError)
    return found[0]


def connection_endpoint(conn_str):
    """The Endpoint of a connection string. Why: the client is made for that resource."""
    found = dict(p.split("=", 1) for p in str(conn_str).split(";") if "=" in p)
    endpoint = found.get("Endpoint") or found.get("endpoint")
    if not endpoint:
        raise ValueError("Invalid connection string: it needs Endpoint=...")
    return endpoint


def refuse(message):
    """What is not simulated, said in words. Why the SDK's base error: code that catches Azure errors still sees it."""
    raise HttpResponseError(message)


class Model(dict):
    """A reply read as `r["id"]`, `r.id` or nested the same. Why: the SDKs' models allow both."""

    # Why: attribute access of the SDK's models
    def __getattr__(self, key):
        try:
            return self[key]
        except KeyError:
            raise AttributeError(key) from None

    # Why: the SDK's models can be turned back into plain dicts
    def as_dict(self):
        return dict(self)
