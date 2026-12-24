# ticket_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; no lock over everything; each change is saved first, then pairs are matched one short transaction at a time.
from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("ticket_db")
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


def give_one():
    """Gives the oldest waiting ticket to the freest agent; False if there is no such pair.
    Why the agent is locked before the ticket: every caller locks in this order, so none wait for each other."""
    with db.transaction():
        # Why this order: the fewest open tickets, then the lowest agent_id, as the description says.
        freest = "SELECT agent_id FROM agents WHERE free = TRUE ORDER BY held, agent_id LIMIT 1"
        agent = db.execute(freest + " FOR UPDATE").fetchone()
        if agent is None:
            return False
        # Why asked again: this may have waited for the lock while another gift changed who has the fewest.
        # Then the lock is let go and the choice made anew.
        now = db.execute(freest).fetchone()
        if now is None or now[0] != agent[0]:
            return True
        ticket = db.execute("SELECT seq FROM tickets WHERE waiting = TRUE ORDER BY seq LIMIT 1 FOR UPDATE").fetchone()
        if ticket is None:
            return False
        db.execute("UPDATE tickets SET agent_id = %s, waiting = FALSE WHERE seq = %s", (agent[0], ticket[0]))
        add_held(agent[0], 1)
        return True


def share():
    """Why it is called after the change was committed: of a new ticket and a new free place, the later one
    then sees the other, so no ticket is left waiting."""
    while give_one():
        pass


def add_held(agent_id, by):
    """Why two statements: `free` must be worked out from the new number."""
    db.execute("UPDATE agents SET held = held + %s WHERE agent_id = %s", (by, agent_id))
    db.execute("UPDATE agents SET free = (online = TRUE AND held < most) WHERE agent_id = %s", (agent_id,))


@router.put("/agents/{agent_id}")
def set_agent(agent_id: str, body: Agent):
    """Why it shares afterwards: a free place must not stay empty while tickets wait."""
    if not MIN_MOST <= body.most <= MAX_MOST:
        fail(400, "invalid_most")
    try:
        with db.transaction():
            db.execute("INSERT INTO agents (agent_id, online, most, held, free) VALUES (%s, %s, %s, 0, FALSE) "
                       "ON CONFLICT (agent_id) DO UPDATE SET online = EXCLUDED.online, most = EXCLUDED.most",
                       (agent_id, body.online, body.most))
            add_held(agent_id, 0)
        share()
    except OperationalError:
        fail(503, "unavailable")
    return {"agent_id": agent_id}


@router.post("/tickets", status_code=201)
def add_ticket(body: Ticket):
    """Why the unique key decides: of two sends of one form only one inserts a row."""
    try:
        with db.transaction():
            row = db.execute("INSERT INTO tickets (ticket_key, body, waiting, closed) VALUES (%s, %s, TRUE, FALSE) "
                             "ON CONFLICT (ticket_key) DO NOTHING RETURNING seq", (body.ticket_key, body.text)).fetchone()
            if row is not None:
                db.execute("UPDATE tickets SET ticket_id = %s WHERE seq = %s", (f"t{row[0]}", row[0]))
        # Why also for a repeat: the first send may have stopped before it could share.
        share()
        ticket_id, agent_id = db.execute("SELECT ticket_id, agent_id FROM tickets WHERE ticket_key = %s",
                                         (body.ticket_key,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    answer = {"ticket_id": ticket_id}
    if agent_id is not None:
        answer["agent_id"] = agent_id
    return answer


@router.post("/tickets/{ticket_id}/close")
def close_ticket(ticket_id: str):
    """Why the ticket's row is locked: of two presses only one frees the place."""
    try:
        with db.transaction():
            row = db.execute("SELECT agent_id, closed FROM tickets WHERE ticket_id = %s FOR UPDATE", (ticket_id,)).fetchone()
            if row is None:
                fail(404, "not_found")
            agent_id, closed = row
            if not closed:
                db.execute("UPDATE tickets SET closed = TRUE, waiting = FALSE WHERE ticket_id = %s", (ticket_id,))
                if agent_id is not None:
                    add_held(agent_id, -1)
        share()
    except OperationalError:
        fail(503, "unavailable")
    return {"closed": True}


@router.get("/agents/{agent_id}/tickets")
def list_tickets(agent_id: str):
    """Why no lock: a look changes nothing, and each answered change is committed."""
    try:
        if db.execute("SELECT 1 FROM agents WHERE agent_id = %s", (agent_id,)).fetchone() is None:
            fail(404, "not_found")
        rows = db.execute("SELECT ticket_id FROM tickets WHERE agent_id = %s AND closed = FALSE ORDER BY seq", (agent_id,)).fetchall()
    except OperationalError:
        fail(503, "unavailable")
    return {"ticket_ids": [r[0] for r in rows]}
