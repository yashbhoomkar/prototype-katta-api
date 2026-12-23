# photo_mover.py -- the worker that moves a new photo from its draft to object storage. Copies are set on the canvas.
# Calibration design (wrong): a second delivery writes an empty photo (see README).
import json

from katta import blob, kv

drafts = kv("drafts")
bucket = blob("photos")


def on_message(msg):
    """Why the order: the draft goes only once the object is written, so a view always finds one of the two."""
    image_id = json.loads(msg["Body"])["image_id"]
    # Wrong on purpose: a missing draft means the work is done, not that the photo is empty.
    draft = drafts.get_item(Key={"image_id": image_id}, ConsistentRead=True).get("Item", {})
    content = json.dumps({"restaurant_id": draft.get("restaurant_id", ""), "photo": draft.get("photo", "")}, ensure_ascii=False)
    bucket.put_object(Key=image_id, Body=content.encode("utf-8"), ContentType="application/json")
    drafts.delete_item(Key={"image_id": image_id})
