# click_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value tables without transactions; counts that remember the last place of the stream they added.
import time

from katta import APIRouter, BaseModel, Field, HTTPException, Key, kv, stream
from katta import BotoCoreError, ClientError, KafkaError

router = APIRouter()
clicks = stream("clicks")
counts = kv("counts")
# Why 4: the counts of a busy ad are spread over 4 partition keys, and a read needs only 4 queries.
SPREAD = 4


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
    """Why from the first minute of the hour on: the same query also returns the total, whose sort key is after all
    minutes."""
    first = f"m{int(time.time() // 60) - 59:010d}"
    total = recent = 0
    try:
        for share in range(SPREAD):
            found = counts.query(KeyConditionExpression=Key("ad_share").eq(f"{ad_id}#{share}") & Key("row").gte(first),
                                 ConsistentRead=True)["Items"]
            for item in found:
                if item["row"] == "total":
                    total += int(item["n"])
                else:
                    recent += int(item["n"])
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"ad_id": ad_id, "total": total, "last_hour": recent}
