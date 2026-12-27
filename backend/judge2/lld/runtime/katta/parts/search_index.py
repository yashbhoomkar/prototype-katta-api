"""One search index: the latest documents (for get) and the inverted index of the last refresh (for search).

Why two views: OpenSearch is near real time (24 section 7.2). A GET by id is real time (it reads the latest write),
but a search reads only what the last refresh published. So a write updates `live` at once and joins `pending`; a
refresh moves every pending change into the postings, and only the postings are searched.

Why postings built on write (refresh), never a scan per query: a match is one dict lookup per token, a term one
lookup, a range two bisects over the field's sorted distinct values; the cost of a query follows its matches, not
the size of the index.
"""

import re
from bisect import bisect_left, insort

from .search_schema import EXACT, BadValue, analyze, check_geo, exact_value, values_at


# Why: the shapes OpenSearch's date detection takes by default
_DATE_LIKE = re.compile(r"^\d{4}[-/]\d{2}[-/]\d{2}(T.*)?$")


class Doc:
    """One version of one document, with its indexed terms computed once at write time.

    Why computed at write: a refresh then only moves terms into postings, and sorting reads `exact` without parsing
    the source again.
    """

    __slots__ = ("id", "source", "version", "seq_no", "exact", "text", "lens")

    # Why every view at once: one object serves get (source), search (terms) and sort (exact values).
    def __init__(self, doc_id, source, version, seq_no, exact, text, lens):
        self.id = doc_id
        self.source = source
        self.version = version
        self.seq_no = seq_no
        self.exact = exact      # field -> [values] for keyword, numbers, dates, booleans
        self.text = text        # field -> {token: frequency}
        self.lens = lens        # field -> number of tokens (BM25's document length)


class MappingFailure(Exception):
    """A document value its field's type cannot hold: (field, type, value), for mapper_parsing_exception."""


