"""`from katta.gcp import batch_v1`: google-cloud-batch 0.22 (23-LLD-JUDGE-PLAN.md section 13).

Why no job ever starts: a Batch job runs a container or a script on machines Batch creates for it, and the simulator
runs neither. So the job code of the docs builds, create_job says what to use instead, and the reads answer as they do
in a project with no jobs. Nothing here calls a part.
"""

import re

from . import common, errors

# Why one text: what to draw instead is the whole use of the message
_NO_JOBS = ("Batch jobs are not simulated: they run a container or a script on machines made for them. Give the work to "
            "a worker part that reads a queue or a subscription (publish one message per task with pubsub_v1 or "
            "tasks_v2), and put the job's code in its on_message")


# Why these: Batch's documented job limits and maxRetryCount range; jobs.create refuses past them
_TASKS_MAX, _PARALLEL_MAX, _RETRIES_MAX = 100_000, 5_000, 10
# Why: the documented form of a job id (at most 63, lowercase letters, digits and '-', not '-' at an end)
_JOB_ID = re.compile(r"[a-z]([a-z0-9-]{0,61}[a-z0-9])?")


def _value(message, name):
    """A field of a job's message, given as a message or a dict."""
    return message.get(name) if isinstance(message, dict) else getattr(message, name, None)


def _check(job, job_id):
    """Raises what Batch raises for a job it would not accept. Why before "not simulated": a job Google refuses must
    not look like one that only this judge cannot run."""
    if job_id and not _JOB_ID.fullmatch(job_id):
        raise errors.InvalidArgument(f"job_id {job_id!r}: at most 63 lowercase letters, digits and '-', starting with "
                                     "a letter and not ending with '-'")
    for group in _value(job, "task_groups") or ():
        for name, most in (("task_count", _TASKS_MAX), ("parallelism", _PARALLEL_MAX)):
            n = _value(group, name)
            if n is not None and not 0 <= n <= most:
                raise errors.InvalidArgument(f"task_groups.{name} must be at most {most}")
        retries = _value(_value(group, "task_spec"), "max_retry_count")
        if retries is not None and not 0 <= retries <= _RETRIES_MAX:
            raise errors.InvalidArgument(f"task_spec.max_retry_count must be from 0 to {_RETRIES_MAX}")


class _Spec:
    """A message of a job's description (Job, TaskGroup, Runnable, ...). Why it takes any field: the description is
    only built, then refused whole by create_job."""

    # Why both forms: the docs set fields one by one and also pass keywords
    def __init__(self, mapping=None, **kwargs):
        self.__dict__.update(mapping or {}, **kwargs)

    # Why: a printed job shows its fields
    def __repr__(self):
        return f"{type(self).__name__}({', '.join(f'{k}={v!r}' for k, v in self.__dict__.items())})"


def _message(name, /, **nested):
    """A message class with its nested messages and enums."""
    return type(name, (_Spec,), nested)


def _enum(name, values):
    return common.Enum(name, values.split(), start=0)


