# photo_mover.py -- the worker that moves a new photo from its draft to object storage. Copies are set on the canvas.
# Calibration design (wrong): the worker is the only one that stores the photo (see README).
import json

from katta import blob

bucket = blob("photos")


def on_message(msg):
    """Why: the message carries the whole photo, so the upload did not have to wait for the store."""
    job = json.loads(msg["Body"])
    content = json.dumps({"restaurant_id": job["restaurant_id"], "photo": job["photo"]}, ensure_ascii=False)
    bucket.put_object(Key=job["image_id"], Body=content.encode("utf-8"), ContentType="application/json")
