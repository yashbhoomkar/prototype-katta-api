# renew_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; a worker renews the due rows in batches.
# Why only HTTP here: routes, bodies and status codes; the dates, the rules and the queries are in renewals.py.
import json

from katta import APIRouter, BaseModel, HTTPException, queue, sql
from katta import BotoCoreError, ClientError, OperationalError
from renewals import Memberships, MemberStore, as_day, member_id_of, month_after

router = APIRouter()
jobs = queue("renew_jobs")
# Why made here, at import: one client for each copy of the server, handed to the only class that uses it.
store = MemberStore(sql("renew_db"))
memberships = Memberships(store)
STORE_ERRORS = (OperationalError, ClientError, BotoCoreError)


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Join(BaseModel):
    customer_id: str
    starts_on: str


class Run(BaseModel):
    day: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def queue_run(day):
    """Why after the day is saved: the worker only does what was accepted."""
    jobs.send_message(MessageBody=json.dumps({"day": day}))


@router.post("/members", status_code=201)
def join(body: Join):
    """Why the store refuses the second join: two devices can ask at the same moment."""
    start = as_day(body.starts_on)
    if start is None:
        fail(400, "invalid_day")
    member_id = member_id_of(body.customer_id)
    paid = month_after(start, start.day).isoformat()
    try:
        first = store.add(member_id, paid, start.day)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if not first:
        fail(409, "already_member")
    return {"member_id": member_id, "paid_until": paid}


@router.post("/renewals/run", status_code=202)
def run_renewals(body: Run):
    """Why only saved and queued: millions of members cannot be renewed while the caller waits."""
    if as_day(body.day) is None:
        fail(400, "invalid_day")
    try:
        store.save_run(body.day)
        queue_run(body.day)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"day": body.day}


@router.delete("/members/{member_id}")
def cancel(member_id: str):
    """Why one write: from now on no run touches this member."""
    try:
        paid = store.stop(member_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if paid is None:
        fail(404, "not_found")
    return {"ends_on": paid}


@router.get("/members/{member_id}")
def show_member(member_id: str):
    """Why: a member looks at their membership; 200 or 404."""
    try:
        member = memberships.look(member_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    if member is None:
        fail(404, "not_found")
    active, paid = member
    return {"active": active, "paid_until": paid}
