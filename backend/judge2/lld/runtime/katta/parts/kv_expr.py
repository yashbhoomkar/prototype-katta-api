"""DynamoDB expressions for the key-value simulator (24-FORMATS.md section 3.2): the parser, its cache, placeholder
binding, condition evaluation and projections.

Why its own file: the key-value part (kv.py) is the store and the request path; the grammar of conditions, key
conditions, filters, updates and projections is a separate, pure concern. Updates are applied in kv_update.py.

The grammar is DynamoDB's, kept to the subset of 24 section 3.2 plus the few functions production code uses with it
(begins_with, contains, size, if_not_exists, list_append, ADD, REMOVE). Parsed expressions are cached per text, so a
handler that sends the same expression a thousand times parses it once.
"""

import re
from decimal import Decimal

from .kv_reserved import RESERVED
from .kv_values import MISSING, check_no_empty_sets, copy_out, dtype, same, validation

# ---- tokens ------------------------------------------------------------------------------------------------------

# Why one regex with named groups: one pass per expression, and the group name is the token kind.
_TOKEN = re.compile(r"""\s*(?:
    (?P<num>\d+)
  | (?P<hname>\#[A-Za-z0-9_]+)
  | (?P<val>:[A-Za-z0-9_]+)
  | (?P<name>[A-Za-z_][A-Za-z0-9_]*)
  | (?P<op><>|<=|>=|[=<>()\[\],.+-])
)""", re.VERBOSE)

# Why: words that are grammar, not attribute names (case-insensitive, as in DynamoDB)
_KEYWORDS = frozenset({"AND", "OR", "NOT", "BETWEEN", "IN", "SET", "REMOVE", "ADD", "DELETE"})
# Why: DynamoDB's comparators
_COMPARE = frozenset({"=", "<>", "<", "<=", ">", ">="})


# Why: one pass over the text; a character outside the grammar fails with DynamoDB's syntax-error shape
def _tokens(text, what, op):
    out = []
    pos = 0
    text = text.rstrip()
    while pos < len(text):
        m = _TOKEN.match(text, pos)
        if not m or m.end() == pos:
            bad = text[pos:].strip()[:10]
            raise validation(f'Invalid {what}: Syntax error; token: "{bad}", near: "{text[max(0, pos - 5):pos + 5].strip()}"', op)
        kind = m.lastgroup
        word = m.group(kind)
        if kind == "name" and word.upper() in _KEYWORDS:
            kind, word = "kw", word.upper()
        out.append((kind, word))
        pos = m.end()
    return out


