# click_archiver.py -- the Lambda function that records the clicks, fed by the Kinesis stream in batches.
# Calibration design (correct): one item holds the codes of one batch of one shard.
import base64

from katta.aws import boto3

clicks = boto3.resource("dynamodb").Table("clicks")


def lambda_handler(event, context):
    """Why one put: a raise runs the batch again from its first record, which writes over this same item."""
    records = event["Records"]
    codes = [base64.b64decode(record["kinesis"]["data"]).decode("utf-8") for record in records]
    clicks.put_item(Item={"shard": records[0]["eventID"].split(":")[0],
                          "first": records[0]["kinesis"]["sequenceNumber"], "codes": codes})
