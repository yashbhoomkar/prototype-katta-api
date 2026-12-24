# share_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): Always opens the newest trip.
import secrets
import time

from katta import APIRouter, BaseModel, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("links")
# Why 16 bytes: a token that nobody can guess.
TOKEN_BYTES = 16


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Share(BaseModel):
    hours: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.post("/trips/{trip_id}/links", status_code=201)
def create_link(trip_id: str, body: Share):
    """Why secrets: the token is the only key to the trip."""
    if not 1 <= body.hours <= 24:
        fail(400, "invalid_hours")
    token = secrets.token_urlsafe(TOKEN_BYTES)
    try:
        table.put_item(Item={"link_token": token, "trip_id": trip_id, "ends_at": int(time.time() * 1000) + body.hours * 3600000,
                             "revoked": False})
        table.put_item(Item={"link_token": "newest", "trip_id": trip_id})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"token": token}


@router.delete("/links/{token}")
def revoke(token: str):
    """Why the condition: an update would else create a link that was never made."""
    try:
        table.update_item(Key={"link_token": token}, UpdateExpression="SET revoked = :yes",
                          ConditionExpression="attribute_exists(link_token)", ExpressionAttributeValues={":yes": True})
    except ClientError as e:
        if e.response["Error"]["Code"] == "ConditionalCheckFailedException":
            fail(404, "not_found")
        fail(503, "unavailable")
    except BotoCoreError:
        fail(503, "unavailable")
    return {"revoked": True}


@router.get("/links/{token}")
def open_link(token: str):
    """Why a consistent read: a revoke must be seen within 5 seconds."""
    try:
        link = table.get_item(Key={"link_token": token}, ConsistentRead=True).get("Item")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if link is None:
        fail(404, "not_found")
    if link["revoked"] or time.time() * 1000 >= link["ends_at"]:
        fail(410, "ended")
    return {"trip_id": table.get_item(Key={"link_token": "newest"}, ConsistentRead=True)["Item"]["trip_id"]}