class _Parser:
    """Recursive descent over one expression's tokens; produces the plain tuples evaluated below."""

    # Why the expression kind and operation are kept: every syntax error names them, as DynamoDB's do.
    def __init__(self, text, what, op):
        self.toks = _tokens(text, what, op)
        self.i = 0
        self.what = what
        self.op = op

    # Why: a lookahead without consuming
    def peek(self, k=0):
        j = self.i + k
        return self.toks[j] if j < len(self.toks) else (None, None)

    # Why: consume one token, optionally insisting on its text
    def take(self, word=None):
        tok = self.peek()
        if tok[0] is None or (word is not None and tok[1] != word):
            self.fail(tok[1])
        self.i += 1
        return tok

    # Why one place: every syntax error has the same shape as DynamoDB's.
    def fail(self, token):
        raise validation(f'Invalid {self.what}: Syntax error; token: "{token or "<EOF>"}"', self.op)

    # Why: the expression must be used up; trailing tokens are a syntax error
    def done(self):
        if self.i != len(self.toks):
            self.fail(self.peek()[1])

    # ---- operands ----
    # Why only a bare name: a #name placeholder is how a reader writes a reserved word
    def plain_name(self, kind, word):
        if kind == "name" and word.lower() in RESERVED:
            raise validation(f"Invalid {self.what}: Attribute name is a reserved keyword; reserved keyword: {word}", self.op)

    def path(self):
        kind, word = self.take()
        if kind not in ("name", "hname"):
            self.fail(word)
        self.plain_name(kind, word)
        segs = [("name", word)]
        while True:
            nxt = self.peek()[1]
            if nxt == ".":
                self.take()
                kind, word = self.take()
                if kind not in ("name", "hname"):
                    self.fail(word)
                self.plain_name(kind, word)
                segs.append(("name", word))
            elif nxt == "[":
                self.take()
                kind, word = self.take()
                if kind != "num":
                    self.fail(word)
                self.take("]")
                segs.append(("index", int(word)))
            else:
                return ("path", tuple(segs))

    # Why: a placeholder, a built value, size() or a path: every place a value can come from
    def operand(self):
        kind, word = self.peek()
        if kind == "val":
            self.take()
            return ("val", word)
        if kind == "name" and word == "size" and self.peek(1)[1] == "(":
            self.take()
            self.take("(")
            p = self.path()
            self.take(")")
            return ("size", p)
        return self.path()

    # ---- conditions: OR < AND < NOT < comparison ----
    def condition(self):
        left = self.conjunction()
        while self.peek() == ("kw", "OR"):
            self.take()
            left = ("or", left, self.conjunction())
        return left

    # Why: AND binds tighter than OR
    def conjunction(self):
        left = self.negation()
        while self.peek() == ("kw", "AND"):
            self.take()
            left = ("and", left, self.negation())
        return left

    # Why: NOT binds tighter than AND
    def negation(self):
        if self.peek() == ("kw", "NOT"):
            self.take()
            return ("not", self.negation())
        return self.predicate()

    # Why: one test: a function, a comparison, BETWEEN, IN or a parenthesised condition
    def predicate(self):
        kind, word = self.peek()
        if word == "(":
            self.take()
            inner = self.condition()
            self.take(")")
            return inner
        if kind == "name" and self.peek(1)[1] == "(" and word != "size":
            self.take()
            self.take("(")
            args = [self.operand()]
            while self.peek()[1] == ",":
                self.take()
                args.append(self.operand())
            self.take(")")
            arity = {"attribute_exists": 1, "attribute_not_exists": 1, "begins_with": 2, "contains": 2,
                     "attribute_type": 2}
            if arity.get(word) != len(args):
                raise validation(f"Invalid {self.what}: Invalid function name or wrong arguments; function: {word}", self.op)
            if args[0][0] != "path":
                self.fail(word)
            return ("fn", word, tuple(args))
        left = self.operand()
        kind, word = self.peek()
        if word in _COMPARE:
            self.take()
            return ("cmp", word, left, self.operand())
        if word == "BETWEEN":
            self.take()
            lo = self.operand()
            self.take("AND")
            return ("between", left, lo, self.operand())
        if word == "IN":
            self.take()
            self.take("(")
            items = [self.operand()]
            while self.peek()[1] == ",":
                self.take()
                items.append(self.operand())
            self.take(")")
            return ("in", left, tuple(items))
        self.fail(word)

    # ---- updates ----
    def update(self):
        out = {"SET": [], "REMOVE": [], "ADD": [], "DELETE": []}
        seen = set()
        while self.peek()[0] is not None:
            kind, word = self.take()
            if kind != "kw" or word not in out:
                self.fail(word)
            if word in seen:
                raise validation(f'Invalid {self.what}: The "{word}" section can only be used once in an update expression;', self.op)
            seen.add(word)
            while True:
                if word == "SET":
                    p = self.path()
                    self.take("=")
                    out["SET"].append((p, self.set_value()))
                elif word == "REMOVE":
                    out["REMOVE"].append(self.path())
                else:
                    p = self.path()
                    out[word].append((p, self.operand()))
                if self.peek()[1] != ",":
                    break
                self.take()
        if not seen:
            self.fail(None)
        return out

    # Why: SET takes one + or - between two terms, as DynamoDB allows
    def set_value(self):
        left = self.set_term()
        word = self.peek()[1]
        if word in ("+", "-"):
            self.take()
            return ("plus" if word == "+" else "minus", left, self.set_term())
        return left

    # Why: a term of SET: if_not_exists, list_append or a plain operand
    def set_term(self):
        kind, word = self.peek()
        if kind == "name" and word in ("if_not_exists", "list_append") and self.peek(1)[1] == "(":
            self.take()
            self.take("(")
            a = self.operand()
            self.take(",")
            b = self.operand()
            self.take(")")
            if word == "if_not_exists" and a[0] != "path":
                self.fail(word)
            return (word, a, b)
        return self.operand()

    # ---- projections ----
    def projection(self):
        paths = [self.path()]
        while self.peek()[1] == ",":
            self.take()
            paths.append(self.path())
        return tuple(paths)


# Why a bounded cache: a reader that builds expression text with string formatting makes a new text per call; the
# oldest entry is dropped first, as in the SQL part's statement cache.
MAX_CACHED_EXPRESSIONS = 512


