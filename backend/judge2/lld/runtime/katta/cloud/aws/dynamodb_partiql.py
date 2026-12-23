"""The part of PartiQL for DynamoDB this simulation reads: one statement becomes the request that does the same work.

Why a translation and no second engine: each statement then costs, fails and changes exactly as its API call does.
What is read: SELECT (attributes or *, WHERE, ORDER BY the sort key), INSERT INTO ... VALUE, UPDATE ... SET/REMOVE,
DELETE FROM, with ? parameters. Anything else is refused with what was not understood. (Developer Guide, PartiQL.)
"""

import re
from decimal import DecimalException

from ...parts.kv_values import DYNAMODB_CONTEXT, validation

_TOKEN = re.compile(r"""\s*(?:(?P<str>'(?:[^']|'')*')|(?P<quoted>"(?:[^"]|"")*")|(?P<num>-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)
    |(?P<op><<|>>|<>|!=|<=|>=|[=<>()\[\]{},.?:*+-])|(?P<name>[A-Za-z_][A-Za-z0-9_]*))""", re.VERBOSE)
_COMPARE = ("=", "<>", "<", "<=", ">", ">=")


class _Reader:
    """A statement's tokens, read from left to right."""

    def __init__(self, text, parameters, op):
        self.op, self.parameters, self.used, self.i = op, parameters, 0, 0
        self.tokens, at, text = [], 0, text.strip().rstrip(";").rstrip()
        while at < len(text):
            found = _TOKEN.match(text, at)
            if not found:
                self.refuse(f"unexpected text {text[at:at + 12]!r}")
            kind = found.lastgroup
            self.tokens.append((kind, found.group(kind)))
            at = found.end()

    def refuse(self, why):
        raise validation(f"Statement wasn't well formed, can't be processed: {why} (the simulated PartiQL reads "
                         "SELECT, INSERT, UPDATE and DELETE on one table)", self.op)

    def peek(self, k=0):
        return self.tokens[self.i + k] if self.i + k < len(self.tokens) else (None, "")

    def take(self):
        token = self.peek()
        if token[0] is None:
            self.refuse("the statement ends too early")
        self.i += 1
        return token

    def word(self, word, needed=False):
        """Take `word` (any case) if it is next."""
        kind, text = self.peek()
        if kind in ("name", "op") and text.upper() == word:
            self.i += 1
            return True
        if needed:
            self.refuse(f"expected {word}, found {text or 'the end'!r}")
        return False

    def identifier(self):
        kind, text = self.take()
        if kind == "quoted":
            return text[1:-1].replace('""', '"')
        if kind != "name":
            self.refuse(f"expected a name, found {text!r}")
        return text

    def value(self):
        """A literal or the next ? parameter, as a stored value."""
        kind, text = self.take()
        if kind == "str":
            return text[1:-1].replace("''", "'")
        if kind == "num":
            try:
                return DYNAMODB_CONTEXT.create_decimal(text)
            except DecimalException:
                self.refuse(f"the number {text} is out of range")
        if text == "?":
            if self.used >= len(self.parameters):
                self.refuse("Number of parameters in request and statement don't match")
            self.used += 1
            return self.parameters[self.used - 1]
        if text.upper() in ("TRUE", "FALSE"):
            return text.upper() == "TRUE"
        if text.upper() == "NULL":
            return None
        if text == "[":
            return self.sequence("]")
        if text == "<<":
            return set(self.sequence(">>"))
        if text == "{":
            out = {}
            while not self.word("}"):
                key = self.value()
                self.word(":", True)
                out[key] = self.value()
                self.word(",")
            return out
        self.refuse(f"expected a value, found {text!r}")

    def sequence(self, close):
        out = []
        while not self.word(close):
            out.append(self.value())
            self.word(",")
        return out

    # ---- conditions, as the tuples the store's evaluator runs (parts/kv_expr.py) ----------------------------------
    def path(self):
        segments = [("lit", self.identifier())]
        while True:
            if self.word("."):
                segments.append(("lit", self.identifier()))
            elif self.word("["):
                at = self.value()
                self.word("]", True)
                segments.append(int(at))
            else:
                return "path", tuple(segments)

    def condition(self):
        node = self.both()
        while self.word("OR"):
            node = ("or", node, self.both())
        return node

    def both(self):
        node = self.one()
        while self.word("AND"):
            node = ("and", node, self.one())
        return node

    def one(self):
        if self.word("NOT"):
            return "not", self.one()
        if self.word("("):
            node = self.condition()
            self.word(")", True)
            return node
        kind, text = self.peek()
        if kind == "name" and text.lower() in ("begins_with", "contains") and self.peek(1)[1] == "(":
            self.take()
            self.word("(", True)
            path = self.path()
            self.word(",", True)
            value = self.value()
            self.word(")", True)
            return "fn", text.lower(), (path, ("const", value))
        path = self.path()
        if self.word("BETWEEN"):
            low = self.value()
            self.word("AND", True)
            return "between", path, ("const", low), ("const", self.value())
        if self.word("IN"):
            close = ")" if self.word("(") else (self.word("[", True), "]")[1]
            return "in", path, tuple(("const", v) for v in self.sequence(close))
        if self.word("IS"):
            absent = self.word("NOT")
            self.word("MISSING", True)
            return "fn", "attribute_exists" if absent else "attribute_not_exists", (path,)
        verb = self.take()[1]
        verb = "<>" if verb == "!=" else verb
        if verb not in _COMPARE:
            self.refuse(f"unknown comparison {verb!r}")
        return "cmp", verb, path, ("const", self.value())

    def done(self):
        if self.peek()[0] is not None:
            self.refuse(f"unexpected {self.peek()[1]!r}")
        if self.used != len(self.parameters):
            self.refuse("Number of parameters in request and statement don't match")


