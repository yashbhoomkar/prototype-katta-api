"""What the workflow service does only for boto3's Step Functions client (cloud/aws/stepfunctions.py): the list of
executions. Why apart from workflow.py: `workflow("name")` has no listing.
"""

from .managed import extends
from .workflow import WorkflowPart


@extends(WorkflowPart)
class WorkflowNative:
    """Added to WorkflowPart."""

    def _list_executions(self, ctx, status):
        """Newest first, as the service lists them."""
        return {"executions": [{**self._started(run), "name": run["name"], "status": run["status"],
                                **({} if run["stopped"] is None else {"stopDate": self._date(run["stopped"])})}
                               for run in reversed(list(self._executions.values()))
                               if status is None or run["status"] == status]}
