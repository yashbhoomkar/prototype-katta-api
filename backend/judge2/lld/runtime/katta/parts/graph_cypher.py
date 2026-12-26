"""The openCypher subset of the graph database: text to a list of clauses. Why apart from graph.py: reading the
language and running it change for different reasons.

Clauses: MATCH and OPTIONAL MATCH (with WHERE, shortestPath), UNWIND, WITH, CREATE, MERGE (with ON CREATE SET and
ON MATCH SET), SET, REMOVE, DELETE, DETACH DELETE and RETURN (with DISTINCT, ORDER BY, SKIP and LIMIT). Anything else
is a CypherSyntaxError that names it. Behaviour recorded from Neo4j 5 (backend/test/twins/neo4j)."""

import functools
import re

from ..errors import CypherSyntaxError

# Why a cap on path length: a longer walk over a dense graph does not finish inside a request
HOPS_MAX = 15
_TOKEN = re.compile(r"""\s+|//[^\n]*|(?P<str>'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")|(?P<num>\d+(?:\.\d+)?)|
    (?P<name>[A-Za-z_]\w*|`[^`]*`)|(?P<param>\$\w+)|(?P<sym><>|<=|>=|\+=|\.\.|[()\[\]{}:,.=<>*|+\-/%])""", re.X)
_CLAUSES = "MATCH, OPTIONAL MATCH, WHERE, UNWIND, WITH, CREATE, MERGE, SET, REMOVE, DELETE, DETACH DELETE and RETURN"
AGGREGATES = ("count", "sum", "min", "max", "avg", "collect")
# name -> how many arguments (None: one or more)
_FUNCTIONS = {"type": 1, "labels": 1, "size": 1, "length": 1, "nodes": 1, "relationships": 1, "toupper": 1,
              "tolower": 1, "tostring": 1, "tointeger": 1, "exists": 1, "coalesce": None}


def fail(message):
    return CypherSyntaxError("Neo.ClientError.Statement.SyntaxError", message)