class ExpressionCache:
    """Parsed expressions by (kind, text), so a repeated expression is parsed once per part."""

    # Why per part: two parts never share state, so a world's run cannot depend on another world's cache.
    def __init__(self):
        self._cache = {}

    # Why: the parse happens once per distinct text; later calls are one dict lookup
    def get(self, kind, text, op):
        key = (kind, text)
        found = self._cache.get(key)
        if found is None:
            what = {"condition": "ConditionExpression", "filter": "FilterExpression", "key": "KeyConditionExpression",
                    "update": "UpdateExpression", "projection": "ProjectionExpression"}[kind]
            if not isinstance(text, str) or not text.strip():
                raise validation(f"Invalid {what}: The expression can not be empty;", op)
            p = _Parser(text, what, op)
            found = p.update() if kind == "update" else p.projection() if kind == "projection" else p.condition()
            p.done()
            if len(self._cache) >= MAX_CACHED_EXPRESSIONS:
                del self._cache[next(iter(self._cache))]
            self._cache[key] = found
        return found


# ---- evaluation --------------------------------------------------------------------------------------------------

class Binding:
    """ExpressionAttributeNames and ExpressionAttributeValues of one request, and which of them were used.

    Why the use is tracked: DynamoDB refuses a request whose names or values include one no expression uses, and one
    expression that uses a name it was not given; a reader's typo in a placeholder must fail as at work.
    """

    __slots__ = ("names", "values", "used_names", "used_values", "op")

    # Why the op: every error names the operation that failed.
    # Why the empty-set check here: DynamoDB validates ExpressionAttributeValues before it reads the item, so an empty
    #   set (`ADD tags :e`, `DELETE tags :e`, or one only a condition uses) is ValidationException, never
    #   ConditionalCheckFailed; every request that builds a Binding gets the check before its condition runs.
    #   Each value is checked under its own placeholder, because AWS names the key (":e") in the message.
    def __init__(self, names, values, op):
        self.names = names or {}
        self.values = values or {}
        for ref, v in (self.values.items() if isinstance(self.values, dict) else ()):
            check_no_empty_sets(v, op, ref)
        self.used_names = set()
        self.used_values = set()
        self.op = op

    # Why: a #name must be given in ExpressionAttributeNames, and using it marks it used
    def name(self, seg):
        kind, word = seg
        if kind == "lit" or not word.startswith("#"):
            return word
        if word not in self.names:
            raise validation(f"An expression attribute name used in the document path is not defined; attribute name: {word}", self.op)
        self.used_names.add(word)
        return self.names[word]

    # Why: a :value must be given in ExpressionAttributeValues, and using it marks it used
    def value(self, ref):
        if ref not in self.values:
            raise validation(f"An expression attribute value used in expression is not defined; attribute value: {ref}", self.op)
        self.used_values.add(ref)
        return self.values[ref]

    def use(self, node):
        """Record (and check) every placeholder an expression names, whether or not evaluation reaches it.

        Why statically: DynamoDB validates the whole expression before reading the item, so `if_not_exists(c, :z)`
        uses :z even when c exists, and an undefined placeholder fails even on a branch that would not run.
        """
        if type(node) is dict:
            for clause in node.values():
                for entry in clause:
                    self.use(entry)
            return
        if type(node) is not tuple or not node:
            return
        kind = node[0]
        if kind == "val" and type(node[1]) is str:
            self.value(node[1])
        elif kind == "path":
            for seg in node[1]:
                if seg[0] == "name":
                    self.name(seg)
        elif kind != "const":
            # Why all of a projection: it is a tuple of paths with no kind in front, and skipping its first path left
            # that path's #name marked unused, so the request was refused though DynamoDB takes it
            for part in node[1:] if type(kind) is str else node:
                if type(part) is tuple or type(part) is dict:
                    self.use(part)

    def check_unused(self):
        """DynamoDB's refusal of names or values the expressions never mention."""
        extra = set(self.values) - self.used_values
        if extra:
            raise validation(f"Value provided in ExpressionAttributeValues unused in expressions: keys: {{{', '.join(sorted(extra))}}}", self.op)
        extra = set(self.names) - self.used_names
        if extra:
            raise validation(f"Value provided in ExpressionAttributeNames unused in expressions: keys: {{{', '.join(sorted(extra))}}}", self.op)


