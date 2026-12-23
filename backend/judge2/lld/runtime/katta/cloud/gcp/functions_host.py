"""The Cloud Run functions host: a function part whose file marks a function with `functions_framework` is run here.

What it does: at build it picks the entry point, at run time it hands the function the request or event it would get at
work (an HTTP request, a Pub/Sub or Eventarc CloudEvent, a Pub/Sub push body, a Cloud Scheduler call). The part's own
simulator (parts/function.py) does the environments, cold starts, timeout, concurrency, errors and counters, so it
costs and fails as any function does.

Rules from cloud.google.com/run/docs/write-functions and /eventarc/docs (event formats), read 2026-12-23.
"""

import base64
import json

from ...parts.base import PartConfigError
from ...parts.function import THROTTLE_RETRY_AFTER_S
from ...parts.http_types import Headers, Response, error_response
from . import common, functions as api

_PUBLISHED = "google.cloud.pubsub.topic.v1.messagePublished"


class Host:
    """One world's host: asked once for every function part, after any other cloud's host."""

    # Why: one per world: the events and times every app of it uses, and the host asked before this one
    def __init__(self, world, event_class, when, previous):
        self.world, self.event_class, self.when, self.previous = world, event_class, when, previous

    def attach(self, part, loader, instance):
        """Take over `part` when its file marks a function; False leaves it to the others."""
        entries = {name: value for name, value in instance.module.__dict__.items()
                   if callable(value) and getattr(value, api.ENTRY, None) is not None
                   and getattr(value, "__name__", None) == name}
        if not entries or self.world.provider_of(part.name) not in (None, "gcp"):
            return self.previous is not None and self.previous.attach(part, loader, instance)
        if len(entries) == 1:
            name = next(iter(entries))
        elif part.name in entries:
            name = part.name
        else:
            raise PartConfigError(f"this file has several functions ({', '.join(entries)}); a function part runs one: "
                                  f"name the entry point like the part (def {part.name}(...))")
        app = App(self, part, loader, name, getattr(entries[name], api.ENTRY))
        part.app = app
        part.set_handler(app.handler, loader.instance)
        return True