def _ands(node):
    if node is None:
        return
    if node[0] == "and":
        yield from _ands(node[1])
        yield from _ands(node[2])
    else:
        yield node


def _joined(nodes):
    out = None
    for node in nodes:
        out = node if out is None else ("and", out, node)
    return out


def _on(node, name):
    """Whether a condition is a test of the top-level attribute `name`."""
    path = node[2] if node[0] == "cmp" else node[1] if node[0] in ("between", "in") else \
        node[2][0] if node[0] == "fn" else None
    return path is not None and path[1] == (("lit", name),)


def _split(where, pk, sk):
    """(the = test of the partition key, the sort-key test a key condition allows, the other tests)."""
    tests = list(_ands(where))
    hashed = next((t for t in tests if t[0] == "cmp" and t[1] == "=" and _on(t, pk)), None)
    ranged = None
    if sk is not None:
        ranged = next((t for t in tests if _on(t, sk) and (t[0] == "between" or (t[0] == "cmp" and t[1] != "<>")
                                                           or (t[0] == "fn" and t[1] == "begins_with"))), None)
    return hashed, ranged, [t for t in tests if t is not hashed and t is not ranged]


def _mentions(node, name):
    if node[0] in ("and", "or"):
        return _mentions(node[1], name) or _mentions(node[2], name)
    return _mentions(node[1], name) if node[0] == "not" else _on(node, name)


class _Names:
    """#n and :v placeholders for an expression written from a statement."""

    def __init__(self):
        self.names, self.values = {}, {}

    def name(self, name):
        for key, held in self.names.items():
            if held == name:
                return key
        key = f"#n{len(self.names)}"
        self.names[key] = name
        return key

    def path(self, path):
        out = ""
        for segment in path[1]:
            out += f"[{segment}]" if type(segment) is int else ("." if out else "") + self.name(segment[1])
        return out

    def value(self, value):
        key = f":v{len(self.values)}"
        self.values[key] = value
        return key

    def into(self, request):
        if self.names:
            request["ExpressionAttributeNames"] = self.names
        if self.values:
            request["ExpressionAttributeValues"] = self.values


def _table(read, schema):
    name = read.identifier()
    index = read.identifier() if read.word(".") else None
    if name not in schema:
        from .errors import ClientError
        raise ClientError({"Error": {"Code": "ResourceNotFoundException",
                                     "Message": f"Requested resource not found: Table: {name} not found"},
                           "ResponseMetadata": {"HTTPStatusCode": 400}}, read.op)
    return name, index


def _key(read, where, pk, sk):
    """The item an UPDATE or DELETE names, and what is left of its WHERE as a condition."""
    wanted = [n for n in (pk, sk) if n is not None]
    tests = list(_ands(where))
    key, taken = {}, []
    for name in wanted:
        found = next((t for t in tests if t[0] == "cmp" and t[1] == "=" and _on(t, name)), None)
        if found is None:
            read.refuse(f"the WHERE clause must give the whole primary key with = ({', '.join(wanted)})")
        key[name] = found[3][1]
        taken.append(found)
    return key, _joined(t for t in tests if t not in taken)


def _select(read, schema):
    columns = None
    if not read.word("*"):
        columns = [read.path()]
        while read.word(","):
            columns.append(read.path())
    read.word("FROM", True)
    name, index = _table(read, schema)
    where = read.condition() if read.word("WHERE") else None
    order = None
    if read.word("ORDER"):
        read.word("BY", True)
        column = read.identifier()
        backwards = read.word("DESC")
        if not backwards:
            read.word("ASC")
        order = column, backwards
    read.done()
    pk, _, sk, _, indexes, _, _ = schema[name]
    if index is not None:
        if index not in indexes:
            raise validation(f"The table does not have the specified index: {index}", read.op)
        pk, _, sk, _ = indexes[index]
    hashed, ranged, rest = _split(where, pk, sk)
    out, made = {"TableName": name}, _Names()
    if columns is not None:
        out["ProjectionExpression"] = ", ".join(made.path(c) for c in columns)
    if hashed is None:
        # Why refused: DynamoDB reads several keys for IN or OR on the partition key, which a Scan would price wrongly
        if where is not None and _mentions(where, pk):
            read.refuse(f"IN or OR on the partition key {pk} is not available here; select one key per statement")
        if order is not None:
            read.refuse("ORDER BY needs the partition key in the WHERE clause")
        kind = "Scan"
        if where is not None:
            out["FilterExpression"] = where
    else:
        if order is not None and order[0] != sk:
            read.refuse("ORDER BY may only name the sort key")
        whole = index is None and (sk is None or (ranged is not None and ranged[0] == "cmp" and ranged[1] == "="))
        if whole and not rest:
            kind = "GetItem"
            out["Key"] = {pk: hashed[3][1], **({sk: ranged[3][1]} if sk is not None else {})}
        else:
            kind = "Query"
            out["KeyConditionExpression"] = _joined(t for t in (hashed, ranged) if t is not None)
            if rest:
                out["FilterExpression"] = _joined(rest)
            if order is not None and order[1]:
                out["ScanIndexForward"] = False
    if index is not None:
        out["IndexName"] = index
    made.into(out)
    return kind, out


