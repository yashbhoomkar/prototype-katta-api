"""`workflow(name)`: the reader's client of a workflow, shaped like boto3's Step Functions client with the state
machine filled in. `input` is a JSON string, as in boto3."""

from .managed import factory, refusal, text


class WorkflowClient:
    __slots__ = ("_call",)

    def __init__(self, call):
        self._call = call

    def start_execution(self, name=None, input="{}", stateMachineArn=None):  # noqa: A002  (boto3's name)
        """Returns {"executionArn", "startDate"}. The same name and input while it runs gives the same execution;
        otherwise a used name raises ClientError ExecutionAlreadyExists. stateMachineArn is accepted and not needed."""
        if name is not None:
            text(name, "StartExecution", "name")
            if len(name) > 80 or ":" in name or any(c.isspace() for c in name):
                raise refusal("InvalidName", f"Invalid Name: '{name}'", "StartExecution")
        return self._call("start_execution", name, text(input, "StartExecution", "input"))

    def describe_execution(self, executionArn):
        return self._call("describe_execution", text(executionArn, "DescribeExecution", "executionArn"))

    def get_execution_history(self, executionArn):
        return self._call("get_execution_history", text(executionArn, "GetExecutionHistory", "executionArn"))

    def stop_execution(self, executionArn):
        return self._call("stop_execution", text(executionArn, "StopExecution", "executionArn"))


def make_workflow_client(world):
    return factory(world, "workflow", "workflow", WorkflowClient)
