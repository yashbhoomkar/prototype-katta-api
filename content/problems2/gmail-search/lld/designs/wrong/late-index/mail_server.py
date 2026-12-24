# mail_server.py -- the server's handlers. Copies are set on the canvas.
# Sample (wrong): An older change reaches the search after the delete.
import json
import re
from datetime import date

from katta import APIRouter, BaseModel, HTTPException, sql
from katta import OperationalError

router = APIRouter()
db = sql("mail_db")
STORE_ERRORS = (OperationalError,)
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


def clear(mail_id):
    """Takes all words of a mail out of the search."""
    db.execute("DELETE FROM words WHERE mail_id = %s", (mail_id,))


def save(mail_id, body):
    """Why the mail's row is written first: it locks the mail, so two changes of it take turns."""
    with db.transaction():
        db.execute("INSERT INTO mails (mail_id, owner, body, sent_on, gone) VALUES (%s, %s, %s, %s, FALSE) "
                   "ON CONFLICT (mail_id) DO UPDATE SET owner = EXCLUDED.owner, body = EXCLUDED.body, "
                   "sent_on = EXCLUDED.sent_on, gone = FALSE", (mail_id, body.owner, body.text, body.sent_on))
    with db.transaction():
        clear(mail_id)
        words = words_of(body.text)
        if words:
            # Why one statement: a long mail has hundreds of words.
            places = ", ".join(["(%s, %s, %s, %s)"] * len(words))
            db.execute("INSERT INTO words (owner, word, sent_on, mail_id) VALUES " + places,
                       [value for word in words for value in (body.owner, word, body.sent_on, mail_id)])


def remove(mail_id):
    """Why the row stays, marked: a change that waits for it must find it."""
    with db.transaction():
        if db.execute("UPDATE mails SET gone = TRUE WHERE mail_id = %s AND gone = FALSE", (mail_id,)).rowcount:
            clear(mail_id)


def find(owner, words, first, last, after, most):
    """[(sent_on, mail_id)], newest first. Why HAVING: a mail matches when it has a row for every word."""
    marks = ", ".join(["%s"] * len(words))
    sql_text = f"SELECT sent_on, mail_id FROM words WHERE owner = %s AND word IN ({marks}) AND sent_on BETWEEN %s AND %s"
    values = [owner, *words, first, last]
    if after:
        sql_text += " AND (sent_on < %s OR (sent_on = %s AND mail_id < %s))"
        values += [after[0], after[0], after[1]]
    sql_text += " GROUP BY sent_on, mail_id HAVING COUNT(*) = %s ORDER BY sent_on DESC, mail_id DESC LIMIT %s"
    return [tuple(row) for row in db.execute(sql_text, [*values, len(words), most]).fetchall()]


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
