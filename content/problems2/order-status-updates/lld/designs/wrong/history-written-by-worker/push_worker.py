# push_worker.py -- the worker that tells the customer. Copies are set on the canvas.
import json

from katta import http, sql

push = http("push")
db = sql("orders_db")


def on_message(msg):
    """Why the Idempotency-Key: the queue may deliver a change twice, and the push service drops the second one."""
    change = json.loads(msg["Body"])
    reply = push.post("/pushes", json={k: change[k] for k in ("customer_id", "order_id", "status")},
                      headers={"Idempotency-Key": f"{change['order_id']}:{change['seq']}"})
    # Why raise: a push that failed stays on the queue and is tried again.
    reply.raise_for_status()
    db.execute("INSERT INTO order_events (order_id, seq) VALUES (%s, %s)", (change["order_id"], change["seq"]))
