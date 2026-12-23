# send_worker.py -- the worker that pushes each accepted send and records the result. Copies are set on the canvas.
# Calibration design (wrong): a push that is refused or not answered is recorded as failed at once (see README).
from katta import http, httpx, kv
from katta import ClientError

notes = kv("notes")
push = http("push_service", timeout=3.0)
# Why wrong: one refusal is not "never gets through".
TRIES = 1


def on_message(msg):
    """Why the lookup first: the stream may hand a record out twice. A failed store call raises, so it comes back."""
    note = msg.value
    if notes.get_item(Key={"id": note["id"]}, ConsistentRead=True).get("Item"):
        return
    record(note["id"], deliver(note))


def deliver(note):
    """Why the id as Idempotency-Key: a try whose answer was lost may have reached the phone already."""
    for _ in range(TRIES):
        try:
            answer = push.post("/pushes", json={"user_id": note["user_id"], "body": note["body"]},
                               headers={"Idempotency-Key": note["id"]})
        except httpx.HTTPError:
            continue  # Why: a time out or a broken connection is tried again
        if answer.is_success:
            return "sent"
    return "failed"


def record(note_id, status):
    """Why written only if new: the first result stays, however often the record is handled."""
    try:
        notes.put_item(Item={"id": note_id, "status": status}, ConditionExpression="attribute_not_exists(id)")
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
