"""Token rewrites that make SQLite behave like PostgreSQL where the two differ silently.

Why rewrites (not refusals): both gaps give a wrong answer without any error, so a reader's bug would pass here and
fail at work. (1) A division by zero returns NULL in SQLite and raises in PostgreSQL (SQLSTATE 22012). (2) ORDER BY
puts NULLs first on ascending and last on descending in SQLite, the opposite of PostgreSQL. Both are fixed in the
token list of a statement, once per distinct statement text (the result is cached by `SqlPart`).

Why one pass over a snapshot of the token texts: the rules look at parentheses and commas, and an earlier rewrite
changes the text of the token it touches (`b` becomes `katta_nz(b)`), which must not confuse a later rule. Rules write
into `pre`/`post` side buffers and the texts are changed once at the end.
"""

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


def _null_ordering(sig, texts, post):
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
                    _mark_term(sig, texts, post, start, j)
                    start = j + 1
                elif sig[j].kind == "semi" or (sig[j].kind == "word" and sig[j].up in _ORDER_END
                                               # Why `j > start`: a column may be called `range` or `rows`; at the start of a term it is a name
                                               and (j > start or sig[j].up not in _FRAME_WORDS)):
                    break
            j += 1
        _mark_term(sig, texts, post, start, j)


def _mark_term(sig, texts, post, a, b):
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
    post[b - 1] += " NULLS FIRST" if desc else " NULLS LAST"


def rewrite_operators(sig):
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
        _null_ordering(sig, texts, post)
    for i, t in enumerate(sig):
        if pre[i] or post[i]:
            t.text = pre[i] + texts[i] + post[i]
