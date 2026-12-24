# click_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): A click sent again is an error.
import time

from katta import APIRouter, BaseModel, Field, HTTPException, sql, stream
from katta import KafkaError, OperationalError

router = APIRouter()
clicks = stream("clicks")
db = sql("ad_db")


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
        if not db.execute("INSERT INTO seen (click_id) VALUES (%s) ON CONFLICT (click_id) DO NOTHING", (body.click_id,)).rowcount:
            fail(409, "already_sent")
        clicks.send(key=body.click_id, value={"click_id": body.click_id, "ad_id": body.ad_id, "at": time.time()}).get(timeout=5)
    except KafkaError:
        fail(503, "unavailable")
    return {"click_id": body.click_id}


@router.get("/ads/{ad_id}/clicks")
def read_clicks(ad_id: str):
    """Why one statement: both counts are then of the same moment."""
    try:
        total, recent = db.execute(
            "SELECT (SELECT COALESCE(SUM(n), 0) FROM totals WHERE ad_id = %s), "
            "(SELECT COALESCE(SUM(n), 0) FROM minutes WHERE ad_id = %s AND minute > %s)",
            (ad_id, ad_id, int(time.time() // 60) - 60)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    return {"ad_id": ad_id, "total": int(total), "last_hour": int(recent)}