class SearchIndex:
    """The documents and postings of one index.

    Why a docnum per refreshed version (not the id): Lucene gives each new version a new internal doc id, in index
    order; using the same rule makes equal-score ties break exactly as "the order documents became searchable".
    """

    # Why the postings are dicts by field: a query names one field per leaf, so each leaf touches one dict.
    def __init__(self, spec, dynamic=False):
        self.spec = spec
        self.name = spec.name
        # Why a copy: dynamic mapping adds fields to this index, and a flush must bring back the file's mapping
        self.fields = dict(spec.fields)         # field -> (type, path)
        self.dynamic = dynamic
        self.now_ms = 0                         # the world's time of the running request, for date math
        self.refresh_ms = spec.refresh_ms
        self.live = {}                          # id -> Doc (latest write)
        self.versions = {}                      # id -> last version, kept after delete (OpenSearch's tombstone)
        self.seq_no = -1
        # Why an insertion-ordered dict (not a set): a refresh numbers documents in the order they were written, as
        # Lucene does; a set's order would follow string hashing and make score ties differ between runs.
        self.pending = {}                       # ids changed since the last refresh, oldest change first
        self.window = 0                         # refresh tick in which the pending changes were made
        self.docs = {}                          # docnum -> Doc (searchable)
        self.docnum_of = {}                     # id -> docnum
        self.next_docnum = 0
        self.text_post = {f: {} for f, (t, _) in self.fields.items() if t == "text"}     # token -> {docnum: tf}
        self.text_stats = {f: [0, 0] for f in self.text_post}                         # [docs with field, tokens]
        self.exact_post = {f: {} for f, (t, _) in self.fields.items() if t in EXACT}    # value -> {docnum}
        self.exact_sorted = {f: [] for f in self.exact_post}                           # distinct values, sorted
        self.exact_docs = {f: 0 for f in self.exact_post}                              # docs with the field

    # ---- writes -----------------------------------------------------------------------------------------------
    def make_doc(self, doc_id, source):
        """Doc for `source` under the next version, or MappingFailure. Why fields not in the mapping are kept in
        _source but not indexed: that is OpenSearch's `dynamic: false`; dynamic mapping is outside the subset."""
        exact, text, lens = {}, {}, {}
        if self.dynamic:
            self._map_new(source, ())
        for f, (ftype, path) in self.fields.items():
            if ftype == "geo_point":
                for v in values_at(source, path, flat=False):
                    try:
                        check_geo(v)
                    except BadValue:
                        raise MappingFailure(f, ftype, v) from None
                continue
            vals = values_at(source, path)
            # Why: a dynamic `.keyword` subfield has ignore_above 256
            if f.endswith(".keyword") and path == self.fields.get(f[:-8], (None, None))[1]:
                vals = [v for v in vals if not isinstance(v, str) or len(v) <= 256]
            if not vals:
                continue
            if ftype == "text":
                counts, n = {}, 0
                for v in vals:
                    if isinstance(v, (dict, list)):
                        raise MappingFailure(f, ftype, v)
                    for tok in analyze(v if isinstance(v, str) else ("true" if v is True else "false" if v is False else str(v))):
                        counts[tok] = counts.get(tok, 0) + 1
                        n += 1
                if n:
                    text[f], lens[f] = counts, n
            else:
                try:
                    exact[f] = [exact_value(ftype, v) for v in vals]
                except BadValue:
                    raise MappingFailure(f, ftype, next(v for v in vals if not _ok(ftype, v))) from None
        version = self.versions.get(doc_id, 0) + 1
        return Doc(doc_id, source, version, self.seq_no + 1, exact, text, lens)

    def _map_new(self, node, prefix):
        """OpenSearch's dynamic mapping: a field the mapping does not name gets a type from its first value; a string
        is text with a `.keyword` subfield, or a date when it looks like one."""
        for key, value in node.items():
            path = prefix + (key,)
            name = ".".join(path)
            while isinstance(value, list) and value:
                value = value[0]
            if isinstance(value, dict):
                if name not in self.fields:
                    self._map_new(value, path)
                continue
            if name in self.fields or value is None or value == [] or name.startswith("_"):
                continue
            if isinstance(value, bool):
                self._add_field(name, "boolean", path)
            elif isinstance(value, int):
                self._add_field(name, "long", path)
            elif isinstance(value, float):
                self._add_field(name, "float", path)
            elif _DATE_LIKE.match(value) and _ok("date", value):
                self._add_field(name, "date", path)
            else:
                self._add_field(name, "text", path)
                self._add_field(name + ".keyword", "keyword", path)

    def _add_field(self, name, ftype, path):
        self.fields[name] = (ftype, path)
        if ftype == "text":
            self.text_post[name], self.text_stats[name] = {}, [0, 0]
        else:
            self.exact_post[name], self.exact_sorted[name], self.exact_docs[name] = {}, [], 0

    def put(self, doc):
        """Make `doc` the latest version of its id (searchable at the next refresh)."""
        self.seq_no = doc.seq_no
        self.versions[doc.id] = doc.version
        self.live[doc.id] = doc
        self._touch(doc.id)

    def remove(self, doc_id):
        """Delete the latest version of `doc_id` (gone from search at the next refresh); returns (version, seq_no)."""
        self.seq_no += 1
        version = self.versions.get(doc_id, 0) + 1
        self.versions[doc_id] = version
        self.live.pop(doc_id, None)
        self._touch(doc_id)
        return version, self.seq_no

    # Why pop then set: a second write in the same tick moves the id to the end, the place of its latest write.
    def _touch(self, doc_id):
        self.pending.pop(doc_id, None)
        self.pending[doc_id] = None

    # ---- refresh ----------------------------------------------------------------------------------------------
    def note_window(self, now_ms):
        """Record the refresh tick of a change. Why only on the first pending change: every op catches up first, so
        all pending changes always share one tick and become searchable together."""
        if not self.pending and self.refresh_ms is not None:
            self.window = now_ms // self.refresh_ms

    def catch_up(self, now_ms):
        """Publish pending changes whose scheduled refresh has passed. Why ticks from the world's start: refreshes
        run every `refresh_ms` on the simulated clock, so a change at time t is searchable from the first tick after
        t, the same on every run. Why no "search idle" pause: OpenSearch skips refreshes on an index nobody searched
        for 30 s, but 24 section 7.2 keeps "index then search at once sees nothing" as the rule to learn."""
        if self.pending and self.refresh_ms is not None and now_ms // self.refresh_ms > self.window:
            self.refresh()

    def next_tick_ms(self, now_ms):
        """When the next scheduled refresh runs (None when refresh is disabled)."""
        return None if self.refresh_ms is None else (now_ms // self.refresh_ms + 1) * self.refresh_ms

    def refresh(self):
        """Move every pending change into the postings. Cost: the changed documents' terms, never the whole index."""
        changed = len(self.pending)
        for doc_id in self.pending:
            old = self.docnum_of.pop(doc_id, None)
            if old is not None:
                self._unindex(old)
            doc = self.live.get(doc_id)
            if doc is not None:
                self._index(doc)
        self.pending.clear()
        return changed

    # Why: a refreshed version gets the next docnum and joins every posting of its terms and values
    def _index(self, doc):
        dn = self.next_docnum
        self.next_docnum += 1
        self.docs[dn] = doc
        self.docnum_of[doc.id] = dn
        for f, counts in doc.text.items():
            post = self.text_post[f]
            for tok, tf in counts.items():
                post.setdefault(tok, {})[dn] = tf
            st = self.text_stats[f]
            st[0] += 1
            st[1] += doc.lens[f]
        for f, vals in doc.exact.items():
            post, ordered = self.exact_post[f], self.exact_sorted[f]
            for v in set(vals):
                holders = post.get(v)
                if holders is None:
                    holders = post[v] = set()
                    insort(ordered, v)
                holders.add(dn)
            self.exact_docs[f] += 1

    # Why: the old version leaves the postings; empty postings and distinct values are dropped so they cost nothing
    def _unindex(self, dn):
        doc = self.docs.pop(dn)
        for f, counts in doc.text.items():
            post = self.text_post[f]
            for tok in counts:
                holders = post[tok]
                del holders[dn]
                if not holders:
                    del post[tok]
            st = self.text_stats[f]
            st[0] -= 1
            st[1] -= doc.lens[f]
        for f, vals in doc.exact.items():
            post, ordered = self.exact_post[f], self.exact_sorted[f]
            for v in set(vals):
                holders = post[v]
                holders.discard(dn)
                if not holders:
                    del post[v]
                    del ordered[bisect_left(ordered, v)]
            self.exact_docs[f] -= 1

    # ---- Stateful ---------------------------------------------------------------------------------------------
    def clear(self):
        """Empty the index; the mapping and refresh interval stay. Why versions go too: a flushed part is new storage."""
        self.__init__(self.spec, self.dynamic)


# Why: finds the offending value for the error message after a batch conversion failed
def _ok(ftype, v):
    try:
        exact_value(ftype, v)
        return True
    except BadValue:
        return False
