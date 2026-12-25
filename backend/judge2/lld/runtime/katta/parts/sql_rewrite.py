"""Token rewrites that make SQLite behave like PostgreSQL where the two differ silently.

Why rewrites (not refusals): both gaps give a wrong answer without any error, so a reader's bug would pass here and
fail at work. (1) A division by zero returns NULL in SQLite and raises in PostgreSQL (SQLSTATE 22012). (2) ORDER BY
puts NULLs first on ascending and last on descending in SQLite, the opposite of PostgreSQL. Both are fixed in the
token list of a statement, once per distinct statement text (the result is cached by `SqlPart`).

Why one pass over a snapshot of the token texts: the rules look at parentheses and commas, and an earlier rewrite
changes the text of the token it touches (`b` becomes `katta_nz(b)`), which must not confuse a later rule. Rules write
into `pre`/`post` side buffers and the texts are changed once at the end.
"""

import re

from .sql_lex import Refused

# Why these end an ORDER BY list at the same nesting level: the list is followed by one of these clauses (or by the
# closing parenthesis of the subquery or window it sits in).
_ORDER_END = frozenset({"LIMIT", "OFFSET", "FETCH", "FOR", "UNION", "INTERSECT", "EXCEPT", "RETURNING", "ROWS", "RANGE",
                        "GROUPS", "WINDOW", "ON"})

# Why a separate set: these three are also plausible column names, so they end a list only after a term has begun.
_FRAME_WORDS = frozenset({"ROWS", "RANGE", "GROUPS"})

# Why a list of words that cannot start a divisor: the right-hand side must be a value; a clause word there means the
# text is not an expression the rewrite understands, and guessing would risk wrapping the wrong tokens.
_NOT_OPERAND = frozenset({"SELECT", "FROM", "WHERE", "AND", "OR", "NOT", "GROUP", "ORDER", "HAVING", "LIMIT", "OFFSET",
                          "UNION", "AS", "ON", "WHEN", "THEN", "ELSE", "END", "BY", "IN", "IS", "LIKE", "BETWEEN"})

_DIVISION_REFUSAL = ("this division cannot be checked for a zero divisor; wrap the right-hand side in parentheses, "
                     "for example a / (b)")


def _match(texts, i):
    """Index of the `)` closing the `(` at `i`, or raise `Refused` (the tokenizer cannot see unbalanced text)."""
    depth = 0
    for j in range(i, len(texts)):
        if texts[j] == "(":
            depth += 1
        elif texts[j] == ")":
            depth -= 1
            if depth == 0:
                return j
    raise Refused("unbalanced parentheses")


def _case_end(sig, texts, i):
    """Index just after the END that closes the CASE at `i` (CASE may nest)."""
    depth = 0
    for j in range(i, len(sig)):
        if sig[j].kind == "word":
            if sig[j].up == "CASE":
                depth += 1
            elif sig[j].up == "END":
                depth -= 1
                if depth == 0:
                    return j + 1
    raise Refused(_DIVISION_REFUSAL)


def _operand_end(sig, texts, i):
    """Index just after the single operand that starts at `i` (a divisor), or raise `Refused`.

    Why only the operand and not the whole right side: `a / b * c` is `(a / b) * c`, so the divisor is just `b`; the
    rule must not wrap more or the arithmetic changes.
    """
    n = len(sig)
    while i < n and texts[i] in ("-", "+"):  # unary signs belong to the operand: a / -b
        i += 1
    if i >= n:
        raise Refused(_DIVISION_REFUSAL)
    t = sig[i]
    k = t.kind
    if k in ("number", "string", "ppos", "pname"):
        return i + 1
    if texts[i] == "(":
        return _match(texts, i) + 1
    if k == "word" and t.up == "CASE":
        return _case_end(sig, texts, i)
    if k in ("word", "qident"):
        if k == "word" and t.up in _NOT_OPERAND:
            raise Refused(_DIVISION_REFUSAL)
        j = i + 1
        while j + 1 < n and texts[j] == "." and sig[j + 1].kind in ("word", "qident"):  # table.column
            j += 2
        if j < n and texts[j] == "(":  # a function call, with its optional FILTER and OVER parts
            j = _match(texts, j) + 1
            if j + 1 < n and sig[j].kind == "word" and sig[j].up == "FILTER" and texts[j + 1] == "(":
                j = _match(texts, j + 1) + 1
            if j < n and sig[j].kind == "word" and sig[j].up == "OVER":
                j += 1
                j = _match(texts, j) + 1 if j < n and texts[j] == "(" else j + 1
        return j
    raise Refused(_DIVISION_REFUSAL)


