# count_worker.py -- the worker that counts the clicks. Copies are set on the canvas.
# Sample (correct): key-value; a claim for each click and counts that add each place of the stream once.
from katta import kv
from katta import ClientError

claims = kv("claims")
counts = kv("counts")
# Why 4: the counts of a busy ad are spread over 4 partition keys, and a read needs only 4 queries.
SPREAD = 4


def refused(e):
    """True if a condition was not met. Why raise otherwise: the message is then handled again."""
    if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
        raise e
    return True


def owns(click_id, place):
    """True if this place of the stream is the one that counts the click. Why also true when it claimed before: a
    worker that stopped half way gets the same place again and finishes."""
    try:
        claims.put_item(Item={"click_id": click_id, "place": place}, ConditionExpression="attribute_not_exists(click_id)")
        return True
    except ClientError as e:
        refused(e)
    return claims.get_item(Key={"click_id": click_id}, ConsistentRead=True)["Item"]["place"] == place


def add(ad_share, row, partition, offset):
    """Adds one, unless this count already holds this offset or a later one. Why that is enough: a partition of the
    stream is read in order, so a smaller offset that comes again was added before."""
    try:
        counts.update_item(Key={"ad_share": ad_share, "row": row}, UpdateExpression="ADD n :one SET #p = :o",
                           ConditionExpression="attribute_not_exists(#p) OR #p < :o",
                           ExpressionAttributeNames={"#p": f"p{partition}"},
                           ExpressionAttributeValues={":one": 1, ":o": offset})
    except ClientError as e:
        refused(e)


def on_message(msg):
    """Why the claim first: a click that was sent twice sits at two places, and only one of them may count."""
    click = msg.value
    if not owns(click["click_id"], f"{msg.partition}:{msg.offset}"):
        return
    ad_share = f"{click['ad_id']}#{msg.partition % SPREAD}"
    add(ad_share, f"m{int(click['at'] // 60):010d}", msg.partition, msg.offset)
    add(ad_share, "total", msg.partition, msg.offset)
