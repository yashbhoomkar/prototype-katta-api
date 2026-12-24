# click_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): document store; for each ad one count document for each partition of the stream.
import time

from katta import APIRouter, BaseModel, Field, HTTPException, docs, stream
from katta import KafkaError, PyMongoError

router = APIRouter()
clicks = stream("clicks")
db = docs("ad_docs")


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
# Why 1 to 64: the ids become keys of the store, and the worker could never write one that is empty or too long.
class Click(BaseModel):
    click_id: str = Field(min_length=1, max_length=64)
    ad_id: str = Field(min_length=1, max_length=64)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.post("/clicks", status_code=202)
def click(body: Click):
    """Why only put on the stream: the stream keeps the click in several zones, and counting it can follow. The time
    is taken here, so a click that waits in the stream keeps its age."""
    try:
        clicks.send(key=body.click_id, value={"click_id": body.click_id, "ad_id": body.ad_id, "at": time.time()}).get(timeout=5)
    except KafkaError:
        fail(503, "unavailable")
    return {"click_id": body.click_id}


@router.get("/ads/{ad_id}/clicks")
def read_clicks(ad_id: str):
    """Why one find: it returns the few documents of the ad, one for each partition of the stream."""
    first = int(time.time() // 60) - 59
    try:
        found = list(db.counts.find({"ad_id": ad_id}))
    except PyMongoError:
        fail(503, "unavailable")
    recent = sum(n for doc in found for minute, n in doc["minutes"].items() if int(minute) >= first)
    return {"ad_id": ad_id, "total": sum(doc["total"] for doc in found), "last_hour": recent}
