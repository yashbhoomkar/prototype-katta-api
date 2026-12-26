"""boto3's `stepfunctions` client over the workflow parts. A state machine is one part's file, and its ARN ends with
the part's name.

Starting, describing, the history and stopping are the calls `workflow("name")` makes (parts/workflow.py). Behaviour
follows the AWS Step Functions API Reference (docs.aws.amazon.com/step-functions/latest/apireference/), read 2026-12-24.
"""

from ...parts import workflow_native  # noqa: F401  (adds what only boto3 calls to the part)
from . import managed

_MACHINE = f"arn:aws:states:{managed.ACCOUNT}:stateMachine:"
_DEFINED = ("a state machine is a workflow part's file (.yaml); the simulated service creates and changes none while "
            "the design runs")
# Why: the longest name an execution may have, and the characters it may not (StartExecution)
_NAME_MAX = 80
_NAME_BAD = frozenset('<>{}[]?*"#%\\^|~`$&,;:/')


def _page(params, rows, default):
    """One page of `rows` by maxResults and nextToken."""
    start, most = int(params.get("nextToken") or 0), params.get("maxResults") or default
    return rows[start:start + most], str(start + most) if start + most < len(rows) else None


def _history_event(event):
    """One event of the part's history in the service's shape: the facts sit under `<type>EventDetails`."""
    kind = event["type"]
    # Why 0 for the second too: the service gives the first state's event no predecessor
    out = {"id": event["id"], "previousEventId": event["id"] - 1 if event["id"] > 2 else 0, "type": kind, "timestamp": event["timestamp"]}
    if kind.endswith("StateEntered"):
        out["stateEnteredEventDetails"] = {"name": event["state"]}
    elif kind.endswith("StateExited"):
        out["stateExitedEventDetails"] = {"name": event["state"]}
    elif kind == "ExecutionStarted":
        out["executionStartedEventDetails"] = {"input": event["input"]}
    elif kind == "TaskFailed":
        out["taskFailedEventDetails"] = {"error": event["error"], "cause": event["cause"]}
    return out


def service(world):
    """The Step Functions service of one world."""
    find, _, call = managed.road(world, "workflow", "state machine", "workflow", managed.by_part_name)

    def part_of(arn, at, code, what, op):
        pieces = arn.split(":")
        found = find(pieces[at] if len(pieces) >= -at else arn)
        if found is None:
            raise managed.error(code, f"{what} Does Not Exist: '{arn}'", op)
        return found[0]

    def machine(params, op):
        return part_of(params["stateMachineArn"], -1, "StateMachineDoesNotExist", "State Machine", op)

    def execution(params, op):
        return part_of(params["executionArn"], -2, "ExecutionDoesNotExist", "Execution", op)

    def start_execution(client, params):
        part, name = machine(params, "StartExecution"), params.get("name")
        if name is not None and (len(name) > _NAME_MAX or any(c in _NAME_BAD or c.isspace() or not c.isprintable()
                                                             for c in name)):
            raise managed.error("InvalidName", f"Invalid Name: '{name}'", "StartExecution")
        return call(part, "start_execution", (name, params.get("input") or "{}"))

    def describe_execution(client, params):
        part = execution(params, "DescribeExecution")
        return {**call(part, "describe_execution", (params["executionArn"],)), "stateMachineArn": _MACHINE + part}

    def get_execution_history(client, params):
        part = execution(params, "GetExecutionHistory")
        events = [_history_event(e) for e in call(part, "get_execution_history", (params["executionArn"],))["events"]]
        if params.get("reverseOrder"):
            events.reverse()
        if not params.get("includeExecutionData", True):
            events = [{k: v for k, v in e.items() if k != "executionStartedEventDetails"} for e in events]
        events, token = _page(params, events, 1000)
        return {"events": events, **({"nextToken": token} if token else {})}

    def stop_execution(client, params):
        return call(execution(params, "StopExecution"), "stop_execution", (params["executionArn"],))

    def list_executions(client, params):
        if "stateMachineArn" not in params:
            raise managed.error("ValidationException", "give stateMachineArn: map runs are not simulated",
                                "ListExecutions")
        part = machine(params, "ListExecutions")
        rows = call(part, "list_executions", (params.get("statusFilter"),))["executions"]
        rows, token = _page(params, rows, 100)
        return {"executions": [{**r, "stateMachineArn": _MACHINE + part} for r in rows],
                **({"nextToken": token} if token else {})}

    handlers = {"start_execution": start_execution, "describe_execution": describe_execution,
                "get_execution_history": get_execution_history, "stop_execution": stop_execution,
                "list_executions": list_executions}
    tokens = "task tokens (activities and .waitForTaskToken) are not simulated: a Task calls its Resource and waits"
    maps = "Map states, and so map runs, are not simulated"
    return managed.service(
        "stepfunctions", handlers, "in the workflow's file (.yaml)", why=_DEFINED,
        special={"get_activity_task": tokens, "send_task_success": tokens, "send_task_failure": tokens,
                 "send_task_heartbeat": tokens, "describe_map_run": maps, "list_map_runs": maps, "update_map_run": maps,
                 "start_sync_execution": "only Standard workflows are simulated; start_execution starts one",
                 "redrive_execution": "redrive is not simulated: start a new execution",
                 "test_state": "testing one state on its own is not simulated"})
