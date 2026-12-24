# ticket_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents without locks; a ticket is marked for an agent, then put on that agent, by conditional writes.
from katta import APIRouter, BaseModel, HTTPException, ReturnDocument, docs
from katta import ConnectionFailure, DuplicateKeyError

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


def take_off(agent_id, ticket_id):
    """Removes a ticket from an agent, if it is there."""
    while True:
        agent = agents.find_one({"_id": agent_id})
        held = [t for t in agent["tickets"] if t[1] != ticket_id]
        if len(held) == len(agent["tickets"]) or change(agent, held):
            return


def put_on(ticket, agent_id):
    """Finishes the gift of a marked ticket. Why any request may do it: the one that marked it may have stopped."""
    ticket_id = ticket["_id"]
    while True:
        agent = agents.find_one({"_id": agent_id})
        if any(t[1] == ticket_id for t in agent["tickets"]):
            break
        if not agent["online"] or agent["room"] <= 0:
            # Why the mark is taken back: the agent filled up or left before the ticket arrived.
            tickets.update_one({"_id": ticket_id, "state": "waiting", "agent": agent_id}, {"$set": {"agent": None}})
            return
        if change(agent, agent["tickets"] + [[ticket["seq"], ticket_id]]):
            break
    if not tickets.update_one({"_id": ticket_id, "state": "waiting", "agent": agent_id},
                              {"$set": {"state": "given"}}).matched_count:
        now = tickets.find_one({"_id": ticket_id})
        # Why: closed meanwhile, or given to another; then this agent must not keep it.
        if not (now["state"] == "given" and now["agent"] == agent_id):
            take_off(agent_id, ticket_id)


def share():
    """Gives waiting tickets to free agents, oldest first. Why it runs after every change is saved: of a new ticket and a
    new free place, the later one then sees the other."""
    while True:
        ticket = next(iter(tickets.find({"state": "waiting"}).sort([("seq", 1)]).limit(1)), None)
        if ticket is None:
            return
        if ticket["agent"] is None:
            agent = next(iter(agents.find({"online": True, "room": {"$gt": 0}}).sort([("held", 1), ("_id", 1)]).limit(1)), None)
            if agent is None:
                return
            # Why the mark first: two requests cannot then give one ticket to two agents.
            if not tickets.update_one({"_id": ticket["_id"], "state": "waiting", "agent": None},
                                      {"$set": {"agent": agent["_id"]}}).matched_count:
                continue
            put_on(ticket, agent["_id"])
        else:
            put_on(ticket, ticket["agent"])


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
                tickets.insert_one({"_id": ticket_id, "seq": next_seq(), "text": body.text, "state": "waiting", "agent": None})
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
    return {"ticket_ids": [t for _, t in sorted(agent["tickets"])]}
