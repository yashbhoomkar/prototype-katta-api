# send_worker.py -- the worker that pushes each accepted send and records the result. Copies are set on the canvas.
# Calibration design (correct): no lookup before the push. The push service keeps one push for each Idempotency-Key,
# so a record handed out again costs a call and shows nothing new on the phone.
from katta import docs, http, httpx

notes = docs("notes")
push = http("push_service", timeout=3.0)
# Why 3: a time out or a refusal is often gone on the next try; after that the send is recorded as failed.
TRIES = 3


def on_message(msg):
    """Why $setOnInsert with upsert: the first result stays, however often the record is handled."""
    note = msg.value
    notes.update_one({"_id": note["id"]}, {"$setOnInsert": {"status": deliver(note)}}, upsert=True)


def deliver(note):
    """Why the id as Idempotency-Key: it is the only thing that stops a second push in this design."""
    for _ in range(TRIES):
        try:
            answer = push.post("/pushes", json={"user_id": note["user_id"], "body": note["body"]},
                               headers={"Idempotency-Key": note["id"]})
        except httpx.HTTPError:
            continue  # Why: a time out or a broken connection is tried again
        if answer.is_success:
            return "sent"
    return "failed"
