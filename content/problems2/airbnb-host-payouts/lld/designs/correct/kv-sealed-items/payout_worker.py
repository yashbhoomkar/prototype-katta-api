# payout_worker.py -- the worker that saves the payouts of a closed day. Copies are set on the canvas.
# Sample (correct): key-value; every entry ends as counted or refused, and the sum of the counted ones is saved once.
from katta import Key, kv
from katta import ClientError

items = kv("host_days")
lists = kv("day_hosts")
payouts = kv("payouts")


def pages(table, condition):
    """Every item of a query. Why the newest data: an entry saved just before the close must be seen."""
    wanted = {"KeyConditionExpression": condition, "ConsistentRead": True}
    while True:
        page = table.query(**wanted)
        yield from page["Items"]
        if "LastEvaluatedKey" not in page:
            return
        wanted["ExclusiveStartKey"] = page["LastEvaluatedKey"]


def refused(write):
    """True if the write's condition refused it. Why only that code."""
    try:
        write()
        return False
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return True


def counted(item):
    """True if the entry is in the payout. Why an undecided one is refused: its sender has not been answered yet."""
    if item["state"] != "new":
        return item["state"] == "in"
    key = {"host_id": item["host_id"], "sk": item["sk"]}
    if not refused(lambda: items.update_item(Key=key, UpdateExpression="SET #s = :out", ConditionExpression="#s = :new",
                                             ExpressionAttributeNames={"#s": "state"},
                                             ExpressionAttributeValues={":out": "out", ":new": "new"})):
        return False
    # Why read again: the sender decided it in between.
    return items.get_item(Key=key, ConsistentRead=True)["Item"]["state"] == "in"


def on_message(msg):
    """Why a repeat is harmless: the states are final, and a payout that is there is not written again."""
    part, day = msg["Body"].split(":", 1)
    for row in pages(lists, Key("list").eq(f"{day}#{part}")):
        mine = Key("host_id").eq(row["host_id"]) & Key("sk").begins_with(f"{day}#")
        cents = [item["cents"] for item in pages(items, mine) if counted(item)]
        # Why nothing without a counted entry: such a host has no payout.
        if cents:
            refused(lambda: payouts.put_item(
                Item={"host_id": row["host_id"], "day": day, "cents": int(sum(cents))},
                ConditionExpression="attribute_not_exists(host_id)"))