def _insert(read, schema):
    read.word("INTO", True)
    name, _ = _table(read, schema)
    read.word("VALUE", True)
    item = read.value()
    read.done()
    if not isinstance(item, dict):
        read.refuse("VALUE takes one item, written {'name': value, ...}")
    pk = schema[name][0]
    # Why the condition: INSERT never writes over an item
    return "PutItem", {"TableName": name, "Item": item, "ConditionExpression": "attribute_not_exists(#k)",
                       "ExpressionAttributeNames": {"#k": pk}}


def _returning(read, out, allowed):
    if read.word("RETURNING"):
        which, side = read.take()[1].upper(), read.take()[1].upper()
        read.word("*", True)
        wanted = f"{which}_{side}" if which == "ALL" else f"UPDATED_{side}"
        if which not in ("ALL", "MODIFIED") or wanted not in allowed:
            read.refuse(f"RETURNING {which} {side} * is not offered here")
        out["ReturnValues"] = wanted


def _update(read, schema):
    name, _ = _table(read, schema)
    made, sets, removes = _Names(), [], []
    while True:
        if read.word("SET"):
            target = made.path(read.path())
            read.word("=", True)
            sets.append(f"{target} = {_term(read, made)}")
            while read.word(","):
                target = made.path(read.path())
                read.word("=", True)
                sets.append(f"{target} = {_term(read, made)}")
        elif read.word("REMOVE"):
            removes.append(made.path(read.path()))
        else:
            break
    if not sets and not removes:
        read.refuse("UPDATE needs a SET or a REMOVE")
    read.word("WHERE", True)
    pk, _, sk = schema[name][:3]
    key, rest = _key(read, read.condition(), pk, sk)
    # Why it must exist: UPDATE never makes an item
    exists = ("fn", "attribute_exists", (("path", (("lit", pk),)),))
    out = {"TableName": name, "Key": key, "ConditionExpression": exists if rest is None else ("and", exists, rest),
           "UpdateExpression": " ".join(([f"SET {', '.join(sets)}"] if sets else [])
                                        + ([f"REMOVE {', '.join(removes)}"] if removes else []))}
    _returning(read, out, ("ALL_OLD", "ALL_NEW", "UPDATED_OLD", "UPDATED_NEW"))
    read.done()
    made.into(out)
    return "UpdateItem", out


def _term(read, made):
    """The right side of a SET: a value, an attribute, list_append(a, b), and one + or -."""
    def operand():
        kind, text = read.peek()
        if kind == "name" and text.lower() == "list_append" and read.peek(1)[1] == "(":
            read.take()
            read.word("(", True)
            first = operand()
            read.word(",", True)
            second = operand()
            read.word(")", True)
            return f"list_append({first}, {second})"
        if kind in ("name", "quoted") and text.upper() not in ("TRUE", "FALSE", "NULL"):
            return made.path(read.path())
        return made.value(read.value())

    left = operand()
    for sign in ("+", "-"):
        if read.word(sign):
            return f"{left} {sign} {operand()}"
    # Why: "a -1" reads as a number token with its sign
    kind, text = read.peek()
    if kind == "num" and text.startswith("-"):
        read.take()
        return f"{left} - {made.value(DYNAMODB_CONTEXT.create_decimal(text[1:]))}"
    return left


def _delete(read, schema):
    read.word("FROM", True)
    name, _ = _table(read, schema)
    read.word("WHERE", True)
    pk, _, sk = schema[name][:3]
    key, rest = _key(read, read.condition(), pk, sk)
    out = {"TableName": name, "Key": key}
    if rest is not None:
        out["ConditionExpression"] = rest
    _returning(read, out, ("ALL_OLD",))
    read.done()
    return "DeleteItem", out


_STATEMENTS = {"SELECT": _select, "INSERT": _insert, "UPDATE": _update, "DELETE": _delete}


def plan(statement, parameters, schema, op):
    """(operation, request with stored values) for one statement. `schema` {table: (pk, type, sk, type, indexes, ...)}."""
    read = _Reader(statement, parameters, op)
    make = _STATEMENTS.get(read.take()[1].upper())
    if make is None:
        read.refuse("only SELECT, INSERT, UPDATE and DELETE are read")
    return make(read, schema)
