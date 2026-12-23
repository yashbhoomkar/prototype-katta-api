"""boto3's Lambda client over the function parts: invoke (synchronous, Event and DryRun) and invoke_async. The
function's name is its part's name on the canvas.

Behaviour follows the AWS Lambda API Reference (Invoke), read 2026-12-23.
"""

import json

from ...clients.blob import StreamingBody
from .. import common as shared
from . import engine
from .errors import ClientError

_ARN = "arn:aws:lambda:us-east-1:000000000000:function:"
# Why: the service's payload limits for a synchronous and an asynchronous invoke (Lambda quotas)
_MAX_SYNC, _MAX_ASYNC = 6 * 1024 * 1024, 1024 * 1024
_DURABLE = "durable executions are not simulated"
_REFUSED = {name: _DURABLE for name in (
    "cancel_durable_execution_job checkpoint_durable_execution delete_durable_execution get_durable_execution "
    "get_durable_execution_history get_durable_execution_job get_durable_execution_state "
    "list_durable_execution_jobs list_durable_executions_by_function pause_durable_execution "
    "resume_durable_execution send_durable_execution_callback_failure send_durable_execution_callback_heartbeat "
    "send_durable_execution_callback_success stop_durable_execution stop_durable_executions_by_function").split()}
_REFUSED["invoke_with_response_stream"] = "response streaming is not simulated; use invoke"


def _error(code, message, status):
    return ClientError({"Error": {"Code": code, "Message": message},
                        "ResponseMetadata": {"HTTPStatusCode": status, "RetryAttempts": 0}}, "Lambda")


def _function(text):
    """The function name in a name, a partial ARN or an ARN, without its qualifier."""
    if ":function:" in text:
        text = text.split(":function:", 1)[1]
    return text.split(":", 1)[0]


def service(world):
    """The Lambda service of one world."""

    def holders(parts, name):
        return [(pname, name) for pname, _ in parts if pname == name]

    def fail(why, message):
        return _error("InvalidParameterValueException", message, 400)

    find, parts, call = shared.road(world, "aws", "function", "function", "function", holders, fail, lambda e: e,
                                    nothing="there is no Lambda function on the canvas")
    has_code, contained = world.has_code, world.contained

    def send(params, payload, asynchronous, dry=False):
        name = _function(params["FunctionName"])
        found = find(name)
        if found is None or not has_code(found[0]):
            raise _error("ResourceNotFoundException", f"Function not found: {_ARN}{name}", 404)
        if payload is None or payload in (b"", ""):
            payload = "{}"
        if hasattr(payload, "read"):
            payload = payload.read()
        try:
            text = bytes(payload).decode("utf-8") if isinstance(payload, (bytes, bytearray)) else payload
            json.loads(text)
        except (ValueError, UnicodeDecodeError) as err:
            raise _error("InvalidRequestContentException",
                         f"Could not parse request body into json: {err}", 400) from None
        limit = _MAX_ASYNC if asynchronous else _MAX_SYNC
        if len(text.encode("utf-8")) > limit:
            raise _error("RequestTooLargeException", f"Request must be smaller than {limit} bytes for the Invoke "
                         "operation", 413)
        if dry:
            return None
        reply = contained(lambda: call(found[0], "INVOKE_ASYNC" if asynchronous else "INVOKE", (text,)))
        if reply is False or (not asynchronous and reply["outcome"] == "unavailable"):
            raise _error("ServiceException", "The function could not be reached.", 500)
        return reply

    def invoke(client, params):
        how = params.get("InvocationType", "RequestResponse")
        if how not in ("RequestResponse", "Event", "DryRun"):
            raise _error("InvalidParameterValueException", f"InvocationType {how!r} is not one of RequestResponse, "
                         "Event, DryRun", 400)
        reply = send(params, params.get("Payload"), how == "Event", how == "DryRun")
        if how != "RequestResponse":
            status = 202 if how == "Event" else 204
            return {"StatusCode": status, "Payload": StreamingBody(b""),
                    "ResponseMetadata": {"HTTPStatusCode": status, "RetryAttempts": 0}}
        if reply["outcome"] == "throttled":
            raise _error("TooManyRequestsException", "Rate Exceeded.", 429)
        out = {"StatusCode": 200, "ExecutedVersion": "$LATEST"}
        body = reply["payload"]
        if reply["outcome"] != "ok":
            out["FunctionError"] = "Unhandled"
            body = json.dumps(reply["error"] or {"errorMessage": f"{reply['request_id']} Task timed out",
                                                 "errorType": "Sandbox.Timedout"})
        out["Payload"] = StreamingBody(body.encode("utf-8"))
        return out

    def invoke_async(client, params):
        send(params, params["InvokeArgs"], True)
        return {"Status": 202, "ResponseMetadata": {"HTTPStatusCode": 202, "RetryAttempts": 0}}

    return engine.Service("lambda", {"invoke": invoke, "invoke_async": invoke_async},
                          "in the function's settings on the canvas and its code file (.py)", refused=_REFUSED)
