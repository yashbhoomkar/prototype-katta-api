"""azure-mgmt-logic's run-time calls over the workflow parts: run a trigger, and read or cancel runs. The workflow's
name is the part's. A run is what `workflow("name").start_execution` starts, read as describe_execution reads it.

The SDK's trigger run takes no body, and a trigger's callback URL cannot be called from here (only the design's parts
are reachable): to give a run an input, use `workflow("name").start_execution(input=...)`. Signatures follow
azure-mgmt-logic 10.0.0.
"""

from ...parts import workflow_native  # noqa: F401  (adds the list of runs to the part)
from ..common import management
from . import managed
from .common import ItemPaged, options
from .errors import HttpResponseError, ResourceNotFoundError, error

_WHERE = ("a logic app is a workflow part's file (.yaml); the simulated service creates and changes none while the "
          "design runs")
# Why: the states of an execution in Logic Apps' words
_STATUS = {"RUNNING": "Running", "SUCCEEDED": "Succeeded", "FAILED": "Failed", "ABORTED": "Cancelled"}

# Why listed: each is a management operation of its group and refuses
_MANAGEMENT = {
    "workflows": "begin_move create_or_update delete disable enable generate_upgraded_definition get "
                 "list_by_resource_group list_by_subscription list_callback_url list_swagger regenerate_access_key "
                 "update validate_by_location validate_by_resource_group",
    "workflow_versions": "get list",
    "workflow_version_triggers": "list_callback_url",
    "workflow_triggers": "get get_schema_json list reset set_state",
    "workflow_trigger_histories": "get list resubmit",
    "workflow_run_action_repetitions": "get list list_expression_traces",
    "workflow_run_action_repetitions_request_histories": "get list",
    "workflow_run_action_request_histories": "get list",
    "workflow_run_action_scope_repetitions": "get list",
}


class WorkflowRun(managed.Model):
    """A run: name, status, start_time, end_time, error."""


class WorkflowRunAction(managed.Model):
    """One action of a run: name, status, start_time."""


def _run(name, facts):
    status = _STATUS[facts["status"]]
    failed = {"code": facts["error"], "message": facts.get("cause")} if facts.get("error") else None
    return WorkflowRun(name=name, status=status, start_time=facts["startDate"], end_time=facts.get("stopDate"),
                       error=failed, code=facts.get("error") or status)


def _actions(events):
    """The states a run entered, in order, each with how it went."""
    out, current = {}, None
    for event in events:
        kind = event["type"]
        if kind.endswith("StateEntered"):
            # Why: a state that was left for the next one without a task went well
            if current is not None and out[current].status == "Running":
                out[current]["status"] = "Succeeded"
            out[event["state"]] = WorkflowRunAction(name=event["state"], status="Running",
                                                    start_time=event["timestamp"])
            current = event["state"]
        elif kind in ("TaskSucceeded", "TaskFailed"):
            out[event["state"]]["status"] = kind[4:]
        elif kind.startswith("Execution") and kind != "ExecutionStarted" and out:
            if out[current]["status"] == "Running":
                out[current]["status"] = _STATUS[kind[len("Execution"):].upper()]
    return list(out.values())