def resolve_path(path, b):
    """A parsed path as concrete segments: attribute names as str, list indexes as int."""
    return tuple(seg[1] if seg[0] == "index" else b.name(seg) for seg in path[1])


def get_path(item, segs):
    """The value at `segs` inside `item`, or MISSING."""
    cur = item
    for s in segs:
        if type(s) is int:
            if type(cur) is not list or s >= len(cur):
                return MISSING
        elif type(cur) is not dict or s not in cur:
            return MISSING
        cur = cur[s]
    return cur


# Why: a placeholder, a built value, size() or a path: every place a value can come from
def operand(node, item, b):
    kind = node[0]
    if kind == "val":
        return b.value(node[1])
    if kind == "const":
        return node[1]
    if kind == "size":
        v = get_path(item, resolve_path(node[1], b))
        if v is MISSING or dtype(v) in ("N", "BOOL", "NULL"):
            return MISSING
        return Decimal(len(v) if type(v) is not str else len(v))
    return get_path(item, resolve_path(node, b))


# Why: the only types DynamoDB orders (numbers, strings, binary)
_ORDERED = frozenset({"N", "S", "B"})
# Why: the type names attribute_type() may ask for
_TYPES = ("S", "SS", "N", "NS", "B", "BS", "BOOL", "NULL", "L", "M")


# Why: DynamoDB's comparison rules: ordering only within N, S or B; equality is type-strict
def _compare(op, a, c):
    if a is MISSING or c is MISSING:
        # Why `<>` is true for a missing attribute: nothing is not-equal to a value; the ordering comparisons need both
        # sides present (DynamoDB documents a missing attribute as failing every ordering comparison).
        return op == "<>"
    if op == "=":
        return same(a, c)
    if op == "<>":
        return not same(a, c)
    ta = dtype(a)
    if ta not in _ORDERED or ta != dtype(c):
        return False
    return {"<": a < c, "<=": a <= c, ">": a > c, ">=": a >= c}[op]


def evaluate(node, item, b):
    """True when the condition holds for `item` (a dict; an empty dict for an item that does not exist)."""
    kind = node[0]
    if kind == "and":
        return evaluate(node[1], item, b) and evaluate(node[2], item, b)
    if kind == "or":
        return evaluate(node[1], item, b) or evaluate(node[2], item, b)
    if kind == "not":
        return not evaluate(node[1], item, b)
    if kind == "cmp":
        return _compare(node[1], operand(node[2], item, b), operand(node[3], item, b))
    if kind == "between":
        v, lo, hi = (operand(n, item, b) for n in node[1:])
        return _compare(">=", v, lo) and _compare("<=", v, hi)
    if kind == "in":
        v = operand(node[1], item, b)
        return any(_compare("=", v, operand(n, item, b)) for n in node[2])
    name, args = node[1], node[2]
    v = operand(args[0], item, b)
    if name == "attribute_exists":
        return v is not MISSING
    if name == "attribute_not_exists":
        return v is MISSING
    w = operand(args[1], item, b)
    if v is MISSING or w is MISSING:
        return False
    tv = dtype(v)
    if name == "attribute_type":
        if w not in _TYPES:
            raise validation(f"Invalid {b.op} request: Invalid attribute type name found; type: {w}", b.op)
        return tv == w
    if name == "begins_with":
        return tv in ("S", "B") and dtype(w) == tv and v.startswith(w)
    # contains: a substring, a set member or a list element
    if tv == "S":
        return dtype(w) == "S" and w in v
    if tv in ("SS", "NS", "BS"):
        return w in v
    if tv == "L":
        return any(same(x, w) for x in v)
    return False


def project(item, paths, b):
    """Only the attributes named by a ProjectionExpression, nested paths kept in their place."""
    out = {}
    for p in paths:
        segs = resolve_path(p, b)
        v = get_path(item, segs)
        if v is MISSING:
            continue
        cur = out
        for s, nxt in zip(segs, segs[1:]):
            # Why a list gets one element per projected index: DynamoDB returns `a[3]` as a one-element list under `a`.
            if type(cur) is list:
                cur.append([] if type(nxt) is int else {})
                cur = cur[-1]
            else:
                cur = cur.setdefault(s, [] if type(nxt) is int else {})
        if type(cur) is list:
            cur.append(copy_out(v))
        else:
            cur[segs[-1]] = copy_out(v)
    return out


