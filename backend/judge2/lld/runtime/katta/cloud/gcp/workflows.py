"""`from katta.gcp import executions_v1`: google-cloud-workflows 1.24 executions over the workflow parts. A workflow is
one part's file, named at the end of the resource name (hyphens or underscores).

Creating, reading and cancelling an execution are the calls `workflow("name")` makes. The steps are the part's file
(Amazon States Language), not Google's YAML syntax. Signatures follow the installed SDK.
"""

from ...parts import workflow_native  # noqa: F401  (adds the listing to the part)
from .. import common as shared
from . import common, errors, managed

_WHERE = "a workflow is a workflow part's file (.yaml)"
_STATES = "STATE_UNSPECIFIED ACTIVE SUCCEEDED FAILED CANCELLED UNAVAILABLE QUEUED"
# Why: the part speaks Step Functions' status words
_STATUS = {"RUNNING": "ACTIVE", "SUCCEEDED": "SUCCEEDED", "FAILED": "FAILED", "ABORTED": "CANCELLED",
           "TIMED_OUT": "FAILED"}


def build(world):
    """{name: module} of `executions_v1` and `workflows_v1` for this world."""
    find, _, call = managed.road(world, "workflow", "workflow", "workflow")
    State = common.Enum("State", _STATES, start=0)
    Failure = managed.proto("Error", "payload context stack_trace")
    Execution = managed.proto("Execution", "name start_time end_time duration state argument result error "
                              "workflow_revision_id call_log_level status labels{} state_error",
                              State=State, Error=Failure)

    def workflow_of(args, field, tail):
        """(part, the workflow's resource name, execution id or None) of a resource name."""
        text = str(managed.need(args, field))
        pieces = text.split("/")
        if len(pieces) != (8 if tail else 6) or pieces[4] != "workflows" or (tail and pieces[6] != "executions"):
            raise errors.InvalidArgument(f"Request contains an invalid argument: {field} {text!r}")
        part = find(pieces[5])
        if part is None:
            raise errors.NotFound(f"workflow not found: {'/'.join(pieces[:6])}")
        return part, "/".join(pieces[:6]), pieces[7] if tail else None

    def arn(part, execution):
        return f"arn:aws:states:sim:000000000000:execution:{part}:{execution}"

    def execution(parent, facts):
        state = _STATUS[facts["status"]]
        made = Execution(name=f"{parent}/executions/{facts['name']}", start_time=facts["startDate"],
                         state=State[state], argument=facts.get("input"))
        if "stopDate" in facts:
            made.end_time, made.duration = facts["stopDate"], facts["stopDate"] - facts["startDate"]
        if "output" in facts:
            made.result = facts["output"]
        if "error" in facts:
            made.error = Failure(payload=facts["error"], context=facts.get("cause"))
        return made

    def create(self, args):
        part, parent, _ = workflow_of(args, "parent", False)
        given = args.get("execution")
        given = given if isinstance(given, Execution) else Execution(given)
        argument = given.argument or "{}"
        made = call(part, "start_execution", (None, argument))
        return execution(parent, {"name": made["executionArn"].rsplit(":", 1)[1], "startDate": made["startDate"],
                                  "status": "RUNNING", "input": argument})

    def get(self, args):
        part, parent, made = workflow_of(args, "name", True)
        return execution(parent, call(part, "describe_execution", (arn(part, made),)))

    def cancel(self, args):
        part, parent, made = workflow_of(args, "name", True)
        return execution(parent, call(part, "stop_execution", (arn(part, made), True)))

    def listed(self, args):
        part, parent, _ = workflow_of(args, "parent", False)
        if args.get("filter") or args.get("order_by"):
            raise errors.InvalidArgument("filter and order_by are not simulated")
        rows = [execution(parent, {**row, "startDate": row["startDate"]})
                for row in call(part, "list_executions", (None,))["executions"]]
        return common.Pager(lambda token: common.paged(rows, token, args.get("page_size"), "executions"),
                            "executions", args.get("page_token"))

    paths = {"workflow_path": staticmethod(lambda project, location, workflow:
                                           f"projects/{project}/locations/{location}/workflows/{workflow}"),
             "execution_path": staticmethod(lambda project, location, workflow, execution:
                                            f"projects/{project}/locations/{location}/workflows/{workflow}"
                                            f"/executions/{execution}")}
    ExecutionsClient = type("ExecutionsClient", (managed.Client,), {"__slots__": (), **paths})
    managed.methods(ExecutionsClient, {
        "create_execution": ("parent execution", create), "get_execution": ("name ~view", get),
        "cancel_execution": ("name", cancel),
        "list_executions": ("parent ~page_size ~page_token ~view ~filter ~order_by", listed)})
    WorkflowsClient = type("WorkflowsClient", (managed.Client,), {"__slots__": (), **paths})

    def revisions(self, args):
        raise errors.FailedPrecondition(f"revisions are not simulated: {_WHERE}")

    managed.methods(WorkflowsClient, {"list_workflow_revisions": ("~name ~page_size ~page_token", revisions)})
    shared.management(WorkflowsClient, "create_workflow delete_operation delete_workflow get_location get_operation "
                      "get_workflow list_locations list_operations list_workflows update_workflow", _WHERE)
    return {"executions_v1": common.namespace("executions_v1", {"ExecutionsClient": ExecutionsClient,
                                                                "Execution": Execution}),
            "workflows_v1": common.namespace("workflows_v1", {"WorkflowsClient": WorkflowsClient})}
