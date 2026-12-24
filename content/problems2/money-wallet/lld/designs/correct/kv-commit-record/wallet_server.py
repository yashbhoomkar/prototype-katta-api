# wallet_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value tables without transactions; a transfer counts from the one write that commits it.
import uuid

from katta import APIRouter, BaseModel, Field, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
wallets = kv("wallets")
transfers = kv("transfers")
keys = kv("keys")
# Why 30: many transfers of one wallet at the same moment each need a new try.
MAX_TRIES = 30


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


def wrote(call, **how):
    """True if the conditional write was done. Why raise otherwise: real store errors become 503."""
    try:
        call(**how)
        return True
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False


def get(table, **key):
    """One item or None. Why consistent: a decision must not rest on an old copy."""
    return table.get_item(Key=key, ConsistentRead=True).get("Item")


def state_of(transfer_id):
    return get(transfers, transfer_id=transfer_id)["state"]


def save(wallet):
    """True if saved. Why the version: the wallet must not have changed since it was read."""
    version = wallet["version"]
    wallet["version"] = version + 1
    return wrote(wallets.put_item, Item=wallet, ConditionExpression="version = :v",
                 ExpressionAttributeValues={":v": version})


def money(wallet):
    """(what the balance shows, what can be sent). Why: a transfer that is not committed yet adds nothing,
    but the money it takes is already set aside."""
    shown = free = wallet["balance"]
    for name, change in wallet["holds"].items():
        state = state_of(name.split(":")[1])
        if state == "committed":
            shown, free = shown + change, free + change
        elif state == "pending" and change < 0:
            free += change
    return int(shown), int(free)


def push_waiting(wallet):
    """True if the wallet had money set aside by an unfinished transfer, which is now finished."""
    waiting = [name.split(":")[1] for name, change in wallet["holds"].items() if change < 0]
    waiting = [t for t in (get(transfers, transfer_id=i) for i in waiting) if t["state"] == "pending"]
    for transfer in waiting:
        push(transfer)
    return bool(waiting)


def note(transfer, side, wallet_id, change):
    """True once the wallet holds its half; False if the sender has too little or the transfer is over."""
    name = f"{side}:{transfer['transfer_id']}"
    for _ in range(MAX_TRIES):
        wallet = get(wallets, wallet_id=wallet_id)
        # Why the state after the wallet: a transfer settled since then has changed the wallet's version.
        if state_of(transfer["transfer_id"]) != "pending":
            return False
        if name in wallet["holds"]:
            return True
        if change < 0 and money(wallet)[1] < -change:
            # Why push the others first: money set aside by a transfer whose server died would stay held until a
            # repeat that may never come; finished, it is either gone or free again, and the look below is true.
            if push_waiting(wallet):
                continue
            if finish(transfer["transfer_id"], "aborted"):
                return False
            continue
        wallet["holds"][name] = change
        if save(wallet):
            return True
    fail(503, "unavailable")


def settle(transfer, side, wallet_id, state):
    """Moves a finished transfer out of the wallet's holds and into its balance. Why no read: the state no longer
    changes, and the condition lets only the first request do it."""
    change = 0
    if state == "committed":
        change = -transfer["amount"] if side == "out" else transfer["amount"]
    wrote(wallets.update_item, Key={"wallet_id": wallet_id},
          UpdateExpression="SET balance = balance + :c, version = version + :one REMOVE #h.#n",
          ConditionExpression="attribute_exists(#h.#n)",
          ExpressionAttributeNames={"#h": "holds", "#n": f"{side}:{transfer['transfer_id']}"},
          ExpressionAttributeValues={":c": change, ":one": 1})


def finish(transfer_id, state):
    """True if this write ended the transfer. Why from pending only: it ends once, one way."""
    return wrote(transfers.update_item, Key={"transfer_id": transfer_id}, UpdateExpression="SET #s = :new",
                 ConditionExpression="#s = :p", ExpressionAttributeNames={"#s": "state"},
                 ExpressionAttributeValues={":new": state, ":p": "pending"})


