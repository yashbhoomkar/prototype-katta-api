# Our side of the same names.
import json
import time
from katta.aws import boto3, ClientError
lam = boto3.client("lambda")


def invoke(event):
    return json.loads(lam.invoke(FunctionName="fn", Payload=json.dumps(event))["Payload"].read())
