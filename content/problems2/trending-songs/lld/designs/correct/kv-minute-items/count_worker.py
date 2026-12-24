# count_worker.py -- the worker that counts the plays. Copies are set on the canvas.
# Sample (correct): key-value; a claim for each play and counts that add each place of the stream once.
from katta import kv
from katta import ClientError

claims = kv("claims")
counts = kv("counts")
# Why 4: the counts of a big city are spread over 4 partition keys, and its list needs only 4 queries.
SPREAD = 4


def refused(e):
    """True if a condition was not met. Why raise otherwise: the message is then handled again."""
    if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
        raise e
    return True


def owns(play_id, place):
    """True if this place of the stream is the one that counts the play. Why also true when it claimed before: a
    worker that stopped half way gets the same place again and finishes."""
    try:
        claims.put_item(Item={"play_id": play_id, "place": place}, ConditionExpression="attribute_not_exists(play_id)")
        return True
    except ClientError as e:
        refused(e)
    return claims.get_item(Key={"play_id": play_id}, ConsistentRead=True)["Item"]["place"] == place


def on_message(msg):
    """Why the condition on the offset: a partition of the stream is read in order, so an offset that is not above the
    last one added comes again and is left out."""
    play = msg.value
    if not owns(play["play_id"], f"{msg.partition}:{msg.offset}"):
        return
    key = {"city_share": f"{play['city_id']}#{msg.partition % SPREAD}",
           "row": f"{int(play['at'] // 60):010d}#{play['song_id']}"}
    try:
        counts.update_item(Key=key, UpdateExpression="SET song_id = :s, #p = :o ADD n :one",
                           ConditionExpression="attribute_not_exists(#p) OR #p < :o",
                           ExpressionAttributeNames={"#p": f"p{msg.partition}"},
                           ExpressionAttributeValues={":s": play["song_id"], ":one": 1, ":o": msg.offset})
    except ClientError as e:
        refused(e)
