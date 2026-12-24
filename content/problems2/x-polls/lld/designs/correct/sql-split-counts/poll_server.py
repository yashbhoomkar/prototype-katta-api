# poll_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; one transaction writes the vote and adds to one of 64 rows of its option.
# Why only HTTP here: routes, bodies and status codes; the rules and the queries are in polls.py.
import time
import uuid

from katta import APIRouter, BaseModel, HTTPException, redis, sql
from katta import OperationalError
from polls import AlreadyVoted, Closed, InvalidOption, NotFound, Poll, PollService, PollStore

router = APIRouter()
# Why made here, at import: one client for each copy of the server, handed to the only class that uses them.
store = PollStore(sql("poll_db"), redis("poll_cache"))
service = PollService(store)
STORE_ERRORS = (OperationalError,)


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class NewPoll(BaseModel):
    question: str
    options: list
    open_minutes: int


class Vote(BaseModel):
    person_id: str
    option: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


@router.post("/polls", status_code=201)
def open_poll(body: NewPoll):
    """Why a random id: any server can make one without asking another."""
    if not Poll.allowed(body.options, body.open_minutes):
        fail(400, "invalid_options")
    poll_id = uuid.uuid4().hex
    try:
        store.add_poll(poll_id, body.question, Poll(body.options, time.time() + body.open_minutes * 60))
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"poll_id": poll_id}


@router.post("/polls/{poll_id}/votes", status_code=201)
def vote(poll_id: str, body: Vote):
    """Why: one vote for each person while the poll is open; 201, 400, 404, 409 or 410."""
    try:
        service.vote(poll_id, body.person_id, body.option)
    except NotFound:
        fail(404, "not_found")
    except InvalidOption:
        fail(400, "invalid_option")
    except Closed:
        fail(410, "closed")
    except AlreadyVoted:
        fail(409, "already_voted")
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"option": body.option}


@router.get("/polls/{poll_id}/result")
def show_result(poll_id: str):
    """Why: the votes of each option and their total; 200 or 404."""
    try:
        return service.result(poll_id)
    except NotFound:
        fail(404, "not_found")
    except STORE_ERRORS:
        fail(503, "unavailable")
