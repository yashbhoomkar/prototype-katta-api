"""`from katta.gcp import tasks_v2`: google-cloud-tasks' CloudTasksClient over the queue parts, and the dispatcher that
sends the tasks.

Why this shape: class names, method names, arguments, messages and errors are the SDK's (google-cloud-tasks 2.26.0,
read 2026-12-23), so the docs' code runs with only its import lines changed. A queue is one declared under `queues:` in
a queue part's file. A task's URL names the part it is for: its host is the part's name ("https://resize/run"), or a
cloudfunctions.net URL whose first path segment is the part, or a DNS name of the canvas. The queue needs an arrow to
that part. Each request of the client is one call to the queue part (parts/queue_tasks.py).
"""

import datetime as _dt
from urllib.parse import parse_qsl

from ...errors import ClientError, EndpointConnectionError, ReadTimeoutError
from ...parts.http_types import HttpRequest as WireRequest, TransportSignal
from .. import gcp_wiring
from . import common, errors

_WHERE = ("declare queues under `queues:` in {part}.yaml; dispatch rate and retries are set there "
          "(max_dispatches_per_second, max_attempts, min_backoff_seconds, max_backoff_seconds, max_doublings)")


# Why: the enum every task sample sets
class HttpMethod(common.Enum):
    HTTP_METHOD_UNSPECIFIED = 0
    POST = 1
    GET = 2
    HEAD = 3
    PUT = 4
    DELETE = 5
    PATCH = 6
    OPTIONS = 7


# Why: BASIC hides the payload, as the service does
class View(common.Enum):
    VIEW_UNSPECIFIED = 0
    BASIC = 1
    FULL = 2


# Why: authenticated task samples build one; it becomes a bearer header
class OidcToken(common.Message):
    _fields = {"service_account_email": "", "audience": ""}


# Why: the same, for calls to Google APIs
class OAuthToken(common.Message):
    _fields = {"service_account_email": "", "scope": ""}


# Why: the usual target of a task
class HttpRequest(common.Message):
    _fields = {"url": "", "http_method": HttpMethod.POST, "headers": dict, "body": b"", "oauth_token": None,
               "oidc_token": None}
    _types = {"oauth_token": OAuthToken, "oidc_token": OidcToken}


# Why: names which service an App Engine task goes to
class AppEngineRouting(common.Message):
    _fields = {"service": "", "version": "", "instance": "", "host": ""}


# Why: the other target a task may have
class AppEngineHttpRequest(common.Message):
    _fields = {"http_method": HttpMethod.POST, "app_engine_routing": None, "relative_uri": "", "headers": dict,
               "body": b""}
    _types = {"app_engine_routing": AppEngineRouting}


# Why: how a task's deliveries are reported
class Attempt(common.Message):
    _fields = {"schedule_time": None, "dispatch_time": None, "response_time": None, "response_status": None}


# Why: the message create_task takes and every task call returns
class Task(common.Message):
    View = View
    _fields = {"name": "", "app_engine_http_request": None, "http_request": None, "schedule_time": None,
               "create_time": None, "dispatch_deadline": None, "dispatch_count": 0, "response_count": 0,
               "first_attempt": None, "last_attempt": None, "view": View.BASIC}
    _types = {"app_engine_http_request": AppEngineHttpRequest, "http_request": HttpRequest}


# Why: the batch call takes a list of these
class CreateTaskRequest(common.Message):
    _fields = {"parent": "", "task": None, "response_view": None}
    _types = {"task": Task}


# Why: the result of the batch operation
class BatchCreateTasksResponse(common.Message):
    _fields = {"tasks": list}


class Operation:
    """A long-running operation that had finished when it was returned."""

    # Why: a finished result kept for result()
    def __init__(self, value):
        self._value = value

    # Why: batch calls return an operation that code waits on
    def result(self, timeout=None, retry=None, polling=None):
        return self._value

    # Why: code may poll before asking for the result
    def done(self, retry=None):
        return True


# Why: a method may be given by name, number or enum
def _method(value):
    return HttpMethod[value] if isinstance(value, str) else HttpMethod(value or HttpMethod.POST)


