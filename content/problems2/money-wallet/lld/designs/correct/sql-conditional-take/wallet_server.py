# wallet_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): SQL; an update takes the money only while enough is there, in the transaction that adds it.
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("wallet_db")


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Wallet(BaseModel):
    customer_id: str = Field(min_length=1, max_length=64)
    opening_cents: int = Field(ge=0, le=1000000)


class Transfer(BaseModel):
    to_wallet_id: str = Field(min_length=1, max_length=64)
    amount_cents: int = Field(ge=1, le=1000000)
    request_key: str = Field(min_length=1, max_length=64)


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


class Refused(Exception):
    """Why an exception: leaving the transaction with it takes back what was already written."""

    def __init__(self, status, code):
        super().__init__(code)
        self.status, self.code = status, code


def old_transfer(wallet_id, request_key):
    """(transfer_id, amount) of this key, or None."""
    return db.execute("SELECT transfer_id, amount_cents FROM transfers WHERE from_wallet_id = %s AND request_key = %s",
                      (wallet_id, request_key)).fetchone()


def move(wallet_id, body):
    """(transfer_id, amount). Why one transaction: a refusal after the first write takes it back."""
    with db.transaction():
        transfer_id = "t-" + uuid.uuid4().hex
        # Why the transfer first: its key stops a repeat before any money is touched.
        new = db.execute("INSERT INTO transfers (from_wallet_id, request_key, transfer_id, to_wallet_id, amount_cents) "
                         "VALUES (%s, %s, %s, %s, %s) ON CONFLICT (from_wallet_id, request_key) DO NOTHING",
                         (wallet_id, body.request_key, transfer_id, body.to_wallet_id, body.amount_cents)).rowcount
        if not new:
            return tuple(old_transfer(wallet_id, body.request_key))
        found = db.execute("SELECT wallet_id FROM wallets WHERE wallet_id IN (%s, %s)",
                           (wallet_id, body.to_wallet_id)).fetchall()
        if len(found) < len({wallet_id, body.to_wallet_id}):
            raise Refused(404, "not_found")
        # Why in the order of the ids: two friends who pay each other then never wait for each other in a circle.
        for one, change in sorted([(wallet_id, -body.amount_cents), (body.to_wallet_id, body.amount_cents)]):
            if change < 0:
                # Why the condition in the update: two transfers cannot both take the last money.
                if not db.execute("UPDATE wallets SET balance_cents = balance_cents - %s "
                                  "WHERE wallet_id = %s AND balance_cents >= %s",
                                  (body.amount_cents, one, body.amount_cents)).rowcount:
                    raise Refused(409, "not_enough_money")
            else:
                db.execute("UPDATE wallets SET balance_cents = balance_cents + %s WHERE wallet_id = %s", (change, one))
        return transfer_id, body.amount_cents


@router.post("/wallets", status_code=201)
def open_wallet(body: Wallet):
    """Why: a new wallet with its opening money; 201."""
    wallet_id = "w-" + uuid.uuid4().hex
    # Why 503: a database that cannot be reached is not the caller's mistake.
    try:
        db.execute("INSERT INTO wallets (wallet_id, customer_id, balance_cents) VALUES (%s, %s, %s)",
                   (wallet_id, body.customer_id, body.opening_cents))
    except OperationalError:
        fail(503, "unavailable")
    return {"wallet_id": wallet_id, "balance_cents": body.opening_cents}


@router.post("/wallets/{wallet_id}/transfers", status_code=201)
def send_money(wallet_id: str, body: Transfer):
    """Why: the money moves once for a request_key; 201, 404 or 409."""
    try:
        transfer_id, amount = move(wallet_id, body)
    except Refused as no:
        fail(no.status, no.code)
    except OperationalError:
        fail(503, "unavailable")
    return {"transfer_id": transfer_id, "amount_cents": amount}


@router.get("/wallets/{wallet_id}")
def read_wallet(wallet_id: str):
    """Why one row: the balance is kept, not added up."""
    try:
        row = db.execute("SELECT balance_cents FROM wallets WHERE wallet_id = %s", (wallet_id,)).fetchone()
    except OperationalError:
        fail(503, "unavailable")
    if row is None:
        fail(404, "not_found")
    return {"wallet_id": wallet_id, "balance_cents": row[0]}
