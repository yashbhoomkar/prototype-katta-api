# payout_worker.py -- the worker that seals the items of a closed day. Copies are set on the canvas.
# Sample (correct): key-value; a sealed item takes no more entries, so its sum is the payout.
from katta import Key, kv

items = kv("host_days")
lists = kv("day_hosts")


def on_message(msg):
    """Why the version goes up: an entry that read the item before is then refused. Why a repeat is harmless: sealed stays sealed."""
    part, day = msg["Body"].split(":", 1)
    wanted = {"KeyConditionExpression": Key("list").eq(f"{day}#{part}"), "ConsistentRead": True}
    while True:
        page = lists.query(**wanted)
        for row in page["Items"]:
            # Why entries too: a host that was listed but has no item yet gets an empty sealed one.
            items.update_item(Key={"host_id": row["host_id"], "day": day},
                              UpdateExpression="SET sealed = :t, entries = if_not_exists(entries, :none) ADD version :one",
                              ExpressionAttributeValues={":t": True, ":none": {}, ":one": 1})
        if "LastEvaluatedKey" not in page:
            return
        wanted["ExclusiveStartKey"] = page["LastEvaluatedKey"]
