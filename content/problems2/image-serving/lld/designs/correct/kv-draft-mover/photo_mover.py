# photo_mover.py -- the worker that moves a new photo from its draft to object storage. Copies are set on the canvas.
# Calibration design (correct): object first, draft removed after, and a second delivery finds no draft and does nothing.
import json

from katta import blob, kv

drafts = kv("drafts")
bucket = blob("photos")


def on_message(msg):
    """Why the order: the draft goes only once the object is written, so a view always finds one of the two."""
    image_id = json.loads(msg["Body"])["image_id"]
    draft = drafts.get_item(Key={"image_id": image_id}, ConsistentRead=True).get("Item")
    # Why nothing to do: an earlier delivery already moved it.
    if draft is None:
        return
    content = json.dumps({"restaurant_id": draft["restaurant_id"], "photo": draft["photo"]}, ensure_ascii=False)
    bucket.put_object(Key=image_id, Body=content.encode("utf-8"), ContentType="application/json")
    drafts.delete_item(Key={"image_id": image_id})
