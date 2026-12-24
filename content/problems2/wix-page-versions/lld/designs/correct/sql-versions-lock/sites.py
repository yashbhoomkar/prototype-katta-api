# sites.py -- a site's draft and versions, how they are stored and the rules of saving and publishing. No HTTP here.
import json

from katta import RedisError

# Why 30: a publish must show within 60 seconds.
CACHE_S = 30
# Why these two: the limits of the problem.
MAX_BLOCKS = 100
MAX_BLOCK = 500


# Why own exceptions: the rules say what is wrong without knowing about status codes.
class NotFound(Exception):
    pass


class DraftChanged(Exception):
    pass


def blocks_ok(blocks):
    """Why in code: the list may hold anything until it is looked at."""
    return len(blocks) <= MAX_BLOCKS and all(isinstance(b, str) and len(b) <= MAX_BLOCK for b in blocks)


class Site:
    """Why a class: the row of a site, and what its version numbers mean, in one place."""

    def __init__(self, draft_version, based_on, draft, page_version):
        """Why these four: the draft, the version it was made from, and the number of the live page."""
        self.draft_version = draft_version
        self.based_on = based_on
        self.draft = draft
        self.page_version = page_version

    def is_repeat(self, based_on, text):
        """Why: the same save sent again (its answer was lost) is not a conflict."""
        return bool(self.draft_version) and self.based_on == based_on and self.draft == text

    def next_page_version(self):
        """Why one more: a version is never written twice."""
        return self.page_version + 1


class SiteStore:
    """Why a class: it alone talks to the database and the cache."""

    def __init__(self, db, cache):
        """Why passed in: the server makes the clients; the store only uses them."""
        self.db = db
        self.cache = cache

    def transaction(self):
        """Why: the service says which steps happen together or not at all."""
        return self.db.transaction()

    def make_row(self, site_id):
        """Why DO NOTHING: the row to lock then exists, also for a new site."""
        self.db.execute("INSERT INTO sites (site_id, draft_version, based_on, draft, page_version) "
                        "VALUES (%s, 0, 0, '', 0) ON CONFLICT (site_id) DO NOTHING", (site_id,))

    def lock(self, site_id):
        """The site, its row locked, or None. Why: writers of one site take turns."""
        row = self.db.execute("SELECT draft_version, based_on, draft, page_version FROM sites WHERE site_id = %s "
                              "FOR UPDATE", (site_id,)).fetchone()
        return None if row is None else Site(*row)

    def set_draft(self, site_id, version, based_on, text):
        """Why: the version it came from is kept too, to know a repeat."""
        self.db.execute("UPDATE sites SET draft_version = %s, based_on = %s, draft = %s WHERE site_id = %s",
                        (version, based_on, text, site_id))

    def make_live(self, site_id, version, blocks):
        """Why in the caller's transaction: the new version and the pointer to it appear together."""
        self.db.execute("INSERT INTO pages (site_id, page_version, blocks) VALUES (%s, %s, %s)",
                        (site_id, version, blocks))
        self.db.execute("UPDATE sites SET page_version = %s WHERE site_id = %s", (version, site_id))

    def old_blocks(self, site_id, page_version):
        """The blocks of an old version as saved, or None."""
        row = self.db.execute("SELECT blocks FROM pages WHERE site_id = %s AND page_version = %s",
                              (site_id, page_version)).fetchone()
        return None if row is None else row[0]

    def live_page(self, site_id):
        """The live page from the database, or None. Why one join: the pointer and its version are read as of one moment."""
        row = self.db.execute("SELECT p.page_version, p.blocks FROM sites s JOIN pages p ON p.site_id = s.site_id "
                              "AND p.page_version = s.page_version WHERE s.site_id = %s", (site_id,)).fetchone()
        return None if row is None else {"page_version": row[0], "blocks": json.loads(row[1])}

    def cached(self, site_id):
        """The kept page, or None."""
        try:
            kept = self.cache.get("page:" + site_id)
        except RedisError:
            return None  # Why: without the cache the store still answers
        return None if kept is None else json.loads(kept)

    def keep(self, site_id, page):
        """Why with a time limit: a kept page is old for no longer than this after a publish."""
        try:
            self.cache.set("page:" + site_id, json.dumps(page), ex=CACHE_S)
        except RedisError:
            pass  # Why: the answer is already there


class SiteService:
    """Why a class: saving, publishing, restoring and showing are rules that join several steps of the store."""

    def __init__(self, store):
        """Why passed in: the rules use the store and never the clients themselves."""
        self.store = store

    def save_draft(self, site_id, blocks, based_on):
        """The new draft's version. Why the lock: the second of two editors sees that the draft has changed."""
        text = json.dumps(blocks)
        with self.store.transaction():
            # Why first: the row to lock then exists, also for a new site.
            self.store.make_row(site_id)
            site = self.store.lock(site_id)
            if site.is_repeat(based_on, text):
                return site.draft_version
            if based_on != site.draft_version:
                raise DraftChanged()
            self.store.set_draft(site_id, site.draft_version + 1, site.draft_version, text)
        return site.draft_version + 1

    def publish(self, site_id, draft_version):
        """The new page's version. Why the check: only the draft the editor saw goes live."""
        with self.store.transaction():
            site = self.store.lock(site_id)
            if site is None:
                raise NotFound()
            if draft_version != site.draft_version:
                raise DraftChanged()
            self.store.make_live(site_id, site.next_page_version(), site.draft)
        return site.next_page_version()

    def restore(self, site_id, page_version):
        """The new page's version. Why a copy: an old version is never changed or moved."""
        with self.store.transaction():
            site = self.store.lock(site_id)
            old = None if site is None else self.store.old_blocks(site_id, page_version)
            if old is None:
                raise NotFound()
            self.store.make_live(site_id, site.next_page_version(), old)
        return site.next_page_version()

    def page(self, site_id):
        """The live page, or None. Why the cache first: most visits never reach the database."""
        page = self.store.cached(site_id)
        if page is not None:
            return page
        page = self.store.live_page(site_id)
        if page is not None:
            self.store.keep(site_id, page)
        return page