class CloudTasksClient:
    """tasks_v2.CloudTasksClient. `_io`: (find, parts, call, resolve a URL, when)."""

    _io = None

    # Why: any credentials or transport are accepted
    def __init__(self, credentials=None, transport=None, client_options=None, client_info=None):
        pass

    # Why: copied code closes its clients
    def close(self):
        return None

    # Why: the samples open clients in `with`
    def __enter__(self):
        return self

    # Why: nothing to release, and no error is swallowed
    def __exit__(self, *exc):
        return None

    # Why: finds the queue's part, so the message points at its file
    def _refuse(self, method, where, args, kwargs):
        given = args[0] if args else kwargs.get("request", kwargs)
        if isinstance(given, dict):
            queue = given.get("queue")
            given = given.get("name") or getattr(queue, "name", None) or (queue or {}).get("name") or \
                given.get("parent")
        name = str(given).split("/queues/")[-1].split("/")[0]
        part = self._io[0](name)
        return common.refusal(method, where, part, part is not None)

    # ---- names ----------------------------------------------------------------------------------------------------------
    @staticmethod
    def queue_path(project, location, queue):
        return f"projects/{project}/locations/{location}/queues/{queue}"

    # Why: the way to name a task for deduplication
    @staticmethod
    def task_path(project, location, queue, task):
        return f"projects/{project}/locations/{location}/queues/{queue}/tasks/{task}"

    # Why: copied setup code builds it
    @staticmethod
    def common_location_path(project, location):
        return f"projects/{project}/locations/{location}"

    def _queue(self, path):
        """(part, queue name) of a queue's full name."""
        pieces = str(path).split("/")
        if len(pieces) != 6 or pieces[0::2] != ["projects", "locations", "queues"]:
            raise errors.InvalidArgument(f"Invalid queue name: {path}")
        part = self._io[0](pieces[5])
        if part is None:
            raise errors.NotFound(f"Queue does not exist: {pieces[5]}")
        return part, pieces[5]

    # Why: a task's name holds its queue
    def _task_queue(self, name):
        parent, _, task = str(name).rpartition("/tasks/")
        if not parent or not task:
            raise errors.InvalidArgument(f"Invalid task name: {name}")
        return self._queue(parent)

    # Why: every call is one request to the queue's part
    def _send(self, part, queue, op, params):
        return self._io[2](part, f"gcp.task.{op}", (), {"QueueName": queue, **params})

    # ---- shapes ----------------------------------------------------------------------------------------------------------
    def _item(self, task, parent, part):
        """What the part keeps of a task the reader built."""
        task = task if isinstance(task, Task) else Task(task)
        http, app = task.http_request, task.app_engine_http_request
        if (http is None) == (app is None):
            raise errors.InvalidArgument("Task must have exactly one of http_request or app_engine_http_request.")
        source = http or app
        method = _method(source.http_method)
        body = bytes(source.body or b"")
        if body and method not in (HttpMethod.POST, HttpMethod.PUT, HttpMethod.PATCH):
            raise errors.InvalidArgument("HTTP request body is only permitted for POST, PUT and PATCH.")
        request = {"method": method.name, "headers": {str(k): str(v) for k, v in source.headers.items()},
                   "body": body}
        if http is not None:
            if not http.url.startswith(("http://", "https://")):
                raise errors.InvalidArgument('HttpRequest.url must start with "http://" or "https://".')
            request["url"] = http.url
            token = http.oidc_token or http.oauth_token
            if token is not None:
                request["auth"] = token.service_account_email
        else:
            routing = app.app_engine_routing
            request.update(relative_uri=app.relative_uri or "/",
                           service=routing.service if routing is not None else "")
        if task.name and not task.name.startswith(parent + "/tasks/"):
            raise errors.InvalidArgument(f"Task name must begin with the queue name: {parent}/tasks/")
        self._io[3](request, part)   # Why before it is stored: a URL no part answers would only retry in silence
        return {"name": task.name or None, "kind": "http" if http is not None else "app", "request": request,
                "schedule_ms": common.millis(task.schedule_time, "schedule_time"),
                "deadline_ms": common.duration_ms(task.dispatch_deadline, "dispatch_deadline")}

    def _task(self, facts, view=None):
        """The Task a reply holds; the payload only in the FULL view."""
        when = self._io[4]
        full = view in (View.FULL, "FULL")
        request = facts["request"]
        shared = {"http_method": HttpMethod[request["method"]], "headers": dict(request["headers"])}
        if full:
            shared["body"] = request["body"]

        # Why: delivery facts as the SDK's message
        def attempt(one):
            if one is None:
                return None
            return Attempt(schedule_time=when(one["schedule_ms"]), dispatch_time=when(one["dispatch_ms"]),
                           response_time=when(one["response_ms"]), response_status=one["status"])

        task = Task(name=facts["name"], schedule_time=when(facts["schedule_ms"]), create_time=when(facts["created_ms"]),
                    dispatch_deadline=_dt.timedelta(milliseconds=facts["deadline_ms"]),
                    dispatch_count=facts["dispatches"], response_count=facts["responses"],
                    first_attempt=attempt(facts["first"]), last_attempt=attempt(facts["last"]),
                    view=View.FULL if full else View.BASIC)
        if facts["kind"] == "http":
            task.http_request = HttpRequest(url=request["url"], **shared)
        else:
            task.app_engine_http_request = AppEngineHttpRequest(
                relative_uri=request["relative_uri"],
                app_engine_routing=AppEngineRouting(service=request["service"]), **shared)
        return task

    # ---- operations --------------------------------------------------------------------------------------------------------
    def create_task(self, request=None, *, parent=None, task=None, response_view=None, retry=None, timeout=None,
                    metadata=()):
        asked = common.request(request, "parent task response_view", parent=parent, task=task)
        part, queue = self._queue(asked.get("parent"))
        item = self._item(asked.get("task") or {}, asked["parent"], part)
        made = self._send(part, queue, "create", {"parent": asked["parent"], "tasks": [item]})
        return self._task(made[0], asked.get("response_view") or response_view)

    def batch_create_tasks(self, request=None, *, parent=None, requests=None, request_id=None, retry=None,
                           timeout=None, metadata=()):
        """Several tasks in one request: all are added or none."""
        asked = common.request(request, "parent requests request_id", parent=parent, requests=requests,
                               request_id=request_id)
        part, queue = self._queue(asked.get("parent"))
        items = [self._item((r.task if isinstance(r, CreateTaskRequest) else r.get("task")) or {}, asked["parent"],
                            part) for r in asked.get("requests") or ()]
        made = self._send(part, queue, "create", {"parent": asked["parent"], "tasks": items}) if items else []
        return Operation(BatchCreateTasksResponse(tasks=[self._task(f) for f in made]))

    # Why: reads one task, with its payload only in the FULL view
    def get_task(self, request=None, *, name=None, response_view=None, retry=None, timeout=None, metadata=()):
        asked = common.request(request, "name response_view", name=name, response_view=response_view)
        part, queue = self._task_queue(asked.get("name"))
        return self._task(self._send(part, queue, "get", {"name": asked["name"]}), asked.get("response_view"))

    # Why: what is waiting in the queue
    def list_tasks(self, request=None, *, parent=None, response_view=None, page_size=None, page_token=None,
                   retry=None, timeout=None, metadata=()):
        asked = common.request(request, "parent response_view page_size page_token", parent=parent,
                               response_view=response_view, page_size=page_size, page_token=page_token)
        part, queue = self._queue(asked.get("parent"))

        # Why: one page of tasks, as the part lists them
        def fetch(token):
            reply = self._send(part, queue, "list", {"page_size": asked.get("page_size"), "token": token})
            return common.Page(tasks=[self._task(f, asked.get("response_view")) for f in reply["tasks"]],
                               next_page_token=reply["next"])

        return common.Pager(fetch, "tasks", asked.get("page_token"))

    # Why: cancels a task that has not run
    def delete_task(self, request=None, *, name=None, retry=None, timeout=None, metadata=()):
        asked = common.request(request, "name", name=name)
        part, queue = self._task_queue(asked.get("name"))
        self._send(part, queue, "delete", {"names": [asked["name"]]})

    # Why: the same for many at once
    def batch_delete_tasks(self, request=None, *, parent=None, names=None, request_id=None, retry=None, timeout=None,
                           metadata=()):
        asked = common.request(request, "parent names request_id", parent=parent, names=names, request_id=request_id)
        part, queue = self._queue(asked.get("parent"))
        if asked.get("names"):
            self._send(part, queue, "delete", {"names": list(asked["names"])})
        return Operation(None)

    # Why: forces a task now, for testing
    def run_task(self, request=None, *, name=None, response_view=None, retry=None, timeout=None, metadata=()):
        asked = common.request(request, "name response_view", name=name)
        part, queue = self._task_queue(asked.get("name"))
        return self._task(self._send(part, queue, "run", {"name": asked["name"]}),
                          asked.get("response_view") or response_view)


