# send_worker.py -- the worker that pushes each accepted send and records the result. Copies are set on the canvas.
# Calibration design (wrong): the table has no index (see README).
from katta import http, httpx, sql

notes = sql("notes_sql")
push = http("push_service", timeout=3.0)
# Why 3: a time out or a refusal is often gone on the next try; after that the send is recorded as failed.
TRIES = 3


def on_message(msg):
    """Why the lookup first: the stream may hand a record out twice. A failed store call raises, so it comes back."""
    note = msg.value
    if notes.execute("SELECT status FROM notes WHERE id = %s LIMIT 1", (note["id"],)).fetchone():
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
    """Why one insert: the lookup before the push keeps it to one row in all but a race of two copies."""
    notes.execute("INSERT INTO notes (id, status) VALUES (%s, %s)", (note_id, status))
