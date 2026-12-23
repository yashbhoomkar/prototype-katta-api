"""What the four messaging libraries share: the road to a part, the SDKs' errors for what a part raises, and the
reader's datetimes. Why its own file: blob and table share common.py; these differ only in which names a part holds
and which SDK's errors come out.
"""

import datetime as _dt

from ...errors import ClientError, EndpointConnectionError, ReadTimeoutError
from ...parts.queue import find_queues
from .. import common as shared
from . import errors

# Why here: the two Azure services the queue kind simulates; a client of one cannot talk to the other at work
_SERVICES = {"azure.service-bus": ("a Service Bus part", "ServiceBusClient"),
             "azure.queue-storage": ("a Queue Storage part", "QueueClient")}


# Why: the SDKs find a queue by the same names the generic client does
def queues(parts, name):
    """Who holds the queue `name`: as for the generic client, a queue's name or a part's when it has one queue."""
    return [(part.name, state.s.name) for part, state in find_queues(parts, name)]


holding = shared.holding


def road(world, kind, noun, generic, holders, translate, service=None):
    """(find, parts, call) of one client family: the shared road plus the refusal of the other Azure service."""

    # Why: a client of Queue Storage cannot talk to Service Bus at work, and the other way round
    def check(found, name):
        other = world.component_of(found[0])
        if service is not None and other in _SERVICES and other != service:
            words, client = _SERVICES[other]
            raise errors.HttpResponseError(f"{noun} {name!r} is in {found[0]}, {words}: use {client}")

    find, parts, call = shared.road(world, "azure", kind, noun, generic, holders,
                                    lambda why, message: errors.HttpResponseError(message), translate,
                                    catch=(ClientError, ReadTimeoutError, EndpointConnectionError), check=check)

    # Why the parameters last: these parts take keyword requests only
    def send(part, op, params):
        return call(part, op, (), params)

    return find, parts, send


# ---- the parts' errors as each SDK raises them ----------------------------------------------------------------------
# Why: a refused or timed out call carries no service code, and each SDK needs one
def _code(err):
    """(code, message) of a part's error; a refused connection has neither."""
    if isinstance(err, ReadTimeoutError):
        return "RequestTimeout", str(err)
    if isinstance(err, EndpointConnectionError):
        return "ServiceUnavailable", str(err)
    body = err.response["Error"]
    return body["Code"], body.get("Message", "")


# Why: copied code catches azure.core's classes, not botocore's
def storage(err):
    """Queue Storage: azure.core's errors, as Blob and Table raise them."""
    if isinstance(err, EndpointConnectionError):
        err = ClientError({"Error": {"Code": "ServiceUnavailable", "Message": str(err)},
                           "ResponseMetadata": {"HTTPStatusCode": 503}}, "Queue")
    return errors.translate(err)


# Why: an unreachable endpoint is a request error to this SDK, not a 503
def event_grid(err):
    """Event Grid: azure.core's errors; an unreachable endpoint never got the request."""
    if isinstance(err, EndpointConnectionError):
        return errors.ServiceRequestError(str(err))
    return errors.translate(err)


# Why a table per SDK: the part says what happened, the SDK decides which class that is
_SERVICE_BUS = {"MessageLockLost": errors.MessageLockLostError, "SessionLockLost": errors.SessionLockLostError,
                "SessionCannotBeLocked": errors.SessionCannotBeLockedError,
                "MessageNotFound": errors.MessageNotFoundError, "MessageSizeExceeded": errors.MessageSizeExceededError,
                "OperationTimeout": errors.OperationTimeoutError, "RequestTimeout": errors.OperationTimeoutError,
                "ServiceUnavailable": errors.ServiceBusConnectionError}


# Why: readers retry on MessageLockLostError and the like by class
def service_bus(err):
    code, message = _code(err)
    return _SERVICE_BUS.get(code, errors.ServiceBusError)(message)


_EVENT_HUBS = {"ResourceNotFound": errors.ConnectError, "InvalidPartition": errors.ConnectError, "ServiceUnavailable": errors.ConnectError,
               "RequestTimeout": errors.OperationTimeoutError, "EventDataSend": errors.EventDataSendError}


# Why: this SDK's errors are not AzureError, and code catches EventHubError
def event_hubs(err):
    code, message = _code(err)
    return _EVENT_HUBS.get(code, errors.EventHubError)(message)


# Why: the parts count epoch ms; code compares with the sandbox's datetime
def times(new_datetime):
    """epoch ms -> the reader's own timezone-aware datetime, None for none."""
    zero = new_datetime(1970, 1, 1, tzinfo=_dt.timezone.utc)
    return lambda ms: None if ms is None else zero + _dt.timedelta(milliseconds=ms)


# Why: the SDKs take a duration as a number or a timedelta
def seconds(value):
    """A duration given as seconds or as a timedelta, in ms; None stays None."""
    if value is None:
        return None
    return int((value.total_seconds() if isinstance(value, _dt.timedelta) else value) * 1000)


def plain(value, what):
    """A message property the services accept. Why refused: a dict or a list is not an AMQP property value."""
    if value is None or isinstance(value, (str, bytes, bool, int, float, _dt.datetime, _dt.timedelta)):
        return value
    raise TypeError(f"{what}: {type(value).__name__} is not a property value (text, bytes, a number, a bool or a time)")


class Closing:
    """close() and `with`, which every client of these SDKs has. Why nothing to close: nothing is connected."""

    __slots__ = ()

    # Why: copied code closes its clients
    def close(self):
        pass

    # Why: the quickstarts open clients in `with`
    def __enter__(self):
        return self

    # Why: leaving the block must flush and release as close() does
    def __exit__(self, *exc):
        self.close()


class WouldWaitForever(RuntimeError):
    """A receive that would not return at work. Why not an SDK error: `except ServiceBusError` must not hide it."""