common.management(CloudTasksClient, "create_queue delete_queue get_cmek_config get_iam_policy get_location "
                                    "get_operation get_queue list_locations list_queues pause_queue purge_queue "
                                    "resume_queue set_iam_policy test_iam_permissions update_cmek_config update_queue",
                  _WHERE)


class Targets:
    """Which part an HTTP task goes to. Why apart: the client checks it when the task is made, the dispatcher uses it."""

    # Why: the parts, zones and arrows are read once per world
    def __init__(self, parts, zones, app_engine, arrows):
        self._parts, self._zones, self._app_engine, self._arrows = parts, zones, app_engine, arrows

    def of(self, request):
        """(name the HTTP client is given, path with query, the part the arrow must reach)."""
        if "relative_uri" in request:
            service = request["service"]
            if service in ("", "default") and len(self._app_engine) == 1:
                service = self._app_engine[0]
            if service not in self._parts:
                raise errors.InvalidArgument(f"app_engine_routing.service must name an App Engine part: {service!r}")
            return service, request["relative_uri"], service
        found = gcp_wiring.url_target(request["url"], self._parts.__contains__)
        if found is not None:
            return found[0], found[1], found[0]
        host, path = gcp_wiring.url_split(request["url"])
        for zone, dns in self._zones:
            if host == zone or host.endswith("." + zone):
                return host, path, dns
        raise errors.InvalidArgument(f"no part or DNS zone on the canvas answers {host!r}: write the part's name as "
                                     "the URL's host")

    def check(self, request, queue_part):
        """Refuse a task the queue could not send: no part answers its URL, or no arrow leads there."""
        target = self.of(request)[2]
        arrows = self._arrows.get(queue_part)
        if arrows is not None and target != queue_part and target not in arrows:
            raise errors.FailedPrecondition(f"a task from {queue_part} to {target} needs an arrow from {queue_part} to "
                                            f"{target}; draw it on the canvas")


