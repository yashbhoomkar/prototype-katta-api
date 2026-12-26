"""What a function part hands the reader's handler and what it makes of the answer (24-FORMATS.md sections 12.2 to
12.4, Decisions part B 11 and 12): the Lambda event shapes, the `context` object, and the HTTP response check.

Why apart from function.py: these are pure conversions (no environments, no clock moves, no counters), so the part's
file stays about running and scheduling, and each shape can be read next to the page it copies.
"""

import base64
import binascii
import json
import time as _time
from urllib.parse import urlencode as _urlencode

from .http_types import BODYLESS, Response

# Why a fixed region and account: the event shapes carry ARNs and a region, readers sometimes log or split them, and the
# queue and pub/sub parts already use this region and this not-real account (queue.py, pubsub.py), so the ARNs agree.
REGION = "us-east-1"
ACCOUNT_ID = "000000000000"
QUEUE_ARN_PREFIX = f"arn:aws:sqs:{REGION}:{ACCOUNT_ID}:"
# Why a fixed api id: the HTTP event's requestContext names the API that called; a function URL or gateway has one id,
# and a constant keeps traces identical between runs.
API_ID = "katta00001"
# Why HTTP/1.1: the protocol the front parts speak (24 section 14); the v2 event reports it in requestContext.http.
PROTOCOL = "HTTP/1.1"
# Why our own month names: strftime's %b follows the C locale, and the trace must not depend on the host's locale.
_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
# Why these keys only: the response fields of the HTTP API payload v2.0 that the subset keeps (24 12.2); `cookies`
# and `multiValueHeaders` are left out (the server subset refuses cookies; the older format is skipped).
_RESPONSE_KEYS = frozenset({"statusCode", "headers", "body", "isBase64Encoded"})


class LambdaContext:
    """The handler's `context`: the request id, the time left and the facts of the function (Decision 11)."""

    __slots__ = ("aws_request_id", "_clock", "_deadline_ms", "function_name")
    # Why fixed: the judge has one version, one log stream and no memory setting; 128 MB is Lambda's default
    function_version, memory_limit_in_mb, log_stream_name = "$LATEST", "128", "katta"

    # Why the clock and a deadline (not a number): the remaining time must shrink as nested calls move the clock.
    def __init__(self, request_id, clock, deadline_ms, function_name="function"):
        self.aws_request_id = request_id
        self._clock = clock
        self._deadline_ms = deadline_ms
        self.function_name = function_name

    # Why: code logs these or builds its own ARN from them
    @property
    def invoked_function_arn(self):
        return f"arn:aws:lambda:us-east-1:000000000000:function:{self.function_name}"

    @property
    def log_group_name(self):
        return f"/aws/lambda/{self.function_name}"

    # Why never negative: Lambda's value bottoms out at 0 when the run is past its deadline.
    def get_remaining_time_in_millis(self):
        return max(0, self._deadline_ms - self._clock.now_ms)

    # Why: readable in traces and test failures
    def __repr__(self):
        return f"<LambdaContext aws_request_id={self.aws_request_id!r}>"


