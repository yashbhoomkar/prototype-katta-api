# fare_worker.py -- the worker that fires the alerts of a price. Copies are set on the canvas.
# Sample (correct): key-value; one block of the alerts above the price for each job; a fired alert leaves the range.
import json

from katta import Key, kv, queue
from katta import ClientError

jobs = queue("fare_jobs")
alerts = kv("alerts")
changes = kv("changes")
messages = kv("messages")
# Why 500: two writes for each alert are then a few seconds, well inside the 20 seconds a job is hidden.
BLOCK = 500


def prices_after(flight_id, born):
    """(version, cents) of the changes after `born`, oldest first."""
    wanted = {"KeyConditionExpression": Key("flight_id").eq(flight_id) & Key("version").gt(born), "ConsistentRead": True}
    result = []
    while True:
        page = changes.query(**wanted)
        result.extend((int(i["version"]), int(i["cents"])) for i in page["Items"])
        if "LastEvaluatedKey" not in page:
            return result
        wanted["ExclusiveStartKey"] = page["LastEvaluatedKey"]


def on_message(msg):
    """One block of one change. Why the next job is sent before the work: the blocks of a busy flight then run side by
    side, and 200000 alerts are done in time."""
    job = json.loads(msg["Body"])
    cents, version = job["cents"], job["version"]
    # Why the price plus one as the start: every limit of that size or more is above the price.
    after = job.get("after") or f"{cents + 1:020d}"
    page = alerts.query(KeyConditionExpression=Key("flight_id").eq(job["flight_id"]) & Key("sort").gt(after),
                        Limit=BLOCK, ConsistentRead=True)
    if "LastEvaluatedKey" in page:
        jobs.send_message(MessageBody=json.dumps({**job, "after": page["LastEvaluatedKey"]["sort"]}))
    # Why: an alert made after this price has looked at the price itself.
    due = [a for a in page["Items"] if a["born"] < version]
    if not due:
        return
    prices = prices_after(job["flight_id"], int(min(a["born"] for a in due)))
    for alert in due:
        # Why not this job's price: an earlier change that also reaches the alert counts, though its job may be later.
        first = next((c for v, c in prices if v > alert["born"] and c < alert["below"]), cents)
        try:
            messages.put_item(Item={"person_id": alert["person_id"], "alert_id": alert["alert_id"], "cents": first},
                              ConditionExpression="attribute_not_exists(alert_id)")
        except ClientError as e:
            # Why: written before, which is what "once" means.
            if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
        # Why after the message: a job that stops in between is done again and still finds the alert.
        alerts.delete_item(Key={"flight_id": alert["flight_id"], "sort": alert["sort"]})
