# ticket_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents without locks; a ticket is marked for an agent, then put on that agent, by conditional writes.
from katta import APIRouter, BaseModel, HTTPException, ReturnDocument, docs
from katta import ConnectionFailure, DuplicateKeyError
from uuid import uuid4

router = APIRouter()
agents = docs("agents")
tickets = docs("tickets")
counters = docs("counters")
# Why: the limits of the problem.
MIN_MOST = 1
MAX_MOST = 20


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Agent(BaseModel):
    online: bool
    most: int


class Ticket(BaseModel):
    ticket_key: str
    text: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def next_seq():
    """Why a counter and not a clock: it says which ticket is the oldest, whichever server took it."""
    while True:
        doc = counters.find_one_and_update({"_id": "seq"}, {"$inc": {"n": 1}}, return_document=ReturnDocument.AFTER)
        if doc:
            return doc["n"]
        try:
            counters.insert_one({"_id": "seq", "n": 0})
        except DuplicateKeyError:
            pass  # Why: another request made it, which is as good


def change(agent, held):
    """Writes the agent's list of tickets. False if the agent changed since it was read, which the version shows."""
    return 1 == agents.update_one({"_id": agent["_id"], "version": agent["version"]}, {"$set": {
        "tickets": held, "held": len(held), "room": agent["most"] - len(held), "version": agent["version"] + 1}}).matched_count


def freest():
    """The online agent with room and the fewest open tickets, then the lowest _id, as the description says."""
    return next(iter(agents.find({"online": True, "room": {"$gt": 0}}).sort([("held", 1), ("_id", 1)]).limit(1)), None)


def take_off(agent_id, ticket_id, token=None):
    """Removes a ticket from an agent (with a token: only the entry of that mark). Why it writes also when there is
    nothing to remove: the new version stops a slower request from adding the ticket after this."""
    while True:
        agent = agents.find_one({"_id": agent_id})
        held = [t for t in agent["tickets"] if not (t[1] == ticket_id and token in (None, t[2]))]
        if change(agent, held):
            return


def unmark(ticket_id, agent_id, token):
    """Takes one mark back. Why the token: an old request must not undo a newer mark of the same ticket."""
    if tickets.update_one({"_id": ticket_id, "state": "waiting", "token": token},
                          {"$set": {"agent": None, "token": None}}).matched_count:
        take_off(agent_id, ticket_id, token)


def put_on(ticket):
    """Finishes the gift of a marked ticket. Why any request may do it: the one that marked it may have stopped.
    Why one try only: if the agent changed, the choice of the agent is made again."""
    ticket_id, agent_id, token = ticket["_id"], ticket["agent"], ticket["token"]
    agent = agents.find_one({"_id": agent_id})
    if not any(t[1] == ticket_id and t[2] == token for t in agent["tickets"]):
        # Why the ticket is read after the agent: a mark taken back before this read is seen here, one taken
        # back later changes the agent's version and so stops the write below.
        now = tickets.find_one({"_id": ticket_id})
        if now["state"] != "waiting" or now["token"] != token:
            return
        best = freest()
        others = [t for t in agent["tickets"] if t[1] != ticket_id]
        if best is None or best["_id"] != agent_id or not change(agent, others + [[ticket["seq"], ticket_id, token]]):
            unmark(ticket_id, agent_id, token)
            return
    if not tickets.update_one({"_id": ticket_id, "state": "waiting", "token": token},
                              {"$set": {"state": "given"}}).matched_count:
        now = tickets.find_one({"_id": ticket_id})
        # Why: closed or unmarked meanwhile; then this agent must not keep it.
        if not (now["state"] == "given" and now["token"] == token):
            take_off(agent_id, ticket_id, token)