class _Reader:
    def __init__(self, text):
        # Why positions too: a column with no AS is named with the text exactly as written
        self.text, self.spans = text, []
        self.tokens, at = [], 0
        while at < len(text):
            found = _TOKEN.match(text, at)
            if found is None:
                raise fail(f"cannot read {text[at:at + 20]!r}")
            if found.lastgroup:
                self.tokens.append((found.lastgroup, found[0]))
                self.spans.append(found.span(found.lastgroup))
            at = found.end()
        self.at = 0

    def peek(self, ahead=0):
        i = self.at + ahead
        return self.tokens[i] if i < len(self.tokens) else ("end", "")

    def word(self, *words):
        """Take the next keywords when they are these."""
        for i, word in enumerate(words):
            kind, text = self.peek(i)
            if kind != "name" or text.upper() != word:
                return False
        self.at += len(words)
        return True

    def sym(self, symbol):
        if self.peek() == ("sym", symbol):
            self.at += 1
            return True
        return False

    def need(self, symbol):
        if not self.sym(symbol):
            raise fail(f"expected {symbol!r} before {self.peek()[1] or 'the end'!r}")

    def name(self, what):
        kind, text = self.peek()
        if kind != "name":
            raise fail(f"expected {what} before {text or 'the end'!r}")
        self.at += 1
        return text.strip("`")

    # ---- expressions, loosest first; each is a tuple (kind, ...) --------------------------------------------
    def expr(self):
        left = self.exclusive()
        while self.word("OR"):
            left = ("or", left, self.exclusive())
        return left

    def exclusive(self):
        left = self.conjunction()
        while self.word("XOR"):
            left = ("xor", left, self.conjunction())
        return left

    def conjunction(self):
        left = self.negation()
        while self.word("AND"):
            left = ("and", left, self.negation())
        return left

    def negation(self):
        return ("not", self.negation()) if self.word("NOT") else self.comparison()

    def comparison(self):
        left = self.sum()
        kind, text = self.peek()
        if kind == "sym" and text in ("=", "<>", "<", "<=", ">", ">="):
            self.at += 1
            return ("cmp", text, left, self.sum())
        for words in (("IN",), ("STARTS", "WITH"), ("ENDS", "WITH"), ("CONTAINS",)):
            if self.word(*words):
                return ("cmp", words[0], left, self.sum())
        if self.word("IS", "NULL"):
            return ("isnull", left)
        if self.word("IS", "NOT", "NULL"):
            return ("not", ("isnull", left))
        return left

    def sum(self):
        left = self.product()
        while self.peek() in (("sym", "+"), ("sym", "-")):
            self.at += 1
            left = ("math", self.tokens[self.at - 1][1], left, self.product())
        return left

    def product(self):
        left = self.value()
        while self.peek() in (("sym", "*"), ("sym", "/"), ("sym", "%")):
            self.at += 1
            left = ("math", self.tokens[self.at - 1][1], left, self.value())
        return left

    def predicate(self):
        """A pattern used as a condition, `(a)-[:F]->(b)`; None when the bracket is not one."""
        back = self.at
        try:
            found = self.pattern()
        except CypherSyntaxError:
            found = None
        if found is not None and found[1]:
            return ("pattern", found)
        self.at = back
        return None

    def value(self):
        if self.peek() == ("sym", "("):
            found = self.predicate()
            if found:
                return found
        kind, text = self.peek()
        self.at += 1
        if kind == "str":
            return ("lit", re.sub(r"\\(.)", lambda m: {"n": "\n", "t": "\t"}.get(m[1], m[1]), text[1:-1]))
        if kind == "num":
            return ("lit", float(text) if "." in text else int(text))
        if kind == "param":
            return ("param", text[1:])
        if kind == "sym" and text == "-":
            if self.peek()[0] == "num":
                return ("lit", -self.value()[1])
            return ("math", "-", ("lit", 0), self.value())
        if kind == "sym" and text == "(":
            inner = self.expr()
            self.need(")")
            return inner
        if kind == "sym" and text == "{":
            return ("map", self.listed("}", self.entry))
        if kind == "sym" and text == "[":
            return ("list", self.listed("]", self.expr))
        if kind == "name":
            upper = text.upper()
            if upper in ("TRUE", "FALSE", "NULL"):
                return ("lit", {"TRUE": True, "FALSE": False, "NULL": None}[upper])
            if self.sym("("):
                return self.call(text)
            name = text.strip("`")
            return ("prop", name, self.name("a property")) if self.sym(".") else ("var", name)
        raise fail(f"unexpected {text or 'end of the query'!r}")

    def call(self, text):
        function = text.lower()
        if function in AGGREGATES:
            if function == "count" and self.sym("*"):
                self.need(")")
                return ("agg", "count", None, False)
            distinct = self.word("DISTINCT")
            inner = self.expr()
            self.need(")")
            return ("agg", function, inner, distinct)
        if function not in _FUNCTIONS:
            raise fail(f"the function {text}() is not available; there are {', '.join((*AGGREGATES, *_FUNCTIONS))}")
        args = self.listed(")", self.expr)
        if not args or (_FUNCTIONS[function] is not None and len(args) != _FUNCTIONS[function]):
            raise fail(f"wrong number of arguments for {text}()")
        return ("call", function, args)

    def listed(self, close, item):
        out = []
        if self.sym(close):
            return out
        while True:
            out.append(item())
            if self.sym(close):
                return out
            self.need(",")

    def entry(self):
        key = self.name("a property name")
        self.need(":")
        return key, self.expr()

    def props(self):
        if self.sym("{"):
            return self.listed("}", self.entry)
        if self.peek()[0] == "param":
            raise fail("a whole parameter as a property map is not available in a pattern; write {key: $value}")
        return []

    # ---- patterns ---------------------------------------------------------------------------------------------
    def node(self):
        self.need("(")
        var = self.name("a variable") if self.peek()[0] == "name" else None
        labels = []
        while self.sym(":"):
            labels.append(self.name("a label"))
        props = self.props()
        self.need(")")
        return (var, tuple(labels), props)

    def relationship(self):
        """(var, types, props, hops or None, direction) with direction "out", "in" or "both"."""
        left = self.sym("<")
        self.need("-")
        var, types, props, hops = None, [], [], None
        if self.sym("["):
            var = self.name("a variable") if self.peek()[0] == "name" else None
            if self.sym(":"):
                types.append(self.name("a relationship type"))
                while self.sym("|"):
                    self.sym(":")
                    types.append(self.name("a relationship type"))
            if self.sym("*"):
                hops = self.hops()
            props = self.props()
            self.need("]")
        self.need("-")
        right = self.sym(">")
        if left and right:
            raise fail("a relationship points one way")
        return (var, tuple(types), props, hops, "in" if left else "out" if right else "both")

    def hops(self):
        def number():
            kind, text = self.peek()
            if kind == "num" and "." not in text:
                self.at += 1
                return int(text)
            return None
        low = number()
        if self.sym(".."):
            low, high = 1 if low is None else low, number()
        else:
            high, low = low, 1 if low is None else low
        if high is not None and (high > HOPS_MAX or low > high):
            raise fail(f"a variable-length pattern goes at most {HOPS_MAX} hops here, as in *1..3")
        return (low, high)

    def pattern(self):
        nodes, rels = [self.node()], []
        while self.peek() in (("sym", "-"), ("sym", "<")):
            rels.append(self.relationship())
            nodes.append(self.node())
        return (nodes, rels)

    def named(self):
        """A pattern, or `p = pattern`, or `p = shortestPath(pattern)`: (nodes, rels, path name, shortest)."""
        path = None
        if self.peek()[0] == "name" and self.peek(1) == ("sym", "="):
            path = self.name("a variable")
            self.at += 1
        if self.word("SHORTESTPATH"):
            self.need("(")
            nodes, rels = self.pattern()
            self.need(")")
            if len(rels) != 1:
                raise fail("shortestPath takes a pattern with one relationship")
            return (nodes, rels, path, True)
        return (*self.pattern(), path, False)

    def patterns(self):
        out = [self.named()]
        while self.sym(","):
            out.append(self.named())
        return out

    def set_item(self):
        var = self.name("a variable")
        if self.peek() == ("sym", ":"):
            labels = []
            while self.sym(":"):
                labels.append(self.name("a label"))
            return ("label", var, tuple(labels))
        if self.sym("."):
            key = self.name("a property")
            self.need("=")
            return ("prop", var, key, self.expr())
        for symbol, kind in (("+=", "add"), ("=", "replace")):
            if self.sym(symbol):
                if self.sym("{"):
                    return (kind, var, ("map", self.listed("}", self.entry)))
                return (kind, var, self.expr())
        raise fail("SET takes n.key = value, n += {...} or n = {...}")

    def set_items(self):
        out = [self.set_item()]
        while self.sym(","):
            out.append(self.set_item())
        return out

    def returned(self):
        first = self.at
        expr = self.expr()
        # Why the text as written: it is the column's name, as in the real database
        name = self.text[self.spans[first][0]:self.spans[self.at - 1][1]]
        return (self.name("a name") if self.word("AS") else name, expr)

    def projection(self):
        """What follows RETURN or WITH: (distinct, items, order, skip, limit)."""
        distinct = self.word("DISTINCT")
        items = [self.returned()]
        while self.sym(","):
            items.append(self.returned())
        order, skip, limit = [], None, None
        if self.word("ORDER", "BY"):
            while True:
                expr = self.expr()
                down = self.word("DESC") or self.word("DESCENDING")
                if not down:
                    self.word("ASC") or self.word("ASCENDING")
                order.append((expr, down))
                if not self.sym(","):
                    break
        if self.word("SKIP"):
            skip = self.value()
        if self.word("LIMIT"):
            limit = self.value()
        return (distinct, items, order, skip, limit)

    def matched(self, optional):
        patterns = self.patterns()
        return ("match", patterns, self.expr() if self.word("WHERE") else None, optional)

    def clauses(self):
        out = []
        while self.peek()[0] != "end":
            if out and out[-1][0] == "return":
                raise fail(f"nothing but ORDER BY, SKIP and LIMIT may follow RETURN, not {self.peek()[1]!r}")
            if self.word("OPTIONAL", "MATCH"):
                out.append(self.matched(True))
            elif self.word("MATCH"):
                out.append(self.matched(False))
            elif self.word("CREATE"):
                out.append(("create", self.patterns()))
            elif self.word("MERGE"):
                pattern, on_create, on_match = self.named(), [], []
                if pattern[3]:
                    raise fail("MERGE cannot take shortestPath")
                while True:
                    if self.word("ON", "CREATE", "SET"):
                        on_create += self.set_items()
                    elif self.word("ON", "MATCH", "SET"):
                        on_match += self.set_items()
                    else:
                        break
                out.append(("merge", pattern, on_create, on_match))
            elif self.word("SET"):
                out.append(("set", self.set_items()))
            elif self.word("REMOVE"):
                out.append(("remove", self.listed_items(self.removed)))
            elif self.word("DETACH", "DELETE"):
                out.append(("delete", self.listed_items(lambda: self.name("a variable")), True))
            elif self.word("DELETE"):
                out.append(("delete", self.listed_items(lambda: self.name("a variable")), False))
            elif self.word("UNWIND"):
                expr = self.expr()
                if not self.word("AS"):
                    raise fail("UNWIND takes AS and a name")
                out.append(("unwind", expr, self.name("a name")))
            elif self.word("WITH"):
                projection = self.projection()
                out.append(("with", projection, self.expr() if self.word("WHERE") else None))
            elif self.word("RETURN"):
                out.append(("return", self.projection()))
            else:
                raise fail(f"{self.peek()[1]!r} is not available here; the clauses are {_CLAUSES}")
        if not out:
            raise fail("the query is empty")
        # Why: the real database refuses a query that only reads and returns nothing
        if out[-1][0] in ("match", "unwind", "with"):
            raise fail("the query must end with RETURN or with a change")
        return tuple(out)

    def listed_items(self, item):
        out = [item()]
        while self.sym(","):
            out.append(item())
        return out

    def removed(self):
        var = self.name("a variable")
        if self.sym("."):
            return ("prop", var, self.name("a property"))
        self.need(":")
        return ("label", var, self.name("a label"))


@functools.lru_cache(maxsize=256)
def parse(text):
    """The clauses of a query. Why cached: a request handler runs the same few texts again and again."""
    return _Reader(text).clauses()
