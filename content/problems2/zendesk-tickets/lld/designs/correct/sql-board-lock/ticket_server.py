# ticket_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; one locked row makes all sharing of tickets happen one request at a time.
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


def lock():
    """Why an insert first: a lock needs a row, and the first request finds none."""
    db.execute("INSERT INTO board (id) VALUES (1) ON CONFLICT (id) DO NOTHING")
    db.execute("SELECT id FROM board WHERE id = 1 FOR UPDATE")


def share():
    """Gives waiting tickets to free agents, oldest ticket first. Why safe: the caller holds the lock."""
    while True:
        ticket = db.execute("SELECT seq FROM tickets WHERE waiting = TRUE ORDER BY seq LIMIT 1").fetchone()
        if ticket is None:
            return
        agent = db.execute("SELECT agent_id FROM agents WHERE free = TRUE ORDER BY held, agent_id LIMIT 1").fetchone()
        if agent is None:
            return
        db.execute("UPDATE tickets SET agent_id = %s, waiting = FALSE WHERE seq = %s", (agent[0], ticket[0]))
        add_held(agent[0], 1)


def add_held(agent_id, by):
    """Why two statements: `free` must be worked out from the new number."""
    db.execute("UPDATE agents SET held = held + %s WHERE agent_id = %s", (by, agent_id))
    db.execute("UPDATE agents SET free = (online = TRUE AND held < most) WHERE agent_id = %s", (agent_id,))


@router.put("/agents/{agent_id}")
def set_agent(agent_id: str, body: Agent):
    """Why it shares at once: a free place must not stay empty while tickets wait."""
    if not MIN_MOST <= body.most <= MAX_MOST:
        fail(400, "invalid_most")
    try:
        with db.transaction():
            lock()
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
    """Why the key is looked up under the lock: two sends of one form cannot both miss it."""
    try:
        with db.transaction():
            lock()
            row = db.execute("SELECT seq, ticket_id FROM tickets WHERE ticket_key = %s", (body.ticket_key,)).fetchone()
            if row is None:
                seq = db.execute("INSERT INTO tickets (ticket_key, body, waiting, closed) VALUES (%s, %s, TRUE, FALSE) "
                                 "RETURNING seq", (body.ticket_key, body.text)).fetchone()[0]
                ticket_id = f"t{seq}"
                db.execute("UPDATE tickets SET ticket_id = %s WHERE seq = %s", (ticket_id, seq))
                share()
            else:
                seq, ticket_id = row
            agent_id = db.execute("SELECT agent_id FROM tickets WHERE seq = %s", (seq,)).fetchone()[0]
    except OperationalError:
        fail(503, "unavailable")
    answer = {"ticket_id": ticket_id}
    if agent_id is not None:
        answer["agent_id"] = agent_id
    return answer


@router.post("/tickets/{ticket_id}/close")
def close_ticket(ticket_id: str):
    """Why `closed` is checked: a second press must not free a second place."""
    try:
        with db.transaction():
            lock()
            row = db.execute("SELECT agent_id, closed FROM tickets WHERE ticket_id = %s", (ticket_id,)).fetchone()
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
