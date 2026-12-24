"""The openCypher subset of the graph database: text to a list of clauses. Why apart from graph.py: reading the
language and running it change for different reasons.

Clauses: MATCH (with WHERE), CREATE, MERGE (with ON CREATE SET and ON MATCH SET), SET, DELETE, DETACH DELETE and
RETURN (with ORDER BY and LIMIT). Anything else is a CypherSyntaxError that names it."""

import functools
import re

from ..errors import CypherSyntaxError

# Why a cap on path length: a longer walk over a dense graph does not finish inside a request
HOPS_MAX = 10
_TOKEN = re.compile(r"""\s+|//[^\n]*|(?P<str>'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")|(?P<num>\d+(?:\.\d+)?)|
    (?P<name>[A-Za-z_]\w*|`[^`]*`)|(?P<param>\$\w+)|(?P<sym><>|<=|>=|\+=|\.\.|[()\[\]{}:,.=<>*|+\-])""", re.X)
_CLAUSES = "MATCH, WHERE, CREATE, MERGE, SET, DELETE, DETACH DELETE, RETURN, ORDER BY and LIMIT"
_FUNCTIONS = ("count", "type", "labels")


def fail(message):
    return CypherSyntaxError("Neo.ClientError.Statement.SyntaxError", message)


class _Reader:
    def __init__(self, text):
        self.tokens, at = [], 0
        while at < len(text):
            found = _TOKEN.match(text, at)
            if found is None:
                raise fail(f"cannot read {text[at:at + 20]!r}")
            if found.lastgroup:
                self.tokens.append((found.lastgroup, found[0]))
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
        left = self.conjunction()
        while self.word("OR"):
            left = ("or", left, self.conjunction())
        return left

    def conjunction(self):
        left = self.negation()
        while self.word("AND"):
            left = ("and", left, self.negation())
        return left

    def negation(self):
        return ("not", self.negation()) if self.word("NOT") else self.comparison()

    def comparison(self):
        left = self.value()
        kind, text = self.peek()
        if kind == "sym" and text in ("=", "<>", "<", "<=", ">", ">="):
            self.at += 1
            return ("cmp", text, left, self.value())
        for words in (("IN",), ("STARTS", "WITH"), ("ENDS", "WITH"), ("CONTAINS",)):
            if self.word(*words):
                return ("cmp", words[0], left, self.value())
        if self.word("IS", "NULL"):
            return ("isnull", left)
        if self.word("IS", "NOT", "NULL"):
            return ("not", ("isnull", left))
        return left

    def value(self):
        kind, text = self.peek()
        self.at += 1
        if kind == "str":
            return ("lit", re.sub(r"\\(.)", lambda m: {"n": "\n", "t": "\t"}.get(m[1], m[1]), text[1:-1]))
        if kind == "num":
            return ("lit", float(text) if "." in text else int(text))
        if kind == "param":
            return ("param", text[1:])
        if kind == "sym" and text == "-" and self.peek()[0] == "num":
            return ("lit", -self.value()[1])
        if kind == "sym" and text == "(":
            inner = self.expr()
            self.need(")")
            return inner
        if kind == "sym" and text == "[":
            return ("list", self.listed("]", self.expr))
        if kind == "name":
            upper = text.upper()
            if upper in ("TRUE", "FALSE", "NULL"):
                return ("lit", {"TRUE": True, "FALSE": False, "NULL": None}[upper])
            if self.sym("("):
                function = text.lower()
                if function not in _FUNCTIONS:
                    raise fail(f"the function {text}() is not available; there are count, type and labels")
                if function == "count" and self.sym("*"):
                    self.need(")")
                    return ("count", None)
                inner = self.expr()
                self.need(")")
                return ("count", inner) if function == "count" else (function, inner)
            name = text.strip("`")
            return ("prop", name, self.name("a property")) if self.sym(".") else ("var", name)
        raise fail(f"unexpected {text or 'end of the query'!r}")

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
            high = low
        if high is None or high > HOPS_MAX or low > high:
            raise fail(f"a variable-length pattern needs an upper bound of at most {HOPS_MAX}, as in *1..3")
        return (low, high)

    def pattern(self):
        nodes, rels = [self.node()], []
        while self.peek() in (("sym", "-"), ("sym", "<")):
            rels.append(self.relationship())
            nodes.append(self.node())
        return (nodes, rels)

    def patterns(self):
        out = [self.pattern()]
        while self.sym(","):
            out.append(self.pattern())
        return out

    def set_item(self):
        var = self.name("a variable")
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
        start = self.at
        expr = self.expr()
        # Why the text as written: it is the column's name, as in the real database
        name = "".join(t for _, t in self.tokens[start:self.at])
        return (self.name("a name") if self.word("AS") else name, expr)

    def clauses(self):
        out = []
        while self.peek()[0] != "end":
            if out and out[-1][0] == "return":
                raise fail(f"nothing but ORDER BY and LIMIT may follow RETURN, not {self.peek()[1]!r}")
            if self.word("MATCH"):
                patterns = self.patterns()
                out.append(("match", patterns, self.expr() if self.word("WHERE") else None))
            elif self.word("CREATE"):
                out.append(("create", self.patterns()))
            elif self.word("MERGE"):
                pattern, on_create, on_match = self.pattern(), [], []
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
            elif self.word("DETACH", "DELETE") or self.word("DELETE"):
                detach = self.tokens[self.at - 2][1].upper() == "DETACH" if self.at > 1 else False
                names = [self.name("a variable")]
                while self.sym(","):
                    names.append(self.name("a variable"))
                out.append(("delete", names, detach))
            elif self.word("RETURN"):
                if self.peek()[1].upper() == "DISTINCT":
                    raise fail("DISTINCT is not available")
                items = [self.returned()]
                while self.sym(","):
                    items.append(self.returned())
                order, limit = [], None
                if self.word("ORDER", "BY"):
                    while True:
                        start = self.at
                        expr = self.expr()
                        text = "".join(t for _, t in self.tokens[start:self.at])
                        down = self.word("DESC") or self.word("DESCENDING")
                        if not down:
                            self.word("ASC")
                        order.append((text, expr, down))
                        if not self.sym(","):
                            break
                if self.word("LIMIT"):
                    limit = self.value()
                out.append(("return", items, order, limit))
            else:
                raise fail(f"{self.peek()[1]!r} is not available here; the clauses are {_CLAUSES}")
        if not out:
            raise fail("the query is empty")
        return tuple(out)


@functools.lru_cache(maxsize=256)
def parse(text):
    """The clauses of a query. Why cached: a request handler runs the same few texts again and again."""
    return _Reader(text).clauses()
