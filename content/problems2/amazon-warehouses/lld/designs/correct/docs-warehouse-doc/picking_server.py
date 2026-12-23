# picking_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): a document for each warehouse; one conditional update takes every product of an order at once.
from katta import APIRouter, BaseModel, Field, HTTPException, docs
from katta import ConnectionFailure, DuplicateKeyError

router = APIRouter()
warehouses = docs("warehouses")
orders = docs("orders")
# Why 20: a warehouse that lost a race is looked for again; a loop without an end could never answer.
MAX_TRIES = 20
# Why: the limit of the problem.
MAX_COUNT = 1000000
# Why 20: the limit of the problem.
MAX_NEEDS = 20


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Count(BaseModel):
    count: int


class Order(BaseModel):
    order_key: str = Field(min_length=1, max_length=64)
    # Why a plain list: needs_ok looks at each entry.
    needs: list


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def needs_ok(needs):
    """Why all before any write: 1 to 20 products, each once, each with a count of 1 to 1,000."""
    return 1 <= len(needs) <= MAX_NEEDS and all(
        isinstance(n, dict) and isinstance(n.get("product"), str) and 1 <= len(n["product"]) <= 64
        and isinstance(n.get("count"), int) and 1 <= n["count"] <= 1000 for n in needs
    ) and len({n["product"] for n in needs}) == len(needs)


def field(text):
    """Why hex: a name may hold a dot or a dollar sign, which mean something in a field name."""
    return text.encode().hex()


def find_warehouse(needs, not_this):
    """Why the database filters: only the first warehouse with enough of everything is sent back."""
    query = {"products": needs[0]["product"]}
    for n in needs:
        query["stock." + field(n["product"])] = {"$gte": n["count"]}
    if not_this:
        query["_id"] = {"$ne": not_this}
    for found in warehouses.find(query, {"_id": 1}).sort("_id", 1).limit(1):
        return found["_id"]
    return None


def taken(warehouse_id, key):
    """The (product field, count) pairs this order took here, or None if it took nothing."""
    doc = warehouses.find_one({"_id": warehouse_id}, {"orders." + key: 1})
    return (doc or {}).get("orders", {}).get(key)


def take(warehouse_id, key, turn, needs):
    """True if every product was taken. Why one update: a document changes in one step, so all or none."""
    # Why `left`: a slow request must not take from a warehouse that the order has moved away from.
    query = {"_id": warehouse_id, "orders." + key: {"$exists": False}, "left." + key: {"$not": {"$gte": turn}}}
    change, mine = {}, []
    for n in needs:
        query["stock." + field(n["product"])] = {"$gte": n["count"]}
        change["stock." + field(n["product"])] = -n["count"]
        mine.append([field(n["product"]), n["count"]])
    # Why the pieces are remembered beside the counts: a release gives back exactly what this update took.
    return warehouses.update_one(query, {"$inc": change, "$set": {"orders." + key: mine}}).matched_count == 1


def make(body):
    """The reservation of this order, or None if no warehouse has all."""
    key = field(body.order_key)
    for _ in range(MAX_TRIES):
        claim = orders.find_one({"_id": key})
        if claim is None:
            warehouse_id = find_warehouse(body.needs, None)
            if warehouse_id is None:
                # Why read once more: the same order may have taken the last pieces just now.
                if orders.find_one({"_id": key}) is None:
                    return None
                continue
            # Why the order names its warehouse first: two requests of one order must not take in two warehouses.
            try:
                orders.insert_one({"_id": key, "warehouse": warehouse_id, "turn": 1})
            except DuplicateKeyError:
                continue
            claim = {"warehouse": warehouse_id, "turn": 1}
        warehouse_id, turn = claim["warehouse"], claim["turn"]
        answer = {"reservation_id": key, "warehouse_id": warehouse_id}
        if taken(warehouse_id, key) or take(warehouse_id, key, turn, body.needs):
            return answer
        if taken(warehouse_id, key):
            return answer
        other = find_warehouse(body.needs, warehouse_id)
        if other is None:
            return None
        # Why mark the old one first: after this, no late request can still take there.
        gone = warehouses.update_one({"_id": warehouse_id, "orders." + key: {"$exists": False}},
                                     {"$set": {"left." + key: turn}})
        if gone.matched_count:
            orders.update_one({"_id": key, "turn": turn}, {"$set": {"warehouse": other, "turn": turn + 1}})
    raise HTTPException(503, detail={"error": "unavailable"})


def give_back(key):
    """True if there is such a reservation. Why the condition on `released`: the pieces go back only once."""
    claim = orders.find_one({"_id": key})
    mine = None if claim is None else taken(claim["warehouse"], key)
    if mine is None:
        return False
    change = {"stock." + product: count for product, count in mine}
    warehouses.update_one({"_id": claim["warehouse"], "released." + key: {"$exists": False}},
                          {"$inc": change, "$set": {"released." + key: True}})
    return True


@router.put("/warehouses/{warehouse_id}/stock/{product}")
def set_stock(warehouse_id: str, product: str, body: Count):
    """Why: the free count of one product is replaced; 200 or 400."""
    if not 0 <= body.count <= MAX_COUNT:
        fail(400, "invalid_count")
    try:
        warehouses.update_one({"_id": warehouse_id}, {"$set": {"stock." + field(product): body.count}}, upsert=True)
        # Why only if missing: the list feeds the index and must hold each product once.
        warehouses.update_one({"_id": warehouse_id, "products": {"$ne": product}}, {"$push": {"products": product}})
    except ConnectionFailure:
        fail(503, "unavailable")
    return {"count": body.count}


@router.post("/reservations", status_code=201)
def reserve(body: Order):
    """Why: all products from one warehouse or none; 201 or 409."""
    if not needs_ok(body.needs):
        fail(422, "invalid_needs")
    try:
        answer = make(body)
    except ConnectionFailure:
        fail(503, "unavailable")
    if answer is None:
        fail(409, "no_warehouse_has_all")
    return answer


@router.delete("/reservations/{reservation_id}")
def release(reservation_id: str):
    """Why: the pieces become free again, once; 200 or 404."""
    try:
        found = give_back(reservation_id)
    except ConnectionFailure:
        fail(503, "unavailable")
    if not found:
        fail(404, "not_found")
    return {"released": True}


@router.get("/warehouses/{warehouse_id}/stock/{product}")
def show_stock(warehouse_id: str, product: str):
    """Why: one field of one document."""
    name = field(product)
    try:
        doc = warehouses.find_one({"_id": warehouse_id}, {"stock." + name: 1})
    except ConnectionFailure:
        fail(503, "unavailable")
    count = (doc or {}).get("stock", {}).get(name)
    if count is None:
        fail(404, "not_found")
    return {"count": count}