def share():
    """Gives waiting tickets to free agents, oldest first. Why it runs after every change is saved: of a new ticket and a
    new free place, the later one then sees the other."""
    while True:
        ticket = next(iter(tickets.find({"state": "waiting"}).sort([("seq", 1)]).limit(1)), None)
        if ticket is None:
            return
        if ticket["agent"] is None:
            agent = freest()
            if agent is None:
                return
            # Why the mark first: two requests cannot then give one ticket to two agents. Why a new token: it names
            # this one try, so that a later step acts only on it.
            token = uuid4().hex
            if not tickets.update_one({"_id": ticket["_id"], "state": "waiting", "agent": None},
                                      {"$set": {"agent": agent["_id"], "token": token}}).matched_count:
                continue
            ticket.update(agent=agent["_id"], token=token)
        put_on(ticket)


def save_agent(agent_id, online, most):
    """Why the version: a ticket given between the read and the write must not be lost."""
    while True:
        agent = agents.find_one({"_id": agent_id})
        if agent is None:
            try:
                agents.insert_one({"_id": agent_id, "online": online, "most": most, "tickets": [], "held": 0,
                                   "room": most, "version": 1})
                return
            except DuplicateKeyError:
                continue
        if agents.update_one({"_id": agent_id, "version": agent["version"]}, {"$set": {
                "online": online, "most": most, "room": most - agent["held"], "version": agent["version"] + 1}}).matched_count:
            return


@router.put("/agents/{agent_id}")
def set_agent(agent_id: str, body: Agent):
    """Why it shares afterwards: a free place must not stay empty while tickets wait."""
    if not MIN_MOST <= body.most <= MAX_MOST:
        fail(400, "invalid_most")
    try:
        save_agent(agent_id, body.online, body.most)
        share()
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"agent_id": agent_id}


@router.post("/tickets", status_code=201)
def add_ticket(body: Ticket):
    """Why the _id is made from the key: two sends of one form then make one document."""
    ticket_id = "t" + body.ticket_key.encode().hex()
    try:
        if tickets.find_one({"_id": ticket_id}) is None:
            try:
                tickets.insert_one({"_id": ticket_id, "seq": next_seq(), "text": body.text, "state": "waiting", "agent": None,
                                    "token": None})
            except DuplicateKeyError:
                pass  # Why: the other send of the form made it
        # Why also for a repeat: the first send may have stopped before it could share.
        share()
        ticket = tickets.find_one({"_id": ticket_id})
    except ConnectionFailure:
        fail(503, "unavailable")
    answer = {"ticket_id": ticket_id}
    # Why not for a waiting ticket: a mark is not a gift yet.
    if ticket["state"] != "waiting" and ticket["agent"] is not None:
        answer["agent_id"] = ticket["agent"]
    return answer


@router.post("/tickets/{ticket_id}/close")
def close_ticket(ticket_id: str):
    """Why the place is freed also on a repeat: the first press may have stopped half way. Removing twice frees once."""
    try:
        ticket = tickets.find_one({"_id": ticket_id})
        if ticket is None:
            fail(404, "not_found")
        while ticket["state"] != "closed":
            # Why the state in the condition: a ticket that is being given must not be overwritten unseen.
            if tickets.update_one({"_id": ticket_id, "state": ticket["state"], "agent": ticket["agent"]},
                                  {"$set": {"state": "closed", "agent": ticket["agent"] if ticket["state"] == "given" else None,
                                            "marked": ticket["agent"]}}).matched_count:
                break
            ticket = tickets.find_one({"_id": ticket_id})
        ticket = tickets.find_one({"_id": ticket_id})
        if ticket.get("marked") is not None:
            take_off(ticket["marked"], ticket_id)
        share()
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"closed": True}


@router.get("/agents/{agent_id}/tickets")
def list_tickets(agent_id: str):
    """Why one read: the agent's document holds the open tickets."""
    try:
        agent = agents.find_one({"_id": agent_id})
    except ConnectionFailure:
        fail(503, "unavailable")
    if agent is None:
        fail(404, "not_found")
    return {"ticket_ids": [t for _, t, _ in sorted(agent["tickets"])]}
