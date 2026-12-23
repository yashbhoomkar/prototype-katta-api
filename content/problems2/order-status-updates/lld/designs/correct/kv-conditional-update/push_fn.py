# push_fn.py -- the function that tells the customer, run when a change is on the queue.
import json

from katta import http

push = http("push")


def handler(event, context=None):
    """Why the Idempotency-Key: the queue may deliver a change twice, and the push service drops the second one."""
    for record in event["Records"]:
        change = json.loads(record["body"])
        reply = push.post("/pushes", json={k: change[k] for k in ("customer_id", "order_id", "status")},
                          headers={"Idempotency-Key": f"{change['order_id']}:{change['seq']}"})
        # Why raise: a push that failed stays on the queue and is tried again.
        reply.raise_for_status()