def push(transfer):
    """"committed" or "aborted". Why any request may do it: a repeat finishes a transfer that stopped half way."""
    sides = (("out", transfer["from"], -transfer["amount"]), ("in", transfer["to"], transfer["amount"]))
    # Why this write alone: from here on both balances show the transfer.
    if all(note(transfer, *side) for side in sides) and finish(transfer["transfer_id"], "committed"):
        state = "committed"
    else:
        state = state_of(transfer["transfer_id"])
    for side, wallet_id, _ in sides:
        settle(transfer, side, wallet_id, state)
    return state


def move(wallet_id, body):
    """((transfer_id, amount), None) or (None, (status, code))."""
    for _ in range(MAX_TRIES):
        key = {"wallet_id": wallet_id, "request_key": body.request_key, "transfer_id": "t-" + uuid.uuid4().hex,
               "to": body.to_wallet_id, "amount": body.amount_cents}
        transfer = {"transfer_id": key["transfer_id"], "from": wallet_id, "to": key["to"], "amount": key["amount"],
                    "state": "pending"}
        both = get(wallets, wallet_id=wallet_id) and get(wallets, wallet_id=body.to_wallet_id)
        # Why the write before any read of the key: most transfers are new, and a repeat is told by the condition.
        if not (both and wrote(keys.put_item, Item=key, ConditionExpression="attribute_not_exists(wallet_id)")):
            key = get(keys, wallet_id=wallet_id, request_key=body.request_key)
            if key is None:
                if not both:
                    return None, (404, "not_found")
                continue
            transfer = get(transfers, transfer_id=key["transfer_id"]) or {
                "transfer_id": key["transfer_id"], "from": wallet_id, "to": key["to"], "amount": key["amount"],
                "state": "pending"}
        if transfer["state"] == "pending":
            wrote(transfers.put_item, Item=transfer, ConditionExpression="attribute_not_exists(transfer_id)")
            state = push(transfer)
        else:
            state = transfer["state"]
            # Why here too: a request that stopped after the commit left the money in the holds.
            settle(transfer, "out", wallet_id, state)
            settle(transfer, "in", transfer["to"], state)
        if state == "committed":
            return (key["transfer_id"], int(key["amount"])), None
        # Why forgotten: a refused transfer may be tried again with the same key.
        wrote(keys.delete_item, Key={"wallet_id": wallet_id, "request_key": body.request_key},
              ConditionExpression="transfer_id = :t", ExpressionAttributeValues={":t": key["transfer_id"]})
        return None, (409, "not_enough_money")
    return None, (503, "unavailable")


@router.post("/wallets", status_code=201)
def open_wallet(body: Wallet):
    """Why: a new wallet with its opening money; 201."""
    wallet_id = "w-" + uuid.uuid4().hex
    try:
        wallets.put_item(Item={"wallet_id": wallet_id, "customer_id": body.customer_id, "balance": body.opening_cents,
                               "version": 1, "holds": {}})
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"wallet_id": wallet_id, "balance_cents": body.opening_cents}


@router.post("/wallets/{wallet_id}/transfers", status_code=201)
def send_money(wallet_id: str, body: Transfer):
    """Why: the money moves once for a request_key; 201, 404 or 409."""
    try:
        done, no = move(wallet_id, body)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if no:
        fail(*no)
    return {"transfer_id": done[0], "amount_cents": done[1]}


@router.get("/wallets/{wallet_id}")
def read_wallet(wallet_id: str):
    """Why: the kept balance and the committed transfers that are not moved into it yet."""
    try:
        wallet = get(wallets, wallet_id=wallet_id)
        shown = money(wallet)[0] if wallet else 0
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if wallet is None:
        fail(404, "not_found")
    return {"wallet_id": wallet_id, "balance_cents": shown}
