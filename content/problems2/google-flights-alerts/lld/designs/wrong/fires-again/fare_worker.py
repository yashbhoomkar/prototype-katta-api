# fare_worker.py -- the worker that fires the alerts of a price. Copies are set on the canvas.
# Sample (correct): key-value; the alerts above the price are one range of the sort key.
import json

from katta import Key, kv
from katta import ClientError

alerts = kv("alerts")
messages = kv("messages")


def on_message(msg):
    """Why page by page: one flight can have 200000 alerts."""
    job = json.loads(msg["Body"])
    cents, version = job["cents"], job["version"]
    # Why the price plus one: every limit of that size or more is above the price.
    wanted = {"KeyConditionExpression": Key("flight_id").eq(job["flight_id"]) & Key("sort").gte(f"{cents + 1:020d}"),
              "ConsistentRead": True}
    while True:
        page = alerts.query(**wanted)
        for alert in page["Items"]:
            # Why: an alert made after this price has looked at the price itself.
            if alert["born"] >= version:
                continue
            try:
                messages.put_item(Item={"person_id": alert["person_id"], "alert_id": alert["alert_id"] + "#" + str(version), "cents": cents, "fired": version},
                                  ConditionExpression="attribute_not_exists(alert_id) OR fired > :v",
                                  ExpressionAttributeValues={":v": version})
            except ClientError as e:
                # Why: it fired before, which is what "once" means.
                if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                    raise
        if "LastEvaluatedKey" not in page:
            return
        wanted["ExclusiveStartKey"] = page["LastEvaluatedKey"]
