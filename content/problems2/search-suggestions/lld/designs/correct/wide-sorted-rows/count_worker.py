# count_worker.py -- the worker that counts searched words. Copies are set on the canvas.
# Sample (correct): a wide-column database; the count first, then a new sorted row for each start and the old one removed.
from katta import cql

rows = cql("words_rows")


def count(word, offset):
    """The word's count. Why the offset in the row: a record handed out again is not counted again."""
    row = rows.execute("SELECT n, upto FROM counts WHERE word = %s", (word,)).one()
    if row and row.upto >= offset:
        return row.n
    n = row.n + 1 if row else 1
    # Why no condition: one reader handles all records of a word, one after another.
    rows.execute("INSERT INTO counts (word, n, upto) VALUES (%s, %s, %s)", (word, n, offset))
    return n


def on_message(msg):
    """Why the new row before the old one goes: the word is never missing from a list."""
    word = msg.value["word"]
    n = count(word, msg.offset)
    for i in range(1, len(word) + 1):
        rows.execute("INSERT INTO tops (prefix, n, word) VALUES (%s, %s, %s)", (word[:i], n, word))
        if n > 1:
            rows.execute("DELETE FROM tops WHERE prefix = %s AND n = %s AND word = %s", (word[:i], n - 1, word))