def _guard_divisions(sig, texts, pre, post):
    """Wrap every divisor of `/` and `%` in `katta_nz(...)`, which raises DivisionByZero when the divisor is zero.

    Why only the divisor is wrapped (not `katta_div(a, b)`): SQLite keeps doing the arithmetic, so integer and float
    division, NULL handling and operator precedence stay exactly SQLite's own; the function only looks at the
    divisor and passes it through. Residual edge: `NULL / 0` raises here while PostgreSQL returns NULL.
    """
    for i, t in enumerate(sig):
        if not ((t.kind == "other" and texts[i] == "/") or (t.kind in ("pbad", "pesc") and texts[i] == "%")):
            continue
        end = _operand_end(sig, texts, i + 1)
        pre[i + 1] += "katta_nz("
        post[end - 1] += ")"


def _null_ordering(sig, texts, post, filled):
    """Add PostgreSQL's NULL placement to every ORDER BY term that has none: ASC NULLS LAST, DESC NULLS FIRST.

    Why appended to the last token of the term: `ORDER BY a DESC, b` becomes `ORDER BY a DESC NULLS FIRST, b NULLS LAST`
    without touching the term's own text. SQLite 3.30 and later reads NULLS FIRST and NULLS LAST; a term the reader
    already gave one is left alone.
    """
    n = len(sig)
    for i in range(n - 1):
        if not (sig[i].kind == "word" and sig[i].up == "ORDER" and sig[i + 1].kind == "word" and sig[i + 1].up == "BY"):
            continue
        depth = 0
        start = i + 2
        j = start
        while j < n:
            text = texts[j]
            if text == "(":
                depth += 1
            elif text == ")":
                if depth == 0:
                    break  # the parenthesis of the subquery or window this ORDER BY sits in
                depth -= 1
            elif depth == 0:
                if text == ",":
                    _mark_term(sig, texts, post, start, j, filled)
                    start = j + 1
                elif sig[j].kind == "semi" or (sig[j].kind == "word" and sig[j].up in _ORDER_END
                                               # Why `j > start`: a column may be called `range` or `rows`; at the start of a term it is a name
                                               and (j > start or sig[j].up not in _FRAME_WORDS)):
                    break
            j += 1
        _mark_term(sig, texts, post, start, j, filled)


# Why these words: a column name may follow them without being another expression's alias
_BEFORE_COLUMN = frozenset({"SELECT", "DISTINCT", "BY", "WHERE", "AND", "OR", "NOT", "ON", "SET"})
# Why these: an outer join or a set operation can put a NULL where the schema allows none
_MAKES_NULLS = frozenset({"LEFT", "RIGHT", "FULL", "UNION", "INTERSECT", "EXCEPT"})


def _never_null(sig, texts, not_null):
    """The NOT NULL columns whose name in this statement can only mean the column. Why: SQLite cannot walk an index in
    an order with NULLS LAST, so `ORDER BY a, b LIMIT n` with an index on (a, b) was called a full read; where no NULL
    is possible the words change nothing and are left out."""
    if any(t.kind == "word" and t.up in _MAKES_NULLS for t in sig):
        return frozenset()
    names = {i: t.text.strip('"').lower() for i, t in enumerate(sig) if t.kind in ("word", "qident")}
    renamed = {name for i, name in names.items() if i and name in not_null and (
        texts[i - 1] == ")" or sig[i - 1].kind in ("number", "string", "ppos", "pname", "qident")
        or (sig[i - 1].kind == "word" and sig[i - 1].up not in _BEFORE_COLUMN))}
    return not_null - renamed


def _mark_term(sig, texts, post, a, b, filled):
    """Add the default NULL placement to the term in sig[a:b] unless it has a NULLS clause or is empty."""
    if b <= a:
        return
    depth = 0
    for k in range(a, b):
        if texts[k] == "(":
            depth += 1
        elif texts[k] == ")":
            depth -= 1
        elif depth == 0 and sig[k].kind == "word" and sig[k].up == "NULLS":
            return
    last = sig[b - 1]
    desc = last.kind == "word" and last.up == "DESC"
    # Why only a bare column (`a`, `t.a DESC`): an expression of one may still be NULL
    end = b - 1 if desc or (last.kind == "word" and last.up == "ASC") else b
    if end - a in (1, 3) and (end - a == 1 or texts[a + 1] == ".") and texts[end - 1].strip('"').lower() in filled:
        return
    post[b - 1] += " NULLS FIRST" if desc else " NULLS LAST"


