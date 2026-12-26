"""A small SQL tokenizer and the refusals shared by the schema translator and the statement translator.

Why a tokenizer (not regular expressions over the whole text): a keyword inside a string ('for update') or a quoted
name ("order") must not be refused or rewritten, and a placeholder inside a string needs its own rule. One scan that
keeps strings and quoted names whole makes every later rule simple.
"""

import re

# Why one alternation with named groups: it is one pass over the text, and the group name is the token kind.
# Order matters: comments before the `-` operator, `%(name)s` before `%s` before a bad `%`.
_TOKEN_RE = re.compile(r"""
    (?P<ws>\s+)
  | (?P<comment>--[^\n]*|/\*.*?\*/)
  | (?P<string>'(?:[^']|'')*')
  | (?P<qident>"(?:[^"]|"")*")
  | (?P<pname>%\((?P<pn>\w+)\)s)
  | (?P<ppos>%s)
  | (?P<pesc>%%)
  | (?P<pbad>%)
  | (?P<cast>::)
  | (?P<op><=|>=|<>|!=|\|\||->>|->|<<|>>|=>|@>|<@|&&)
  | (?P<jop>\?[|&])
  | (?P<dollar>\$\d+)
  | (?P<qmark>\?)
  | (?P<number>\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+)
  | (?P<word>[A-Za-z_][A-Za-z_0-9$]*)
  | (?P<semi>;)
  | (?P<other>.)
""", re.VERBOSE | re.DOTALL)

# Why these kinds are "insignificant": rules look at the meaningful tokens only, while the output keeps the original
# spacing and comments so a rewritten statement still reads like the reader's.
_SKIP = frozenset({"ws", "comment"})


class Tok:
    """One token: its kind, its text (rewriters change it) and, for words, the upper-case form rules compare."""

    __slots__ = ("kind", "text", "up", "name")

    # Why: rules compare `up` many times per statement, so the upper-case form is computed once here
    def __init__(self, kind, text, name=None):
        self.kind = kind
        self.text = text
        self.up = text.upper() if kind == "word" else None
        self.name = name  # the name inside %(name)s


class Refused(Exception):
    """A construct outside the subset; callers turn it into the error their context needs (statement or schema)."""

    # Why: the message is kept as an attribute so callers can wrap it in the error their context needs (statement or
    #   schema)
    def __init__(self, message):
        super().__init__(message)
        self.message = message


def tokenize(text):
    """All tokens of `text` (spacing and comments included), in order."""
    out = []
    for m in _TOKEN_RE.finditer(text):
        kind = m.lastgroup
        if kind == "pn":  # the inner group of %(name)s reports as the last group; its parent is the real kind
            kind = "pname"
        out.append(Tok(kind, m.group(0), m.group("pn") if kind == "pname" else None))
    return out


def significant(tokens):
    """The tokens rules look at: no spacing, no comments."""
    return [t for t in tokens if t.kind not in _SKIP]


# Why the original spacing: a rewritten statement must still read like the reader's.
def render(tokens):
    return "".join(t.text for t in tokens)


# Why a table of words with a reason each: "refused" alone teaches nothing; the reader should learn what to write
# instead (24-FORMATS.md section 1.2 column "Refused, with a message naming it").
_REFUSED_WORDS = {
    "ILIKE": "ILIKE is not available; write lower(col) LIKE lower(pattern)",
    "LATERAL": "LATERAL is not available",
    "RECURSIVE": "recursive queries are not available",
    "OVERRIDING": "OVERRIDING is not available",
    "NUMERIC": "NUMERIC is not available; use BIGINT in the smallest unit, e.g. cents",
    "DECIMAL": "NUMERIC is not available; use BIGINT in the smallest unit, e.g. cents",
    "TSVECTOR": "full-text search (tsvector) is not available",
    "TSQUERY": "full-text search (tsquery) is not available",
    "CURRENT_TIME": "CURRENT_TIME is not available; use now()",
}

# Why these functions are refused: they exist in SQLite but not in PostgreSQL, and several read the machine's wall
# clock or randomness, which would make two runs of one seed differ (the whole point of the simulated clock).
_SQLITE_ONLY_FUNCS = frozenset({
    "RANDOMBLOB", "LOAD_EXTENSION", "SQLITE_VERSION", "SQLITE_SOURCE_ID", "LAST_INSERT_ROWID", "CHANGES",
    "TOTAL_CHANGES"})

# Why every one of SQLite's date and time functions, with or without arguments: `date()` and `time()` with no argument
# return the machine's date and time (a determinism leak), and the others take 'now' or give results that differ from
# PostgreSQL's, so none of them may reach SQLite. The reader's honest tools are now(), CURRENT_TIMESTAMP, CURRENT_DATE
# and plain comparisons of timestamp columns (PostgreSQL's date_trunc, extract and interval are not in the subset).
_SQLITE_DATE_FUNCS = frozenset({"DATE", "TIME", "DATETIME", "JULIANDAY", "STRFTIME", "UNIXEPOCH", "TIMEDIFF"})
_DATE_FUNC_MESSAGE = ("{name}() is not available: SQLite's date and time functions read the machine's clock and differ from "
                      "PostgreSQL; use now(), CURRENT_TIMESTAMP or CURRENT_DATE, and compare timestamp columns directly")


