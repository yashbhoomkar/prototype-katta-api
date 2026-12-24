# invoice_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a key-value table; one conditional write takes the number and holds the invoice until it is copied.
from katta import APIRouter, BaseModel, HTTPException, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
table = kv("invoices")
# Why: the limit of the problem.
MAX_CENTS = 100000000
# Why 10: the checkouts of one shop write at the same time; a loop without an end could never answer.
MAX_TRIES = 10


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Invoice(BaseModel):
    order_id: str
    cents: int


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def get(shop_id, key):
    """Why consistent: an invoice that was just written must be seen."""
    return table.get_item(Key={"shop_id": shop_id, "key": key}, ConsistentRead=True).get("Item")


def put_new(item, condition="attribute_not_exists(shop_id)", extra=None):
    """True if written. Why a condition on every write: nothing that is saved is ever replaced by older data."""
    try:
        table.put_item(Item=item, ConditionExpression=condition, **(extra or {}))
        return True
    except ClientError as e:
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False


def settle(head):
    """Copies the head's invoice to its own items. Why anyone may do it: the writer can stop before it is done."""
    shop_id, number = head["shop_id"], head["last"]
    put_new({"shop_id": shop_id, "key": f"n#{number}", "order_id": head["order_id"], "cents": head["cents"]})
    put_new({"shop_id": shop_id, "key": "o#" + head["order_id"], "number": number})


def number_for(shop_id, order_id, cents):
    """Why the head is settled before the order is looked up: then every earlier invoice can be found."""
    for _ in range(MAX_TRIES):
        head = get(shop_id, "head")
        if head:
            settle(head)
        done = get(shop_id, "o#" + order_id)
        if done:
            return int(done["number"])
        last = int(head["last"]) if head else 0
        new = {"shop_id": shop_id, "key": "head", "last": last + 1, "order_id": order_id, "cents": cents}
        # Why the last number as the condition: it changes with every invoice, so nobody was in between.
        if head is None:
            saved = put_new(new)
        else:
            # Why #last: DynamoDB keeps the word "last" for itself.
            saved = put_new(new, "#last = :last", {"ExpressionAttributeNames": {"#last": "last"}, "ExpressionAttributeValues": {":last": last}})
        if saved:
            settle(new)
            return last + 1
    fail(503, "unavailable")


@router.post("/shops/{shop_id}/invoices", status_code=201)
def write_invoice(shop_id: str, body: Invoice):
    """Why the amount first: a refused invoice must not use a number."""
    if not 1 <= body.cents <= MAX_CENTS:
        fail(400, "invalid_amount")
    try:
        number = number_for(shop_id, body.order_id, body.cents)
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    return {"number": number}


@router.get("/shops/{shop_id}/invoices/{number}")
def show_invoice(shop_id: str, number: int):
    """Why the head too: the newest invoice may not be copied to its own item yet."""
    try:
        invoice = get(shop_id, f"n#{number}")
        if invoice is None:
            head = get(shop_id, "head")
            if head and head["last"] == number:
                invoice = head
            elif head and head["last"] > number:
                # Why again: a newer invoice was written between the two reads, and ours was copied just before it.
                invoice = get(shop_id, f"n#{number}")
    except (ClientError, BotoCoreError):
        fail(503, "unavailable")
    if invoice is None:
        fail(404, "not_found")
    return {"order_id": invoice["order_id"], "cents": int(invoice["cents"])}
