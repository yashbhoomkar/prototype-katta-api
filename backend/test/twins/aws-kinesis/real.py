# The real side: boto3 against kinesalite (the usual local Kinesis; AWS ships none) on 127.0.0.1, with made-up keys.
import time
import boto3
from botocore.exceptions import ClientError

PRODUCT = "kinesalite (npm) with boto3"


def setup(n, case):
    k = boto3.client("kinesis", endpoint_url="http://127.0.0.1:14567", region_name="us-east-1",
                     aws_access_key_id="test", aws_secret_access_key="test")
    k.create_stream(StreamName=f"clicks{n}", ShardCount=case.get("shards", 1))
    k.get_waiter("stream_exists").wait(StreamName=f"clicks{n}", WaiterConfig={"Delay": 1})
    space = dict(globals())
    space.update(k=k, S=f"clicks{n}", NOSTREAM=f"none{n}")
    return space