def build(world):
    """{name: object} of the Logic Apps client for this world."""
    find, _, call = managed.road(world, "workflow", "workflow", "workflow", managed.named_or_only)

    class _Group:
        __slots__ = ()

        def _refuse(self, method, where, args, kwargs):
            return HttpResponseError(f"{method} is a management operation and is not run from code: {where}")

    def part_of(name):
        return managed.pick(find, "workflow", name)

    def run_call(workflow_name, run_name, op):
        try:
            return call(part_of(workflow_name), op, (run_name,))
        except HttpResponseError as err:
            if err.status_code != 404 or isinstance(err, ResourceNotFoundError):
                raise
            raise error(404, "WorkflowRunNotFound", f"The workflow run '{run_name}' could not be found.",
                        ResourceNotFoundError) from None

    def paged(rows, top):
        return ItemPaged(lambda token: (rows()[:top], None))

    class WorkflowTriggersOperations(_Group):
        __slots__ = ()

        @options()
        def run(self, resource_group_name, workflow_name, trigger_name, **kwargs):
            call(part_of(workflow_name), "start_execution", (None, "{}"))

        @options()
        def list_callback_url(self, resource_group_name, workflow_name, trigger_name, **kwargs):
            raise HttpResponseError("a trigger's callback URL cannot be called from here: run the workflow with "
                                    "workflow(\"name\").start_execution of katta")

    class WorkflowRunsOperations(_Group):
        __slots__ = ()

        @options()
        def get(self, resource_group_name, workflow_name, run_name, **kwargs):
            return _run(run_name, run_call(workflow_name, run_name, "describe_execution"))

        @options()
        def list(self, resource_group_name, workflow_name, top=None, filter=None, **kwargs):  # noqa: A002
            status = None
            if filter:
                words = str(filter).split()
                back = {v.lower(): k for k, v in _STATUS.items()}
                if len(words) != 3 or words[:2] != ["status", "eq"] or words[2].strip("'").lower() not in back:
                    raise error(400, "InvalidFilter", "only filter=\"status eq 'Failed'\" (a run's status) is "
                                "simulated")
                status = back[words[2].strip("'").lower()]
            part = part_of(workflow_name)
            return paged(lambda: [_run(r["name"], r) for r in call(part, "list_executions", (status,))["executions"]],
                         top)

        @options()
        def cancel(self, resource_group_name, workflow_name, run_name, **kwargs):
            run_call(workflow_name, run_name, "stop_execution")

    class WorkflowRunActionsOperations(_Group):
        __slots__ = ()

        def _all(self, workflow_name, run_name):
            return _actions(run_call(workflow_name, run_name, "get_execution_history")["events"])

        @options()
        def list(self, resource_group_name, workflow_name, run_name, top=None, filter=None,  # noqa: A002
                 **kwargs):
            if filter:
                raise error(400, "InvalidFilter", "a filter on actions is not simulated")
            return paged(lambda: self._all(workflow_name, run_name), top)

        @options()
        def get(self, resource_group_name, workflow_name, run_name, action_name, **kwargs):
            for action in self._all(workflow_name, run_name):
                if action.name == action_name:
                    return action
            raise error(404, "ActionNotFound", f"The action '{action_name}' could not be found.",
                        ResourceNotFoundError)

        @options()
        def list_expression_traces(self, resource_group_name, workflow_name, run_name, action_name, **kwargs):
            raise HttpResponseError("expression traces are not simulated: the workflow has no expressions")

    class WorkflowRunOperationsOperations(_Group):
        __slots__ = ()

        @options()
        def get(self, resource_group_name, workflow_name, run_name, operation_id, **kwargs):
            raise HttpResponseError("no long-running operations are started here: read the run with "
                                    "workflow_runs.get")

    classes = {"workflow_triggers": WorkflowTriggersOperations, "workflow_runs": WorkflowRunsOperations,
               "workflow_run_actions": WorkflowRunActionsOperations,
               "workflow_run_operations": WorkflowRunOperationsOperations}
    for group, names in _MANAGEMENT.items():
        cls = classes.get(group)
        if cls is None:
            cls = classes[group] = type(group.title().replace("_", "") + "Operations", (_Group,), {"__slots__": ()})
        management(cls, names, _WHERE)

    class LogicManagementClient:
        """azure.mgmt.logic.LogicManagementClient."""

        __slots__ = tuple(classes)

        def __init__(self, credential, subscription_id, base_url=None, **kwargs):
            for group, cls in classes.items():
                setattr(self, group, cls())

        def close(self):
            """Nothing is connected."""

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    return {"LogicManagementClient": LogicManagementClient}


PLAIN = (WorkflowRun, WorkflowRunAction)