def _clf_time(epoch_ms):
    """API Gateway's requestContext.time, e.g. "21/Dec/2026:10:00:00 +0000". Why gmtime: a pure function of the
    simulated epoch, never the wall clock."""
    t = _time.gmtime(epoch_ms // 1000)
    return f"{t.tm_mday:02d}/{_MONTHS[t.tm_mon - 1]}/{t.tm_year}:{t.tm_hour:02d}:{t.tm_min:02d}:{t.tm_sec:02d} +0000"


def iso_time(epoch_ms):
    """SNS's Timestamp, e.g. "2026-01-01T00:00:00.000Z". Why milliseconds: SNS writes three fraction digits."""
    t = _time.gmtime(epoch_ms // 1000)
    return (f"{t.tm_year:04d}-{t.tm_mon:02d}-{t.tm_mday:02d}T{t.tm_hour:02d}:{t.tm_min:02d}:{t.tm_sec:02d}."
            f"{epoch_ms % 1000:03d}Z")


def _source_ip(req):
    """The caller's address as API Gateway reports it. Why the first X-Forwarded-For entry: behind a front part the
    TCP peer is that part (front.FORWARDER_IP), but the gateway reports the end client (Decision C8)."""
    xff = req.headers.get("x-forwarded-for")
    if xff:
        return xff.split(",")[0].strip()
    return req.client.host


def http_event(req, request_id, epoch_ms, route_key="$default"):
    """The HTTP API payload v2.0 event for one HttpRequest (24 12.2, [S161]).

    Why `$default` as the route key: a function URL and a gateway's catch-all route both send it; a gateway that
    matched a named route may pass its own key ("GET /links").
    Why keys are left out when empty (queryStringParameters, body, cookies): HTTP API omits them then (seen in AWS's
    examples; unverified as a rule), and 24 12.3's sample code guards with `event.get(...) or {}` for that reason.
    Why the invocation's request id as requestContext.requestId: one seeded id per run correlates the trace with the
    reader's logs; a real gateway has an id of its own in another format (unverified), which nothing here needs.
    """
    headers = req.headers.to_dict()   # already lowercase, as v2 sends them
    cookie = headers.pop("cookie", None)
    event = {
        "version": "2.0",
        "routeKey": route_key,
        "rawPath": req.path,
        "rawQueryString": _urlencode(req.query_params),
        "headers": headers,
    }
    if cookie:
        # Why split out: v2 moves the Cookie header into a `cookies` list and drops it from headers [S161].
        event["cookies"] = [c.strip() for c in cookie.split(";") if c.strip()]
    if req.query_params:
        event["queryStringParameters"] = dict(req.query_params)
    if req.path_params:
        event["pathParameters"] = dict(req.path_params)
    event["requestContext"] = {
        "accountId": ACCOUNT_ID,
        "apiId": API_ID,
        "domainName": f"{API_ID}.execute-api.{REGION}.amazonaws.com",
        "domainPrefix": API_ID,
        "http": {"method": req.method, "path": req.path, "protocol": PROTOCOL, "sourceIp": _source_ip(req),
                 "userAgent": headers.get("user-agent", "")},
        "requestId": request_id,
        "routeKey": route_key,
        "stage": "$default",
        "time": _clf_time(epoch_ms),
        "timeEpoch": epoch_ms,
    }
    if req.body:
        try:
            event["body"], event["isBase64Encoded"] = req.body.decode("utf-8"), False
        except UnicodeDecodeError:
            # Why base64 only for bytes that are not text (unverified): API Gateway decides by content type; text
            # bodies are what the subset's endpoints send, so only a binary body is encoded.
            event["body"], event["isBase64Encoded"] = base64.b64encode(req.body).decode("ascii"), True
    else:
        event["isBase64Encoded"] = False
    return event


def queue_event(queue_name, messages):
    """The SQS trigger's `{"Records": [...]}` from the messages a receive returned (24 12.2, [S159]).

    Why the receive's own dicts as input: the world takes them with the queue's public ReceiveMessage, so the record's
    ids and receipt handle are the ones a delete must name. `messageAttributes` and `attributes` hold what the receive
    reported: only a katta.aws function's receive asks for more than ApproximateReceiveCount.
    """
    arn = QUEUE_ARN_PREFIX + queue_name
    return {"Records": [{
        "messageId": m["MessageId"],
        "receiptHandle": m["ReceiptHandle"],
        "body": m["Body"],
        "attributes": dict(m.get("Attributes") or {}),
        "messageAttributes": {k: _sqs_attribute(v) for k, v in (m.get("MessageAttributes") or {}).items()},
        **({"md5OfMessageAttributes": m["MD5OfMessageAttributes"]} if "MD5OfMessageAttributes" in m else {}),
        "md5OfBody": m["MD5OfBody"],
        "eventSource": "aws:sqs",
        "eventSourceARN": arn,
        "awsRegion": REGION,
    } for m in messages]}


def _sqs_attribute(attr):
    """One messageAttributes entry as Lambda's SQS event writes it (lower camel). Why base64: the event is JSON."""
    if "BinaryValue" in attr:
        return {"binaryValue": base64.b64encode(attr["BinaryValue"]).decode("ascii"), "dataType": attr["DataType"]}
    return {"stringValue": attr["StringValue"], "dataType": attr["DataType"]}


def push_event(delivery):
    """The pub/sub push trigger's event from one pubsub `take_push_deliveries()` item.

    Decided by Claude, owner to confirm: the SNS shape `{"Records": [{"EventSource": "aws:sns", "Sns": {...}}]}` with
    `Message` holding the published text unchanged. Why not the raw body as the event: a Lambda event is a JSON object
    and Lambda's SNS trigger always wraps (raw message delivery is an SQS and HTTP subscription option, unverified for
    Lambda); Decision 6's "raw body" is kept where it matters, since `Message` is exactly what was published with no
    JSON envelope inside it, and the handler reads `event["Records"]` as it does for a queue.
    """
    # Why the message alone: EventBridge hands its target the event itself, which is what was put on the bus
    if delivery.get("eventbridge"):
        return json.loads(delivery["message"])
    attrs = {k: _sns_attribute(v) for k, v in (delivery.get("attributes") or {}).items()}
    return {"Records": [{
        "EventSource": "aws:sns",
        "EventVersion": "1.0",
        "Sns": {
            "Type": "Notification",
            "MessageId": delivery["message_id"],
            "TopicArn": delivery["topic_arn"],
            "Subject": delivery.get("subject"),
            "Message": delivery["message"],
            "Timestamp": iso_time(delivery["timestamp_ms"]),
            "MessageAttributes": attrs,
        },
    }]}


def failed_items(value, ids):
    """The ids a handler's `batchItemFailures` names. Why the whole batch for a malformed answer: Lambda treats an
    empty or unknown itemIdentifier, or a list of the wrong shape, as a complete failure (docs.aws.amazon.com/lambda,
    services-sqs-errorhandling and services-kinesis-batchfailurereporting)."""
    if not isinstance(value, dict) or not value.get("batchItemFailures"):
        return []
    listed, known = value["batchItemFailures"], set(ids)
    if not isinstance(listed, list) or \
            any(not isinstance(i, dict) or i.get("itemIdentifier") not in known for i in listed):
        return list(ids)
    return [i["itemIdentifier"] for i in listed]


def _sns_attribute(attr):
    """One MessageAttributes entry as SNS's Lambda event writes it: {"Type", "Value"}. Why base64 for Binary types:
    the event is JSON, so SNS sends a binary value as the base64 of its bytes; String and Number keep their text."""
    dtype = attr.get("DataType", "String")
    if dtype.startswith("Binary"):
        raw = attr.get("BinaryValue")
        # Why text is encoded first: a reader may pass a str where boto3 expects bytes; its UTF-8 bytes are what goes out.
        raw = raw.encode("utf-8") if isinstance(raw, str) else bytes(raw)
        return {"Type": dtype, "Value": base64.b64encode(raw).decode("ascii")}
    return {"Type": dtype, "Value": attr.get("StringValue")}


def error_body(exc):
    """Lambda's function-error JSON (24 12.4). Field names `errorMessage` and `errorType` are unverified (the page that
    lists them returned nothing usable); `stackTrace` is left out so the caller never sees the reader's internals."""
    # Why the record first (L6): the loader wraps the reader's error (a limit included) in a ReaderError whose record
    # keeps the reader's own error type, which Lambda reports as errorType.
    record = getattr(exc, "record", None)
    if record is not None:
        return {"errorMessage": str(record.get("message", "")), "errorType": record.get("kind", type(exc).__name__)}
    return {"errorMessage": str(exc), "errorType": type(exc).__name__}


def to_http_response(value):
    """(Response, None) for a well-formed proxy-integration answer, or (None, reason) for a malformed one (-> 502).

    Strict but simple (Decision 12): a dict whose `statusCode` is an int from 100 to 599; `headers` a dict of text (a
    number or bool is written as text, as API Gateway does, unverified); `body` text; `isBase64Encoded` a bool with a
    body that decodes. Decided by Claude, owner to confirm: anything else is malformed, including a dict without
    `statusCode`, a plain string or a list. Real HTTP API v2 is said to wrap such a return as a 200 JSON response
    (unverified); the judge refuses it because Decision 12 asks for the explicit shape and a silent 200 would hide a
    forgotten statusCode. An unknown key is malformed too, so a typo such as `header` is caught (unverified: the
    platform may ignore unknown keys).
    """
    if not isinstance(value, dict):
        return None, f"the handler returned {type(value).__name__}, not a dict with statusCode"
    unknown = sorted(str(k) for k in value if k not in _RESPONSE_KEYS)
    if unknown:
        return None, f"unknown response key {unknown[0]!r}; known: {', '.join(sorted(_RESPONSE_KEYS))}"
    status = value.get("statusCode")
    if type(status) is not int or not 100 <= status <= 599:
        return None, f"statusCode must be an int from 100 to 599, got {status!r}"
    headers = value.get("headers")
    if headers is None:
        headers = {}
    if not isinstance(headers, dict) or not all(isinstance(k, str) for k in headers):
        return None, "headers must be a dict with text names"
    out_headers = {}
    for k, v in headers.items():
        if type(v) is bool:
            out_headers[k] = "true" if v else "false"
        elif isinstance(v, (str, int, float)):
            out_headers[k] = str(v)
        else:
            return None, f"header {k!r} must be text, got {type(v).__name__}"
    body = value.get("body")
    if body is not None and not isinstance(body, str):
        return None, f"body must be a string (json.dumps a dict first), got {type(body).__name__}"
    b64 = value.get("isBase64Encoded", False)
    if type(b64) is not bool:
        return None, f"isBase64Encoded must be true or false, got {b64!r}"
    raw = b""
    if body:
        if b64:
            try:
                raw = base64.b64decode(body, validate=True)
            except (binascii.Error, ValueError):
                return None, "isBase64Encoded is true but body is not valid base64"
        else:
            raw = body.encode("utf-8")
    # Why the body is dropped for 204 and 304: those statuses carry none on the wire (http_types.BODYLESS).
    return Response(None if status in BODYLESS else raw, status, out_headers), None
