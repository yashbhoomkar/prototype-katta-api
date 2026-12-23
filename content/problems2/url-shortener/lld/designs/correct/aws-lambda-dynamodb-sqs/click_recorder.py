# click_recorder.py -- the Lambda function that records the clicks, fed by the SQS queue in batches.
# Calibration design (correct): one item holds the clicks of one batch.
from katta.aws import boto3

clicks = boto3.resource("dynamodb").Table("clicks")


def lambda_handler(event, context):
    """Why by message id: a message that is handed out twice is listed under the same id. A raise returns the batch."""
    records = event["Records"]
    clicks.put_item(Item={"batch": records[0]["messageId"],
                          "clicks": {record["messageId"]: record["body"] for record in records}})