class App:
    """One function part's function."""

    # Why: a function has no canvas `source`: subscriptions, schedules and task URLs are what call it
    reads_source = False

    # Why: what each run of the part needs, read once at load
    def __init__(self, host, part, loader, name, entry):
        self.host, self.part, self.loader, self.name = host, part, loader, name
        self.kind = entry[0]

    # ---- the part's contract for an app (parts/function.py) ----------------------------------------------------------
    def connect(self, timeline):
        """Nothing to listen to: everything a function gets is pushed to it."""

    # Why: the timeline asks every app; nothing here is pulled
    def polls(self):
        return False

    # Why: called each step by the timeline; there is nothing to take
    def step(self, timeline):
        return None

    # Why: infinity lets the timeline jump over idle time
    def next_work_ms(self, now):
        return float("inf")

    # Why: so that draining does not wait for an app that only reacts
    def pending(self):
        return False

    def wiring(self, found):
        """Why: Cloud Storage events are not simulated, so an arrow from a bucket to a function would never fire."""
        for source, target in sorted(found.arrows):
            if target == self.part.name and self.host.world.has_part(source, "object-storage"):
                found.add(self.loader.file, 1, f"{source} sends no events to {target}: Cloud Storage event triggers "
                                               "are not simulated; publish a message after the upload and subscribe "
                                               "the function to that topic")

    # ---- what calls a function --------------------------------------------------------------------------------------
    def serve(self, part, req, ctx):
        """One HTTP request."""
        headers = req.headers
        run = self._run(part, ctx, lambda: self._over_http(req))
        if run.kind == "throttled":
            return error_response(429, "too_many_requests", {"Retry-After": str(THROTTLE_RETRY_AFTER_S)})
        if run.kind == "timeout":
            ctx.detail["error"] = {"kind": "Timeout",
                                   "message": f"the function ran past its {part.timeout_seconds} second timeout"}
            return error_response(504, "gateway_timeout")
        if run.kind == "error":
            ctx.detail["error"] = getattr(run.error, "record", None) or {"kind": type(run.error).__name__,
                                                                         "message": str(run.error)}
            return Response(None, 500)
        return run.value

    def push(self, part, delivery, ctx):
        """One Pub/Sub (or Eventarc) push; its retries and dead letter are the timeline's."""
        ctx.operation = f"Pub/Sub {delivery['topic']}"
        return self._delivered(part, ctx, lambda: self._published(delivery))

    def schedule(self, part, fire, ctx):
        """One Cloud Scheduler job run: an HTTP call with the payload as its body, or its Pub/Sub event."""
        ctx.operation = f"Cloud Scheduler {fire['schedule']}"
        payload = fire["payload"]
        body = (payload if isinstance(payload, str) else json.dumps(payload)).encode("utf-8")
        headers = {"x-cloudscheduler": "true", "x-cloudscheduler-jobname": fire["schedule"],
                   "user-agent": "Google-Cloud-Scheduler", "content-type": "application/json"}
        if self.kind == "cloud_event":
            return self._delivered(part, ctx, lambda: self._event(
                _PUBLISHED, f"//cloudscheduler.googleapis.com/jobs/{fire['schedule']}",
                {"message": {"data": base64.b64encode(body).decode("ascii"), "attributes": {}},
                 "subscription": f"projects/{common.PROJECT}/subscriptions/{part.name}"}))
        return self._delivered(part, ctx, lambda: self._request("POST", "/", {}, headers, body, "0.0.0.0"))

    def _delivered(self, part, ctx, make):
        """A push's outcome. Why a non-2xx answer is a failure: the sender delivers it again."""
        run = self._run(part, ctx, make)
        result = part._batch_result(run, [])
        if run.kind == "ok" and isinstance(run.value, Response) and not 200 <= run.value.status_code < 300:
            result["outcome"] = "error"
        return result

    # ---- building what the function gets -------------------------------------------------------------------------------
    def _request(self, method, path, query, headers, body, remote):
        held = Headers(headers)
        return api.Request(method, path, query, held, body, remote, held.get("host") or f"{self.part.name}")

    # Why: every CloudEvent built here carries the same common attributes
    def _event(self, kind, source, data, **attributes):
        attributes = {"type": kind, "source": source, "time": self.host.when(self.host.world.clock.epoch_ms)
                      .isoformat().replace("+00:00", "Z"), "datacontenttype": "application/json", **attributes}
        return self.host.event_class(attributes, data)

    def _over_http(self, req):
        """The request an HTTP or typed function gets; the CloudEvent of a CloudEvents HTTP request for an event one."""
        if self.kind != "cloud_event":
            return self._request(req.method, req.path, dict(req.query_params), req.headers.to_dict(), req.body,
                                 req.client.host)
        headers = req.headers.to_dict()
        if "ce-type" not in headers or "ce-source" not in headers:
            return None
        attributes = {k[3:]: v for k, v in headers.items() if k.startswith("ce-")}
        return self.host.event_class(attributes, _decoded(req.body, headers.get("content-type", "")))

    def _published(self, delivery):
        """What a Pub/Sub push subscription or an Eventarc trigger sends for one message."""
        extra = delivery.get("gcp")
        if extra is None:
            attributes = {k: v.get("StringValue", "") for k, v in delivery["attributes"].items()}
            data = delivery["message"].encode("utf-8")
        else:
            attributes = dict(extra["attributes"])
            data = base64.b64decode(delivery["message"]) if extra["binary"] else delivery["message"].encode("utf-8")
        # Why: a custom Eventarc event keeps its own type and source
        if self.kind == "cloud_event" and "ce-type" in attributes:
            own = {k[3:]: v for k, v in attributes.items() if k.startswith("ce-")}
            return self.host.event_class(own, _decoded(data, own.get("datacontenttype", "")))
        published = self.host.when(delivery["timestamp_ms"]).isoformat().replace("+00:00", "Z")
        message = {"data": base64.b64encode(data).decode("ascii"), "attributes": attributes,
                   "messageId": delivery["message_id"], "message_id": delivery["message_id"],
                   "publishTime": published, "publish_time": published}
        if extra is not None and extra["ordering_key"]:
            message["orderingKey"] = extra["ordering_key"]
        body = {"message": message, "subscription": f"projects/{common.PROJECT}/subscriptions/{self.part.name}"}
        if self.kind == "cloud_event":
            return self._event(_PUBLISHED, f"//pubsub.googleapis.com/projects/{common.PROJECT}/topics/"
                               f"{delivery['topic']}", body, id=delivery["message_id"])
        return self._request("POST", "/", {}, {"content-type": "application/json"},
                             json.dumps(body).encode("utf-8"), "0.0.0.0")

    # ---- one run ------------------------------------------------------------------------------------------------------
    def _run(self, part, ctx, make):
        return part._invoke(lambda request_id: make, ctx)

    def handler(self, event, context, environment):
        """function.py's handler contract: `event` makes what the function takes, inside the run."""
        loader = self.loader
        instance = loader.instance(environment)
        value = loader.run(instance, environment, lambda: self._call(instance.module.__dict__[self.name], event()),
                           passthrough=(api.Abort,))
        return value

    def _call(self, function, given):
        """Run the reader's function and turn what it returns into the response, as the framework does."""
        if self.kind == "cloud_event":
            if given is None:
                return Response(b"Bad Request: a CloudEvent function needs a CloudEvent (ce- headers)", 400,
                                {"content-type": "text/plain"})
            function(given)
            return Response(b"OK", 200, {"content-type": "text/html; charset=utf-8"})
        try:
            if self.kind == "typed":
                body = given.get_json(force=True, silent=True)
                if body is None:
                    return Response(b"Bad Request: the body is not JSON", 400, {"content-type": "text/plain"})
                out = function(getattr(function, api.ENTRY)[1].from_dict(body))
                return api.wire(api.to_response("" if out is None else out.to_dict()))
            return api.wire(api.to_response(function(given)))
        except api.Abort as err:
            return Response((err.description or "").encode("utf-8"), err.code, {"content-type": "text/html"})


def _decoded(data, content_type):
    """An event's data as the framework hands it over: JSON parsed, text as str, the rest as bytes."""
    if "json" in (content_type or "json"):
        try:
            return json.loads(data)
        except ValueError:
            pass
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data
