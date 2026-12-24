# role_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): documents; one for each role, member and rule; each answer is kept in Redis for 4 seconds.
import json

from katta import APIRouter, BaseModel, HTTPException, docs, redis
from katta import ConnectionFailure, RedisError

router = APIRouter()
roles_of = docs("roles")
members = docs("members")
denies = docs("denies")
cache = redis("role_cache")
STORE_ERRORS = (ConnectionFailure,)

# Why in this order: allow and deny are answered in it.
PERMISSIONS = ("read", "write", "delete")


# Why models: the bodies are declared as in FastAPI; main.py has already checked their types.
class Role(BaseModel):
    allow: list


class MemberRoles(BaseModel):
    roles: list


class Deny(BaseModel):
    role: str
    deny: list


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def ordered(names):
    """Each known permission once, in the order of PERMISSIONS."""
    return [p for p in PERMISSIONS if p in names]


def permissions(names):
    """Why checked here: main.py does not type the items of a list, and nothing unknown may be saved."""
    if any(p not in PERMISSIONS for p in names):
        fail(400, "unknown_permission")
    return ordered(names)


def unique(roles):
    """Why in the order sent: that is how they are answered."""
    if any(not isinstance(r, str) for r in roles):
        fail(404, "role_not_found")
    return list(dict.fromkeys(roles))


# Why 4 seconds: a change must count within 5, and a kept answer is never older than this.
KEEP_S = 4


def key(server_id, person_id, channel, action):
    """Why JSON: different names can never give the same key."""
    return "may:" + json.dumps([server_id, person_id, channel, action])


def kept(name):
    """Why a failing cache is passed over: the store has the answer."""
    try:
        return cache.get(name)
    except RedisError:
        return None


def keep(name, allowed):
    try:
        cache.set(name, "1" if allowed else "0", ex=KEEP_S)
    except RedisError:
        pass  # Why: the next question reads the store


def name_of(*parts):
    """Why JSON: different names can never give the same id."""
    return json.dumps(parts)


def role_exists(server_id, roles):
    """Why one query for all: no query for each role. Why safe before the write: a role is never removed."""
    found = list(roles_of.find({"_id": {"$in": [name_of(server_id, r) for r in roles]}}))
    return len(found) == len(roles)


@router.put("/servers/{server_id}/roles/{role}")
def set_role(server_id: str, role: str, body: Role):
    """Why one upsert: the role is new or replaced in one step."""
    allow = permissions(body.allow)
    try:
        roles_of.update_one({"_id": name_of(server_id, role)}, {"$set": {"allow": allow}}, upsert=True)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"allow": allow}


@router.put("/servers/{server_id}/members/{person_id}/roles")
def set_member(server_id: str, person_id: str, body: MemberRoles):
    """Why one document: two changes at once cannot leave a mix of both."""
    roles = unique(body.roles)
    try:
        if not role_exists(server_id, roles):
            fail(404, "role_not_found")
        members.update_one({"_id": name_of(server_id, person_id)}, {"$set": {"roles": roles}}, upsert=True)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"roles": roles}


@router.put("/servers/{server_id}/channels/{channel}/deny")
def set_deny(server_id: str, channel: str, body: Deny):
    """Why one upsert: an empty list is saved too, and denies nothing."""
    deny = ordered(body.deny)
    try:
        if not role_exists(server_id, [body.role]):
            fail(404, "role_not_found")
        denies.update_one({"_id": name_of(server_id, channel, body.role)}, {"$set": {"deny": deny}}, upsert=True)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"deny": deny}


def check(server_id, channel, person_id, action):
    """Why three reads by id: the member, then all their roles at once and all rules of the channel for them."""
    member = members.find_one({"_id": name_of(server_id, person_id)})
    mine = member["roles"] if member else []
    if not mine:
        return False
    allows = any(action in r["allow"] for r in roles_of.find({"_id": {"$in": [name_of(server_id, r) for r in mine]}}))
    if not allows:
        return False
    rules = denies.find({"_id": {"$in": [name_of(server_id, channel, r) for r in mine]}})
    return not any(action in rule["deny"] for rule in rules)


@router.get("/servers/{server_id}/channels/{channel}/may/{person_id}/{action}")
def may(server_id: str, channel: str, person_id: str, action: str):
    """Why the cache first: nearly every request is this question, and the same one comes again and again."""
    name = key(server_id, person_id, channel, action)
    hit = kept(name)
    if hit is not None:
        return {"allowed": hit in ("1", b"1")}
    try:
        allowed = check(server_id, channel, person_id, action)
    except STORE_ERRORS:
        fail(503, "unavailable")
    keep(name, allowed)
    return {"allowed": allowed}
