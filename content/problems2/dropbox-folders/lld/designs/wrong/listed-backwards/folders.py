# folders.py -- entries, how they are stored and the rules for moving and deleting. No HTTP here.
import uuid

from katta import OperationalError

# Why: the folder at the top has no row; it can never be moved or deleted.
ROOT = "root"
# Why 5: a try that lost against another change is made again; five in a row do not happen by chance.
TRIES = 5


# Why own exceptions: the rules say what is wrong without knowing about status codes.
class NotFound(Exception):
    pass


class IntoItself(Exception):
    pass


class TooBusy(Exception):
    pass


def marks(values):
    """Why: one %s for each value of a list in a statement."""
    return ", ".join(["%s"] * len(values))


class Chain:
    """Why a class: an entry and every folder above it, (id, name, kind) each, answer what a move asks."""

    def __init__(self, rows):
        """Why nearest first: the walk upwards gives them so. Root has no row."""
        self.rows = rows

    def is_folder(self):
        """Why root too: it is a folder although it has no row."""
        return not self.rows or self.rows[0][2] == "folder"

    def ids(self):
        """Why: the rows to lock, and to see whether an entry is above."""
        return [row[0] for row in self.rows]

    def path_of(self, name):
        """The path of `name` in this folder. Why built from the rows: no path is stored, so a move changes one row only."""
        return "".join("/" + n for _, n, _ in reversed(self.rows)) + "/" + name


class EntryStore:
    """Why a class: it alone talks to the database, so every query is in one place."""

    def __init__(self, db):
        """Why passed in: the server makes the client; the store only uses it."""
        self.db = db

    def transaction(self):
        """Why: the service says which steps happen together or not at all."""
        return self.db.transaction()

    def chain(self, entry_id):
        """The chain of an entry, or None if it is not there. Why one row a level: the rows hold only their own folder."""
        rows = []
        while entry_id != ROOT:
            row = self.db.execute("SELECT name, kind, parent_id FROM entries WHERE id = %s", (entry_id,)).fetchone()
            if row is None:
                return None
            rows.append((entry_id, row[0], row[1]))
            entry_id = row[2]
        return Chain(rows)

    def kind_locked(self, entry_id):
        """The kind of the entry, or None, with its row locked. Why locked: a delete of it waits, or has already won."""
        row = self.db.execute("SELECT kind FROM entries WHERE id = %s FOR UPDATE", (entry_id,)).fetchone()
        return None if row is None else row[0]

    def add(self, entry_id, folder_id, name, kind):
        """Why: the unique index refuses a second entry of this name in the folder."""
        self.db.execute("INSERT INTO entries (id, parent_id, name, kind) VALUES (%s, %s, %s, %s)",
                        (entry_id, folder_id, name, kind))

    def page(self, folder_id, after, limit):
        """(id, name) rows in name order, after the name `after` if given. Why: the unique index serves them in order."""
        query = "SELECT id, name FROM entries WHERE parent_id = %s "
        values = [folder_id]
        if after is not None:
            query += "AND name > %s "
            values.append(after)
        return self.db.execute(query + "ORDER BY name DESC LIMIT %s", (*values, limit)).fetchall()

    def lock(self, ids):
        """The ids that are there, locked. Why in the order of their ids: two moves then wait for each other and never
        block each other for good."""
        locked = self.db.execute("SELECT id FROM entries WHERE id IN (" + marks(ids) + ") ORDER BY id FOR UPDATE",
                                 ids).fetchall()
        return [r[0] for r in locked]

    def put_into(self, entry_id, folder_id, name):
        """Why one row: what is below a folder moves with it."""
        self.db.execute("UPDATE entries SET parent_id = %s, name = %s WHERE id = %s", (folder_id, name, entry_id))

    def exists_locked(self, entry_id):
        """Why locked: nothing can be added into a folder while it is deleted."""
        return self.db.execute("SELECT id FROM entries WHERE id = %s FOR UPDATE", (entry_id,)).fetchone() is not None

    def remove_below(self, entry_id):
        """Deletes the locked entry and all below it, and counts them. Why level by level: one statement for a whole level,
        and a folder is locked before its entries are listed, so nothing can be added unseen."""
        level, count = [entry_id], 0
        while level:
            below = self.db.execute("SELECT id FROM entries WHERE parent_id IN (" + marks(level) + ") FOR UPDATE",
                                    level).fetchall()
            count += self.db.execute("DELETE FROM entries WHERE id IN (" + marks(level) + ")", level).rowcount
            level = [r[0] for r in below]
        return count


class FolderService:
    """Why a class: making, listing, moving and deleting are rules that join several steps of the store."""

    def __init__(self, store):
        """Why passed in: the rules use the store and never the database itself."""
        self.store = store

    def folder_chain(self, folder_id):
        """The chain of a folder. Why here: a missing folder and a file are the same answer."""
        chain = self.store.chain(folder_id)
        if chain is None or not chain.is_folder():
            raise NotFound()
        return chain

    def create(self, folder_id, name, kind):
        """The new entry's id. Why the folder's row is locked: a delete of it waits, or has already won."""
        entry_id = uuid.uuid4().hex
        with self.store.transaction():
            if folder_id != ROOT and self.store.kind_locked(folder_id) != "folder":
                raise NotFound()
            self.store.add(entry_id, folder_id, name, kind)
        return entry_id

    def list_page(self, folder_id, after, limit):
        """Why the folder is checked after the page, and only for an empty one: a page with rows proves the folder is there."""
        rows = self.store.page(folder_id, after, limit)
        if not rows:
            self.folder_chain(folder_id)
        return rows

    def move_once(self, entry_id, folder_id, name):
        """The new path, or None to try again. Why the folders above the target are locked: two moves cannot make a ring."""
        with self.store.transaction():
            above = self.folder_chain(folder_id)
            ids = sorted({entry_id} | set(above.ids()))
            if entry_id not in self.store.lock(ids):
                raise NotFound()
            # Why read again: a move may have finished between the first walk and the locks.
            again = self.folder_chain(folder_id)
            if again.ids() != above.ids():
                return None
            if entry_id in again.ids():
                raise IntoItself()
            self.store.put_into(entry_id, folder_id, name)
            return again.path_of(name)

    def move(self, entry_id, folder_id, name):
        """The new path. Why tried again after a deadlock: the database ended one of two that waited for each other."""
        for _ in range(TRIES):
            try:
                path = self.move_once(entry_id, folder_id, name)
            except OperationalError:
                continue
            if path is not None:
                return path
        raise TooBusy()

    def delete(self, entry_id):
        """The number deleted. Why one transaction: everything below goes at once, or nothing does."""
        for _ in range(TRIES):
            try:
                with self.store.transaction():
                    if not self.store.exists_locked(entry_id):
                        raise NotFound()
                    return self.store.remove_below(entry_id)
            except OperationalError:
                continue
        raise TooBusy()