def rewrite_operators(sig, not_null=frozenset()):
    """Apply both rewrites to the tokens of one statement (in place); raises `Refused` for a divisor it cannot find."""
    n = len(sig)
    texts = [t.text for t in sig]
    needs_division = any((t.kind == "other" and texts[i] == "/") or (t.kind in ("pbad", "pesc") and texts[i] == "%")
                         for i, t in enumerate(sig))
    needs_order = any(t.kind == "word" and t.up == "ORDER" for t in sig)
    if not (needs_division or needs_order):
        return
    pre = [""] * n
    post = [""] * n
    # Why divisions first: a divisor's closing `)` lands in `post` before the NULLS text of an ORDER BY term that ends
    # on the same token, so the result reads `b) NULLS LAST`.
    if needs_division:
        _guard_divisions(sig, texts, pre, post)
    if needs_order:
        _null_ordering(sig, texts, post, _never_null(sig, texts, not_null))
    for i, t in enumerate(sig):
        if pre[i] or post[i]:
            t.text = pre[i] + texts[i] + post[i]


# ---- time arithmetic -------------------------------------------------------------------------------------------------
# Why: SQLite has no interval type, so `now() - interval '1 day'` was a syntax error for right PostgreSQL. It becomes
# `katta_shift(now(), seconds)`. Why no months or years: their length depends on the date, so a fixed number of seconds
# would answer differently from PostgreSQL.
_UNIT_SECONDS = {"ms": 0.001, "millisecond": 0.001, "milliseconds": 0.001, "s": 1, "sec": 1, "secs": 1, "second": 1,
                 "seconds": 1, "m": 60, "min": 60, "mins": 60, "minute": 60, "minutes": 60, "h": 3600, "hour": 3600,
                 "hours": 3600, "d": 86400, "day": 86400, "days": 86400, "week": 604800, "weeks": 604800}
# Why the names of PostgreSQL's make_interval arguments
_MAKE_INTERVAL = {"weeks": 604800, "days": 86400, "hours": 3600, "mins": 60, "secs": 1}
_SPAN = re.compile(r"\s*(-?\d+(?:\.\d+)?)\s*([a-z]+)")
_INTERVAL_HELP = ("write t + interval '5 minutes' or t - make_interval(secs => %s), with units from seconds to weeks; "
                  "months, years and other uses of an interval are not available")


def _seconds_of(literal):
    """The seconds in an interval's text ('1 day 2 hours'). Why refused and not guessed when a part is left over."""
    text, total, at = literal[1:-1].strip().lower(), 0, 0
    while at < len(text):
        m = _SPAN.match(text, at)
        if not m or m.group(2) not in _UNIT_SECONDS:
            raise Refused(f"interval {literal} is not available: {_INTERVAL_HELP}")
        total += float(m.group(1)) * _UNIT_SECONDS[m.group(2)]
        at = m.end()
    if not at:
        raise Refused(f"interval {literal} is not available: {_INTERVAL_HELP}")
    return repr(total)


def _close_of(sig, i, step):
    """The bracket that pairs with the one at `i`, looking forwards (step 1) or backwards (step -1)."""
    depth = 0
    while 0 <= i < len(sig):
        depth += 1 if sig[i].text == "(" else -1 if sig[i].text == ")" else 0
        if depth == 0:
            return i
        i += step
    raise Refused(f"unbalanced parentheses: {_INTERVAL_HELP}")


def _left_start(sig, i):
    """Where the time that ends at `i` begins: a name, `a.b`, a placeholder, a text, a call or a bracket."""
    if sig[i].text == ")":
        i = _close_of(sig, i, -1)
        return i - 1 if i and sig[i - 1].kind == "word" and sig[i - 1].up not in _NOT_OPERAND else i
    if sig[i].kind not in ("word", "qident", "ppos", "pname", "string") and sig[i].text != "?":
        raise Refused(f"no time before the interval: {_INTERVAL_HELP}")
    while i >= 2 and sig[i - 1].text == "." and sig[i - 2].kind in ("word", "qident"):
        i -= 2
    return i


def _value_end(sig, i):
    """Just past the number, name, placeholder, call or bracket that starts at `i` (the factor of an interval)."""
    if i >= len(sig):
        raise Refused(f"the interval is cut short: {_INTERVAL_HELP}")
    if sig[i].text == "(":
        return _close_of(sig, i, 1) + 1
    j = i + 1
    while j + 1 < len(sig) and sig[j].text == ".":
        j += 2
    return _close_of(sig, j, 1) + 1 if j < len(sig) and sig[j].text == "(" and sig[i].kind == "word" else j


