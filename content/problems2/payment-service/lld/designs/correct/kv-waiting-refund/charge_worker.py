# charge_worker.py -- the worker that asks the payment company to charge. Copies are set on the canvas.
# Sample (correct): key-value tables; one job, one call, with the payment_id as the company's key.
from katta import http

# Why 5 s: the company is slow at times; a job that gets no answer is read again and sent with the same key.
gateway = http("payment_gateway", timeout=5.0)


def on_message(msg):
    """Why raise on a refusal: the job is then not marked as done, and the company is asked again."""
    job = msg.value
    # Why the payment_id as Idempotency-Key: the stream may hand a job out twice, and the company charges it once.
    answer = gateway.post("/charges", json={"reference": job["payment_id"], "amount_cents": job["amount_cents"]},
                          headers={"Idempotency-Key": job["payment_id"]})
    answer.raise_for_status()