class Dispatcher:
    """Sends the due tasks of the Cloud Tasks queues, one HTTP request each, as time passes."""

    # Why: what sending needs, closures only
    def __init__(self, queues, call, targets, http, cause, now_ms):
        self._queues, self._call, self._targets = queues, call, targets
        self._http, self._cause, self._now = http, cause, now_ms   # `http`: for a DNS name of the canvas

    # Why: how the timeline knows when to send next; a down queue sends nothing
    def due_ms(self):
        return min((part.tasks_due_ms() for _, part in self._queues if not part.down), default=float("inf"))

    # Why: takes what is due from each queue and sends it
    def run_due(self):
        for name, part in self._queues:
            if part.down or part.tasks_due_ms() > self._now():
                continue
            try:
                taken = self._call(name, "gcp.task.take", (), {})
            except (ClientError, EndpointConnectionError, ReadTimeoutError):
                continue   # Why: a queue that cannot answer sends later
            for task in taken:
                with self._cause.of(task["causes"]):
                    status = self._attempt(task)
                    try:
                        self._call(name, "gcp.task.settle", (), {"name": task["name"], "status": status,
                                                                   "eta_ms": task["eta_ms"],
                                                                   "attempted_ms": task["attempted_ms"]})
                    except (ClientError, EndpointConnectionError, ReadTimeoutError):
                        pass

    def _attempt(self, task):
        """The HTTP status of one attempt, or None when there was no answer."""
        request = task["request"]
        host, path, _ = self._targets.of(request)
        queue, short = task["queue"], task["name"].rsplit("/", 1)[-1]
        prefix = "X-CloudTasks-" if task["kind"] == "http" else "X-AppEngine-"
        headers = {"Content-Type": "application/octet-stream"} if request["body"] else {}
        headers.update(request["headers"])
        headers.update({"User-Agent": "Google-Cloud-Tasks", f"{prefix}QueueName": queue, f"{prefix}TaskName": short,
                        f"{prefix}TaskRetryCount": str(task["dispatches"] - 1),
                        f"{prefix}TaskExecutionCount": str(task["responses"]),
                        f"{prefix}TaskETA": f"{task['eta_ms'] / 1000:.6f}"})
        if "auth" in request:
            headers["Authorization"] = f"Bearer katta-oidc-token-for-{request['auth']}"
        try:
            if host == self._targets.of(request)[2]:
                # Why straight to the part: a queue reaches a service or a function at its own URL
                route, _, query = path.partition("?")
                sent = WireRequest(request["method"], route, dict(parse_qsl(query)), headers, request["body"])
                return self._call(host, "HTTP", (sent,), {"timeout_ms": task["deadline_ms"]}).status_code
            client = self._http(host, timeout=task["deadline_ms"] / 1000)
            return client.request(request["method"], path, content=request["body"] or None,
                                  headers=headers).status_code
        except (Exception, TransportSignal):  # noqa: B014  (refused, timed out, broken: all are attempts unanswered)
            return None


def build(find, parts, call, targets, when):
    """The `tasks_v2` module of one world."""
    # Why: checks the target while the reader's line is still in the traceback
    def resolve(request, queue_part):
        targets.check(request, queue_part)

    client = type("CloudTasksClient", (CloudTasksClient,), {"_io": (find, parts, call, resolve, when),
                                                            "__doc__": CloudTasksClient.__doc__})
    names = {cls.__name__: cls for cls in (HttpMethod, OidcToken, OAuthToken, HttpRequest, AppEngineRouting,
                                           AppEngineHttpRequest, Attempt, Task, CreateTaskRequest,
                                           BatchCreateTasksResponse)}
    return common.namespace("tasks_v2", {"CloudTasksClient": client, **names,
                                         "types": common.namespace("types", names)})
