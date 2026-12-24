# count_worker.py -- the worker that counts searched words. Copies are set on the canvas.
# Sample (correct): key-value tables; the server has counted the word, and the worker only ranks it.
from katta import kv
from katta import ClientError

counts = kv("counts")
lists = kv("lists")
# Why 5: the page shows five words.
SHOWN = 5
# Why 10: only words that start alike and are counted at the same moment make a second try needed.
MAX_TRIES = 10


def place(prefix, word, n):
    """Puts the word in the prefix's list if it belongs there. Why the version: another word may change the list too."""
    for _ in range(MAX_TRIES):
        item = lists.get_item(Key={"prefix": prefix}, ConsistentRead=True).get("Item")
        old = [(w, int(c)) for w, c in item["best"]] if item else []
        found = dict(old)
        # Why the larger: counts only rise, so a late write never takes a count back.
        found[word] = max(n, found.get(word, 0))
        best = sorted(found.items(), key=lambda e: (-e[1], e[0]))[:SHOWN]
        if best == old:
            return
        new = {"prefix": prefix, "best": [list(e) for e in best], "rev": int(item["rev"]) + 1 if item else 1}
        try:
            if item:
                lists.put_item(Item=new, ConditionExpression="rev = :r", ExpressionAttributeValues={":r": item["rev"]})
            else:
                lists.put_item(Item=new, ConditionExpression="attribute_not_exists(prefix)")
            return
        except ClientError as e:
            if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
    # Why raise: the record is then handled again, and the list gets the word.
    raise RuntimeError("the list of this prefix is busy")


def on_message(msg):
    """Why the count is read and not carried: a late or repeated record then ranks the word with today's count."""
    word = msg.value["word"]
    item = counts.get_item(Key={"word": word}, ConsistentRead=True).get("Item")
    for i in range(1, len(word) + 1):
        place(word[:i], word, int(item["n"]))