def _interval_at(sig, i):
    """(end, pieces) of an interval that starts at `i`, else None. `pieces` is its seconds: texts and token ranges."""
    t, nxt = sig[i], sig[i + 1] if i + 1 < len(sig) else None
    if t.kind == "word" and t.up == "INTERVAL" and nxt is not None and nxt.kind == "string":
        return i + 2, [_seconds_of(nxt.text)]
    if t.kind == "word" and t.up == "MAKE_INTERVAL" and nxt is not None and nxt.text == "(":
        end, j, pieces = _close_of(sig, i + 1, 1), i + 2, ["0"]
        while j < end:
            unit = sig[j].text.lower()
            if unit not in _MAKE_INTERVAL or sig[j + 1].text != "=>":
                raise Refused(f"make_interval takes weeks, days, hours, mins and secs by name: {_INTERVAL_HELP}")
            stop, depth = j + 2, 0
            while stop < end and (depth or sig[stop].text != ","):
                depth += 1 if sig[stop].text == "(" else -1 if sig[stop].text == ")" else 0
                stop += 1
            pieces += ["+", str(_MAKE_INTERVAL[unit]), "*", "(", (j + 2, stop), ")"]
            j = stop + 1
        return end + 1, pieces
    return None


def _starts_interval(sig, i):
    """Whether the word at `i` writes an interval. Why by what surrounds it: a table or column may be named interval
    (`INSERT INTO interval (a)`), while `- interval (%s)` and `make_interval '...'` must say what is supported."""
    word = sig[i].up
    if word not in ("INTERVAL", "MAKE_INTERVAL") or i + 1 >= len(sig):
        return False
    after = sig[i + 1]
    if word == "MAKE_INTERVAL":
        if after.kind == "string":
            raise Refused(f"make_interval is a function: {_INTERVAL_HELP}")
        return after.text == "("
    if after.kind == "string":
        return True
    if i and sig[i - 1].text in ("+", "-", "*") and (after.text == "(" or after.kind in ("ppos", "pname")):
        raise Refused(f"interval takes its text written out: {_INTERVAL_HELP}")
    return False


def rewrite_intervals(tokens, make_token):
    """`t + interval ...` and `t - interval ...` (also `n * interval ...`) as `katta_shift(t, seconds)`; returns the new
    token list. `make_token(text)`: a token for text written here. Why on the whole token list and before the other
    rewrites: brackets must stay tokens of their own for them."""
    while True:
        sig = [t for t in tokens if t.kind not in ("ws", "comment") and t.text]
        found = next((i for i, t in enumerate(sig) if t.kind == "word" and _starts_interval(sig, i)), None)
        if found is None:
            return tokens
        end, pieces = _interval_at(sig, found)
        start = found
        if start >= 2 and sig[start - 1].text == "*":
            factor = _left_start(sig, start - 2)
            pieces = ["(", (factor, start - 1), ")", "*", "(", *pieces, ")"]
            start = factor
        elif end < len(sig) and sig[end].text == "*":
            stop = _value_end(sig, end + 1)
            pieces = ["(", *pieces, ")", "*", "(", (end + 1, stop), ")"]
            end = stop
        if start < 2 or sig[start - 1].text not in ("+", "-"):
            raise Refused(f"an interval must be added to or taken from a time: {_INTERVAL_HELP}")
        sign = sig[start - 1].text
        first = _left_start(sig, start - 2)
        # Why refused: `a * t - interval` would give the call the wrong left side
        if first and sig[first - 1].text in ("*", "/", "-"):
            raise Refused(f"put the time and its interval in brackets: {_INTERVAL_HELP}")

        def piece(a, b):
            return tokens[tokens.index(sig[a]):tokens.index(sig[b - 1]) + 1]

        # Why a word: a second interval takes this call, name and brackets, as its time
        name = make_token("katta_shift")
        name.kind, name.up = "word", "KATTA_SHIFT"
        written = [name, make_token("("), *piece(first, start - 1), make_token(","),
                   *([make_token("-")] if sign == "-" else []), make_token("(")]
        for p in pieces:
            written += [make_token(p)] if isinstance(p, str) else piece(*p)
        written += [make_token(")"), make_token(")")]
        tokens = tokens[:tokens.index(sig[first])] + written + tokens[tokens.index(sig[end - 1]) + 1:]