# Why these two: the words after which a table's name may be followed by "("
_BEFORE_TABLE_NAME = frozenset({"INTO", "REFERENCES"})


# Why: these the typed translator (sql_typing.py) answers as PostgreSQL does, so only an untyped statement refuses them
_TYPED_WORDS = frozenset({"ILIKE", "NUMERIC", "DECIMAL"})


def refuse_subset(sig, allow_casts=False, typed=False):
    """Raise `Refused` for the first construct of `sig` outside the subset (24-FORMATS.md section 1.2).

    `allow_casts`: the schema translator strips `::type` first, so it never passes casts here.
    """
    n = len(sig)
    for i, t in enumerate(sig):
        k = t.kind
        if k == "word":
            up = t.up
            nxt = sig[i + 1] if i + 1 < n else None
            nxt_up = nxt.up if nxt is not None and nxt.kind == "word" else None
            if up in _REFUSED_WORDS and not (typed and up in _TYPED_WORDS):
                raise Refused(_REFUSED_WORDS[up])
            # Why here: the statement translator has already taken out the FOR UPDATE clauses it accepts; what is left
            # is a shared or key lock (or FOR UPDATE in a schema), which this database does not have.
            if up == "FOR" and nxt_up in ("UPDATE", "SHARE", "NO", "KEY"):
                raise Refused(f"FOR {nxt_up} is not available; to lock rows write SELECT ... FOR UPDATE")
            if up == "DISTINCT" and nxt_up == "ON" and not typed:
                raise Refused("DISTINCT ON is not available")
            if up == "CONSTRAINT" and i >= 2 and sig[i - 1].up == "ON" and sig[i - 2].up == "CONFLICT":
                raise Refused("ON CONFLICT ON CONSTRAINT is not available; name the columns: ON CONFLICT (col)")
            if up in ("ANY", "SOME") and nxt is not None and nxt.text == "(" and not typed:
                raise Refused("arrays are not available; write IN (%s, %s) instead of ANY(...)")
            if up == "ARRAY" and nxt is not None and nxt.text in ("[", "("):
                raise Refused("arrays are not available")
            # Why the name before it: `INSERT INTO changes (...)` and `REFERENCES date (id)` name a table, not a function
            named = i > 0 and sig[i - 1].up in _BEFORE_TABLE_NAME
            if nxt is not None and nxt.text == "(" and not named:
                if up in _SQLITE_DATE_FUNCS:
                    raise Refused(_DATE_FUNC_MESSAGE.format(name=t.text.lower()))
                if up in _SQLITE_ONLY_FUNCS:
                    raise Refused(f"{t.text.lower()}() is not a PostgreSQL function")
        elif k == "qident" and i + 1 < n and sig[i + 1].text == "(" and t.text[1:-1].replace('""', '"').upper() in _SQLITE_DATE_FUNCS:
            # Why also the quoted spelling: SQLite reads "date"() as the function, so quoting must not get around the refusal.
            raise Refused(_DATE_FUNC_MESSAGE.format(name=t.text[1:-1].lower()))
        elif k == "other" and t.text in ("`", "["):
            # Why refused: SQLite reads `date`() and [date]() as names too, a second way around the refusal above;
            # PostgreSQL has neither spelling (names are quoted with double quotes).
            raise Refused("backtick and [bracket] names are not PostgreSQL; quote a name with double quotes")
        elif k == "cast" and not allow_casts and not typed:
            raise Refused("`::` casts are not available; write CAST(x AS type)")
        elif k == "dollar":
            raise Refused(f"{t.text} placeholders are not available; use %s or %(name)s")
        # Why after a value only: there `?` is JSONB's "has this key"; after `=` it is another library's placeholder
        elif k == "qmark" and not (typed and i and (sig[i - 1].kind in ("word", "qident", "string") or sig[i - 1].text == ")")
                               and sig[i - 1].up not in ("SELECT", "WHERE", "AND", "OR", "NOT", "VALUES", "LIMIT", "OFFSET")):
            raise Refused("`?` placeholders are not available; use %s or %(name)s")
    return None


def rewrite_functions(sig):
    """Rename the PostgreSQL time and id functions to the simulator's own (clock- and seed-driven) functions.

    Why rewritten in the tokens (not as SQL text replace): only real words are touched, never a string or a name.
    """
    n = len(sig)
    for i, t in enumerate(sig):
        if t.kind != "word":
            continue
        call = i + 2 < n and sig[i + 1].text == "(" and sig[i + 2].text == ")"
        if t.up == "NOW" and call:
            t.text = "katta_now"
        elif t.up == "GEN_RANDOM_UUID" and call:
            t.text = "katta_uuid"
        elif t.up in ("CURRENT_TIMESTAMP", "LOCALTIMESTAMP") and not (i + 1 < n and sig[i + 1].text == "("):
            t.text = "katta_now()"
        elif t.up == "CURRENT_DATE":
            t.text = "katta_today()"