# Why these names: the ones the job samples of cloud.google.com/batch/docs build
def _types():
    runnable = _message("Runnable", Script=_message("Script"), Container=_message("Container"),
                        Barrier=_message("Barrier"))
    allocation = _message(
        "AllocationPolicy", InstancePolicy=_message("InstancePolicy"),
        InstancePolicyOrTemplate=_message("InstancePolicyOrTemplate"), LocationPolicy=_message("LocationPolicy"),
        NetworkPolicy=_message("NetworkPolicy"), NetworkInterface=_message("NetworkInterface"),
        Accelerator=_message("Accelerator"), Disk=_message("Disk"), AttachedDisk=_message("AttachedDisk"),
        ProvisioningModel=_enum("ProvisioningModel", "PROVISIONING_MODEL_UNSPECIFIED STANDARD SPOT PREEMPTIBLE "
                                                     "RESERVATION_BOUND FLEX_START"))
    logs = _message("LogsPolicy", Destination=_enum("Destination", "DESTINATION_UNSPECIFIED CLOUD_LOGGING PATH"))
    job_status = _message("JobStatus", State=_enum(
        "State", "STATE_UNSPECIFIED QUEUED SCHEDULED RUNNING SUCCEEDED FAILED DELETION_IN_PROGRESS "
                 "CANCELLATION_IN_PROGRESS CANCELLED"))
    task_status = _message("TaskStatus", State=_enum(
        "State", "STATE_UNSPECIFIED PENDING ASSIGNED RUNNING FAILED SUCCEEDED UNEXECUTED"))
    plain = ("Job TaskGroup TaskSpec ComputeResource Environment Volume NFS GCS ServiceAccount JobNotification Task "
             "LifecyclePolicy StatusEvent CreateJobRequest GetJobRequest DeleteJobRequest CancelJobRequest "
             "ListJobsRequest ListTasksRequest GetTaskRequest")
    return {**{name: _message(name) for name in plain.split()}, "Runnable": runnable, "AllocationPolicy": allocation,
            "LogsPolicy": logs, "JobStatus": job_status, "TaskStatus": task_status}


def build(world):
    """{name: module} of `batch_v1` for one world."""
    workers = [n for n, _ in world.parts_of_kind("worker") if world.component_of(n) == "gcp.batch"]

    # Why the request read too: the docs pass a CreateJobRequest or keywords
    def field(request, name, given):
        if request is None:
            return given
        return request.get(name) if isinstance(request, dict) else getattr(request, name, None)

    def missing(kind, name):
        return errors.NotFound(f"{kind} {name} not found: no Batch job runs here (create_job is not simulated)")

    class BatchServiceClient:
        """Why any arguments: no credential or endpoint changes anything here."""

        def __init__(self, *args, **kwargs):
            pass

        @staticmethod
        def job_path(project, location, job):
            return f"projects/{project}/locations/{location}/jobs/{job}"

        @staticmethod
        def task_group_path(project, location, job, task_group):
            return f"projects/{project}/locations/{location}/jobs/{job}/taskGroups/{task_group}"

        @staticmethod
        def task_path(project, location, job, task_group, task):
            return f"projects/{project}/locations/{location}/jobs/{job}/taskGroups/{task_group}/tasks/{task}"

        @staticmethod
        def common_location_path(project, location):
            return f"projects/{project}/locations/{location}"

        def create_job(self, request=None, *, parent=None, job=None, job_id=None, retry=None,
                       timeout=None, metadata=()):
            _check(field(request, "job", job), field(request, "job_id", job_id))
            raise errors.MethodNotImplemented(_NO_JOBS)

        def get_job(self, request=None, *, name=None, retry=None, timeout=None, metadata=()):
            raise missing("Job", field(request, "name", name))

        def get_task(self, request=None, *, name=None, retry=None, timeout=None, metadata=()):
            raise missing("Task", field(request, "name", name))

        def delete_job(self, request=None, *, name=None, retry=None, timeout=None,
                       metadata=()):
            raise missing("Job", field(request, "name", name))

        def cancel_job(self, request=None, *, name=None, retry=None, timeout=None, metadata=()):
            raise missing("Job", field(request, "name", name))

        # Why empty and not refused: a project with no jobs lists none, which is what is true here
        def list_jobs(self, request=None, *, parent=None, retry=None, timeout=None, metadata=()):
            return common.Pager(lambda token: common.paged([], token, None, "jobs"), "jobs")

        def list_tasks(self, request=None, *, parent=None, retry=None,
                       timeout=None, metadata=()):
            return common.Pager(lambda token: common.paged([], token, None, "tasks"), "tasks")

        def _refuse(self, method, where, args, kwargs):
            return common.refusal(method, where, workers[0] if workers else None, False)

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

    common.management(BatchServiceClient, "cancel_operation delete_operation get_location get_operation "
                      "list_locations list_operations", "the work is the worker part's code, {part}.py")
    public = {"BatchServiceClient": BatchServiceClient, **_types()}
    return {"batch_v1": common.namespace("batch_v1", public)}
