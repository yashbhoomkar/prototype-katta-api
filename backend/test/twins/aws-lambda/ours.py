# Our side of the same names.
import json
import time
from katta.aws import boto3, ClientError
lam = boto3.client("lambda")


def invoke(event):
    out = json.loads(lam.invoke(FunctionName="fn", Payload=json.dumps(event))["Payload"].read())
    # Why: ours names the request id in a timeout's message, as the service does; the emulator's text has none
    if isinstance(out, dict) and out.get("errorType") == "Sandbox.Timedout":
        out["errorMessage"] = "Task timed out"
    return out
