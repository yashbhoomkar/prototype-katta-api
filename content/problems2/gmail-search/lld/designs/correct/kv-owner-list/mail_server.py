# mail_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (correct): key-value; a list of each person's mails by day with their words; a search reads only the mails it shows.
import re
from datetime import date

from katta import APIRouter, BaseModel, HTTPException, Key, kv
from katta import BotoCoreError, ClientError

router = APIRouter()
mails = kv("mails")
entries = kv("entries")
STORE_ERRORS = (ClientError, BotoCoreError)
# Why 50: the page size of the problem.
PAGE = 50


# Why a model: the body is declared as in FastAPI; main.py has already checked its types.
class Mail(BaseModel):
    owner: str
    text: str
    sent_on: str


def fail(status, code):
    """The description's error body, {"error": code}."""
    raise HTTPException(status, detail={"error": code})


def is_day(text):
    """Why the pattern too: other ISO spellings are not the described one."""
    try:
        return bool(re.fullmatch(r"\d{4}-\d{2}-\d{2}", text)) and date.fromisoformat(text) is not None
    except ValueError:
        return False


def words_of(text):
    """The words of a text, each once, small letters. Why sorted: every writer then takes rows in one order."""
    return sorted(set(re.findall(r"[^\W_]+", text.lower())))


def place_of(after):
    """(sent_on, mail_id) the page before ended with, or None for the first page. Why hex: the id may hold any sign."""
    day, _, rest = (after or "").partition(".")
    try:
        return (day, bytes.fromhex(rest).decode()) if is_day(day) else None
    except ValueError:
        return None


def refused(error):
    """True if the write was only refused by its condition."""
    return error.response["Error"]["Code"] == "ConditionalCheckFailedException"


def drop_entry(mail, version):
    """Removes the list entry of the mail's old place. Why the condition: a newer save may have written that entry again."""
    try:
        entries.delete_item(Key={"owner": mail["owner"], "sort": mail["sent_on"] + "#" + mail["mail_id"]},
                            ConditionExpression="attribute_not_exists(ver) OR ver < :v", ExpressionAttributeValues={":v": version})
    except ClientError as e:
        if not refused(e):
            raise


def save(mail_id, body):
    """Why the mail first, and counted up: the list entry then carries the number of the save it came from."""
    words = words_of(body.text)
    # Why aliases: owner and text are reserved words of the store.
    old = mails.update_item(Key={"mail_id": mail_id},
                            UpdateExpression="SET #o = :o, #t = :t, sent_on = :d, words = :w, gone = :g ADD ver :one",
                            ExpressionAttributeNames={"#o": "owner", "#t": "text"},
                            ExpressionAttributeValues={":o": body.owner, ":t": body.text, ":d": body.sent_on, ":w": words,
                                                       ":g": False, ":one": 1},
                            ReturnValues="ALL_OLD").get("Attributes")
    version = int(old["ver"]) + 1 if old else 1
    try:
        # Why the words here: a search then reads no mail that lacks them. Why the condition: of two saves at once, the
        # entry must keep the words of the later one, or the mail could not be found.
        entries.put_item(Item={"owner": body.owner, "sort": body.sent_on + "#" + mail_id, "words": words, "ver": version},
                         ConditionExpression="attribute_not_exists(ver) OR ver < :v", ExpressionAttributeValues={":v": version})
    except ClientError as e:
        if not refused(e):
            raise
    if old and (old["owner"], old["sent_on"]) != (body.owner, body.sent_on):
        drop_entry(old, version)


def remove(mail_id):
    """Why a mark and not a removal of the mail: the count of its saves goes on. The list entry goes, so that later
    searches do not read this mail."""
    try:
        mail = mails.update_item(Key={"mail_id": mail_id}, UpdateExpression="SET gone = :t ADD ver :one",
                                 ConditionExpression="attribute_exists(mail_id)",
                                 ExpressionAttributeValues={":t": True, ":one": 1}, ReturnValues="ALL_NEW")["Attributes"]
    except ClientError as e:
        if not refused(e):
            raise
        return
    drop_entry(mail, int(mail["ver"]))


def matches(mail_id, owner, words, day):
    """True if the mail as it is now has all the words. Why still asked for the mails that are shown: an entry may be left
    of an older day, of another owner or of a deleted mail."""
    mail = mails.get_item(Key={"mail_id": mail_id}, ConsistentRead=True).get("Item")
    return bool(mail) and not mail["gone"] and mail["owner"] == owner and mail["sent_on"] == day and set(words) <= set(mail["words"])


def find(owner, words, first, last, after, most):
    """[(sent_on, mail_id)], newest first. Why the person's list is gone through: one person has few of the billion mails,
    and a save then writes two items however long the mail is."""
    # Why "~": it sorts after "#", so the last day is counted whole.
    upper = last + "~"
    if after:
        upper = min(upper, after[0] + "#" + after[1])
    result = []
    if upper < first:
        return result
    wanted = {"KeyConditionExpression": Key("owner").eq(owner) & Key("sort").between(first, upper), "ScanIndexForward": False}
    while True:
        page = entries.query(**wanted)
        for item in page["Items"]:
            day, _, mail_id = item["sort"].partition("#")
            if after and (day, mail_id) >= after:
                continue
            # Why the entry's words first: only a mail that will be shown is then read, however rare the word.
            if set(words) <= set(item["words"]) and matches(mail_id, owner, words, day):
                result.append((day, mail_id))
                if len(result) == most:
                    return result
        if "LastEvaluatedKey" not in page:
            return result
        wanted["ExclusiveStartKey"] = page["LastEvaluatedKey"]


@router.put("/mails/{mail_id}")
def save_mail(mail_id: str, body: Mail):
    """Why the day is checked first: nothing is saved for a mail that is refused."""
    if not is_day(body.sent_on):
        fail(400, "invalid_day")
    try:
        save(mail_id, body)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"mail_id": mail_id}


@router.delete("/mails/{mail_id}")
def delete_mail(mail_id: str):
    """Why no error for an unknown id: a repeat of a delete gives the same answer."""
    try:
        remove(mail_id)
    except STORE_ERRORS:
        fail(503, "unavailable")
    return {"deleted": True}


@router.post("/search")
def search(body: dict):
    """Why a plain dict: "from" is a word of Python, so no model field can carry that name."""
    words = words_of(" ".join(body["words"]))
    if not words:
        fail(400, "no_words")
    if not (is_day(body["from"]) and is_day(body["to"])):
        fail(400, "invalid_day")
    try:
        # Why one more than a page: it says whether there is a next page.
        rows = find(body["owner"], words, body["from"], body["to"], place_of(body.get("after")), PAGE + 1)
    except STORE_ERRORS:
        fail(503, "unavailable")
    after = "end"
    if len(rows) > PAGE:
        day, mail_id = rows[PAGE - 1]
        after = day + "." + mail_id.encode().hex()
    return {"mail_ids": [mail_id for _, mail_id in rows[:PAGE]], "next": after}
