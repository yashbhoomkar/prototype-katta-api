"""`from katta.gcp import scheduler_v1`: google-cloud-scheduler's client over the scheduler parts.

Why this shape: names, arguments, messages and errors are the SDK's (google-cloud-scheduler 2.21.0, read 2026-12-23).
A job is a schedule of a scheduler part's `schedules:`; code reads it, pauses, resumes, runs and deletes it. Adding or
changing a job is refused: its target and arrow are checked from the file before anything runs.
"""

import json

from . import common, errors

_WHERE = "declare jobs under `schedules:` in {part}.yaml"
_DECLARED = ("jobs are declared under `schedules:` in a scheduler part's file: the judge cannot add or change a "
             "schedule while running")


class HttpMethod(common.Enum):
    HTTP_METHOD_UNSPECIFIED = 0
    POST = 1
    GET = 2
    HEAD = 3
    PUT = 4
    DELETE = 5
    PATCH = 6
    OPTIONS = 7


class State(common.Enum):
    STATE_UNSPECIFIED = 0
    ENABLED = 1
    PAUSED = 2
    DISABLED = 3
    UPDATE_FAILED = 4


class HttpTarget(common.Message):
    _fields = {"uri": "", "http_method": HttpMethod.POST, "headers": dict, "body": b"", "oauth_token": None,
               "oidc_token": None}


class PubsubTarget(common.Message):
    _fields = {"topic_name": "", "data": b"", "attributes": dict}


class AppEngineHttpTarget(common.Message):
    _fields = {"http_method": HttpMethod.POST, "app_engine_routing": None, "relative_uri": "", "headers": dict,
               "body": b""}


class RetryConfig(common.Message):
    _fields = {"retry_count": 0, "max_retry_duration": None, "min_backoff_duration": None,
               "max_backoff_duration": None, "max_doublings": 0}


class Job(common.Message):
    State = State
    _fields = {"name": "", "description": "", "pubsub_target": None, "app_engine_http_target": None,
               "http_target": None, "schedule": "", "time_zone": "", "user_update_time": None,
               "state": State.ENABLED, "status": None, "schedule_time": None, "last_attempt_time": None,
               "retry_config": None, "attempt_deadline": None}
    _types = {"pubsub_target": PubsubTarget, "http_target": HttpTarget,
              "app_engine_http_target": AppEngineHttpTarget, "retry_config": RetryConfig}


class CloudSchedulerClient:
    """scheduler_v1.CloudSchedulerClient. `_io`: (find a job's part, parts, call, when, the target's kind)."""

    _io = None

    def __init__(self, credentials=None, transport=None, client_options=None, client_info=None):
        pass

    def close(self):
        return None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return None

    def _refuse(self, method, where, args, kwargs):
        return common.refusal(method, where, None, False)

    @staticmethod
    def job_path(project, location, job):
        return f"projects/{project}/locations/{location}/jobs/{job}"

    @staticmethod
    def common_location_path(project, location):
        return f"projects/{project}/locations/{location}"

    def _job(self, facts, parent):
        """The Job of a schedule."""
        when, kind = self._io[3], self._io[4](facts["target"])
        epoch0 = facts["epoch0"]
        body = json.dumps(facts["payload"]).encode() if not isinstance(facts["payload"], str) else \
            facts["payload"].encode()
        job = Job(name=f"{parent}/jobs/{facts['name']}", schedule=facts["expression"], time_zone=facts["timezone"],
                  state=State.PAUSED if facts["paused"] else State.ENABLED,
                  schedule_time=None if facts["paused"] or facts["next_ms"] is None else
                  when(epoch0 + facts["next_ms"]),
                  last_attempt_time=None if facts["last_ms"] is None else when(epoch0 + facts["last_ms"]),
                  retry_config=RetryConfig(retry_count=facts["max_attempts"]))
        if kind == "pubsub":
            project = parent.split("/")[1]
            job.pubsub_target = PubsubTarget(topic_name=f"projects/{project}/topics/{facts['target']}", data=body)
        else:
            job.http_target = HttpTarget(uri=f"https://{facts['target']}/", body=body)
        return job

    def _named(self, name, op):
        """One request about one job, by its full name."""
        parent, _, job = str(name).rpartition("/jobs/")
        if not parent.startswith("projects/") or not job:
            raise errors.InvalidArgument(f"Invalid job name: {name}")
        part = self._io[0](job)
        if part is None:
            raise errors.NotFound("Requested entity was not found.")
        return self._job(self._io[2](part, f"gcp.job.{op}", (), {"job": job}), parent)

    def get_job(self, request=None, *, name=None, retry=None, timeout=None, metadata=()):
        return self._named(common.request(request, "name", name=name).get("name"), "get")

    def pause_job(self, request=None, *, name=None, retry=None, timeout=None, metadata=()):
        return self._named(common.request(request, "name", name=name).get("name"), "pause")

    def resume_job(self, request=None, *, name=None, retry=None, timeout=None, metadata=()):
        return self._named(common.request(request, "name", name=name).get("name"), "resume")

    def run_job(self, request=None, *, name=None, retry=None, timeout=None, metadata=()):
        return self._named(common.request(request, "name", name=name).get("name"), "run")

    def delete_job(self, request=None, *, name=None, retry=None, timeout=None, metadata=()):
        self._named(common.request(request, "name", name=name).get("name"), "delete")

    def list_jobs(self, request=None, *, parent=None, page_size=None, page_token=None, retry=None, timeout=None,
                  metadata=()):
        asked = common.request(request, "parent page_size page_token", parent=parent, page_size=page_size,
                               page_token=page_token)
        parent = str(asked.get("parent"))
        found = [f for part in self._io[1]() for f in self._io[2](part, "gcp.job.list", (), {})]

        def fetch(token):
            return common.paged(found, token, asked.get("page_size"), "jobs", lambda f: self._job(f, parent))

        return common.Pager(fetch, "jobs", asked.get("page_token"))

    def create_job(self, request=None, *, parent=None, job=None, retry=None, timeout=None, metadata=()):
        raise errors.MethodNotImplemented(_DECLARED)

    def update_job(self, request=None, *, job=None, update_mask=None, retry=None, timeout=None, metadata=()):
        raise errors.MethodNotImplemented(_DECLARED)


common.management(CloudSchedulerClient, "get_location list_locations", _WHERE)


def build(find, parts, call, when, target_kind):
    """The `scheduler_v1` module of one world."""
    client = type("CloudSchedulerClient", (CloudSchedulerClient,), {
        "_io": (find, parts, call, when, target_kind), "__doc__": CloudSchedulerClient.__doc__})
    names = {cls.__name__: cls for cls in (HttpMethod, HttpTarget, PubsubTarget, AppEngineHttpTarget, RetryConfig, Job)}
    return common.namespace("scheduler_v1", {"CloudSchedulerClient": client, **names,
                                             "types": common.namespace("types", names)})
