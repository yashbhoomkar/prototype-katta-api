# The real side: boto3 against AWS's Step Functions Local on 127.0.0.1, with made-up keys.
import json
import time
import boto3
from botocore.exceptions import ClientError

PRODUCT = "AWS Step Functions Local (amazon/aws-stepfunctions-local) with boto3"


def setup(n, case):
    sf = boto3.client("stepfunctions", endpoint_url="http://127.0.0.1:18083", region_name="us-east-1",
                      aws_access_key_id="test", aws_secret_access_key="test")
    made = sf.create_state_machine(name=f"flow{n}", definition=json.dumps(case["definition"]),
                                   roleArn="arn:aws:iam::123456789012:role/twin")
    space = dict(globals())
    space.update(sf=sf, M=made["stateMachineArn"])
    return space
