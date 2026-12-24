"""The graph database simulator: nodes and relationships with properties, queried in a subset of openCypher
(graph_cypher.py).

The file is `<name>.yaml`, and may be empty:
    constraints:                      # a property that no two nodes of the label may share
      - {label: User, property: id}

What it keeps from the real service: one statement is one transaction (an error changes nothing), a relationship is
used once per MATCH, a node with relationships needs DETACH DELETE, uniqueness constraints hold, MERGE matches the whole
pattern or creates it. Not modelled: transactions of several statements, indexes other than the constraints', and a
query's time does not grow with what it walks.
"""

from ..errors import ConstraintError, Neo4jError, ServiceUnavailable
from .base import PartConfigError, config_line
from .graph_cypher import fail, parse
from .managed import ManagedPart, settings
from .registry import register

# Why a cap: a pattern over a dense graph grows without bound, and no request survives it
_WALK_MAX = 100_000
_SCALARS = (str, int, float, bool)


class Node:
    """A node as a result holds it: `n["name"]`, `n.get("name")`, `n.labels`, `dict(n)`."""

    __slots__ = ("element_id", "labels", "_props")

    def __init__(self, element_id, labels, props):
        self.element_id, self.labels, self._props = element_id, frozenset(labels), props

    def __getitem__(self, key):
        return self._props[key]

    def __contains__(self, key):
        return key in self._props

    def get(self, key, default=None):
        return self._props.get(key, default)

    def keys(self):
        return self._props.keys()

    def values(self):
        return self._props.values()

    def items(self):
        return self._props.items()

    def __eq__(self, other):
        return type(other) is type(self) and other.element_id == self.element_id

    def __hash__(self):
        return hash((type(self).__name__, self.element_id))

    def __repr__(self):
        return f"<{type(self).__name__} element_id={self.element_id!r} properties={self._props!r}>"


class Relationship(Node):
    __slots__ = ("type", "start_node", "end_node")

    def __init__(self, element_id, kind, props, start, end):
        super().__init__(element_id, (), props)
        self.type, self.start_node, self.end_node = kind, start, end


class _N:
    """A stored node."""
    __slots__ = ("id", "labels", "props", "out", "in_")

    def __init__(self, id, labels):
        self.id, self.labels, self.props, self.out, self.in_ = id, set(labels), {}, {}, {}


class _R:
    __slots__ = ("id", "type", "start", "end", "props")

    def __init__(self, id, kind, start, end):
        self.id, self.type, self.start, self.end, self.props = id, kind, start, end, {}


def _constraint(message):
    return ConstraintError("Neo.ClientError.Schema.ConstraintValidationFailed", message)


def _copy(value):
    return list(value) if isinstance(value, list) else value


@register("graph-database")
class GraphPart(ManagedPart):
    def __init__(self, name, spec, env):
        self._lat = env.latency
        super().__init__(name, env, self._lat["read_ms"])
        declared = settings(spec, {"constraints"}).get("constraints") or []
        line = config_line(spec.get("lines"), "constraints")
        if not isinstance(declared, list) or \
                not all(isinstance(c, dict) and set(c) == {"label", "property"} and
                        all(isinstance(v, str) and v for v in c.values()) for c in declared):
            raise PartConfigError("constraints is a list of {label: User, property: id}", line)
        # (label, property) -> value -> node; also the only index a query can start from
        self._unique = {(c["label"], c["property"]): {} for c in declared}
        self._nodes, self._labels, self._next = {}, {}, 0
        self._rels = 0
        self._stats = {"requests": 0, "reads": 0, "writes": 0}

    def _down_error(self, url):
        return ServiceUnavailable(f"could not connect to {url}")

    def _slow_error(self, url):
        return ServiceUnavailable(f"read timed out: {url}")

    # ---- one statement ----------------------------------------------------------------------------------------
    def handle(self, request, ctx):
        # Why a third argument: a client that only reads (Spanner Graph's GQL) says so, and the statement is judged by
        # this part's own parse, the one that runs it, so nothing written another way slips through
        query, params, *read_only = request.args
        clauses = parse(query)
        writes = [c[0] for c in clauses if c[0] in ("create", "merge", "set", "delete")]
        if writes and read_only and read_only[0]:
            raise fail(f"{writes[0].upper()} writes, and this query may only read")
        ctx.operation = writes[0].upper() if writes else clauses[0][0].upper()
        self._open(ctx)
        if writes:
            ctx.latency_us += (self._lat["write_ms"] - self._lat["read_ms"]) * 1000
        self._stats["requests"] += 1
        self._stats["writes" if writes else "reads"] += 1
        self._params, self._undo, self._walked = params, [], 0
        self._counts = dict.fromkeys(("nodes_created", "nodes_deleted", "relationships_created",
                                      "relationships_deleted", "properties_set", "labels_added"), 0)
        rows, keys, records = [{}], [], []
        try:
            for clause in clauses:
                if clause[0] == "match":
                    rows = [r for row in rows for r in self._match(clause[1], row)
                            if clause[2] is None or self._eval(clause[2], r) is True]
                elif clause[0] == "create":
                    rows = [self._create(clause[1], row) for row in rows]
                elif clause[0] == "merge":
                    rows = [r for row in rows for r in self._merge(*clause[1:], row)]
                elif clause[0] == "set":
                    for row in rows:
                        self._set(clause[1], row)
                elif clause[0] == "delete":
                    self._delete(clause[1], clause[2], rows)
                else:
                    keys, records = self._return(clause, rows)
        except BaseException:
            for undo in reversed(self._undo):
                undo()
            raise
        finally:
            self._undo = []
        ctx.detail = {"walked": self._walked, "rows": len(records)}
        return keys, records, self._counts

    # ---- matching ---------------------------------------------------------------------------------------------
    def _match(self, patterns, row):
        """Every way the patterns fit, each relationship used once."""
        found = [(row, frozenset())]
        for pattern in patterns:
            found = [hit for r, used in found for hit in self._walk(pattern, r, used)]
        return [r for r, _ in found]

    def _starts(self, node, row):
        var, labels, props = node
        if var is not None and var in row:
            return [row[var]] if isinstance(row[var], _N) else []
        for key, expr in props:
            for label in labels:
                index = self._unique.get((label, key))
                if index is not None:
                    value = self._eval(expr, row)
                    hit = index.get(value) if type(value) in _SCALARS else None
                    return [hit] if hit else []
        if labels:
            return list(self._labels.get(labels[0], {}).values())
        return list(self._nodes.values())

    def _anchored(self, node, row):
        var, labels, props = node
        return (var in row) or any((label, key) in self._unique for label in labels for key, _ in props)

    def _fits(self, node, stored, row):
        var, labels, props = node
        if var is not None and var in row and row[var] is not stored:
            return False
        return all(x in stored.labels for x in labels) and self._same(stored.props, props, row)

    def _same(self, have, wanted, row):
        return all(_equal(have.get(k), self._eval(e, row)) is True for k, e in wanted)

    def _walk(self, pattern, row, used):
        nodes, rels = pattern
        # Why from the end when only it is known: the walk then starts at one node, not at every node of a label
        if rels and not self._anchored(nodes[0], row) and self._anchored(nodes[-1], row):
            flip = {"in": "out", "out": "in", "both": "both"}
            nodes = nodes[::-1]
            rels = [(*r[:4], flip[r[4]]) for r in rels[::-1]]
            backwards = True
        else:
            backwards = False
        out = []

        def step(i, at, row, used):
            if i == len(rels):
                out.append((row, used))
                return
            var, types, props, hops, direction = rels[i]
            low, high = hops or (1, 1)

            def extend(here, path, used):
                if len(path) >= low and self._fits(nodes[i + 1], here, row):
                    bound = dict(row)
                    if nodes[i + 1][0] is not None:
                        bound[nodes[i + 1][0]] = here
                    if var is not None:
                        value = (path[::-1] if backwards else list(path)) if hops else path[0]
                        if var in bound and bound[var] != value:
                            return
                        bound[var] = value
                    step(i + 1, here, bound, used)
                if len(path) == high:
                    return
                sides = ([(at_rel, "end") for at_rel in here.out.values()] if direction != "in" else []) + \
                        ([(at_rel, "start") for at_rel in here.in_.values()] if direction != "out" else [])
                for rel, far in sides:
                    self._walked += 1
                    if self._walked > _WALK_MAX:
                        raise Neo4jError("Neo.TransientError.General.OutOfMemoryError",
                                         f"the query walks more than {_WALK_MAX} relationships; narrow the pattern")
                    if rel.id in used or (types and rel.type not in types) or not self._same(rel.props, props, row):
                        continue
                    extend(getattr(rel, far), path + [rel], used | {rel.id})

            extend(at, [], used)

        for start in self._starts(nodes[0], row):
            self._walked += 1
            if self._fits(nodes[0], start, row):
                step(0, start, row if nodes[0][0] is None else {**row, nodes[0][0]: start}, used)
        return out

    # ---- writing ----------------------------------------------------------------------------------------------
    def _new_id(self):
        self._next += 1
        return str(self._next)

    def _create(self, patterns, row):
        row = dict(row)
        for nodes, rels in patterns:
            made = []
            for var, labels, props in nodes:
                if var is not None and var in row:
                    if labels or props or not isinstance(row[var], _N) or not rels:
                        raise fail(f"the variable {var} is already bound")
                    made.append(row[var])
                    continue
                node = self._add_node(labels, {k: self._eval(e, row) for k, e in props})
                made.append(node)
                if var is not None:
                    row[var] = node
            for i, (var, types, props, hops, direction) in enumerate(rels):
                if len(types) != 1 or hops or direction == "both":
                    raise fail("a new relationship needs one type, a direction and no length")
                start, end = (made[i], made[i + 1]) if direction == "out" else (made[i + 1], made[i])
                rel = self._add_rel(types[0], start, end)
                for k, e in props:
                    self._put(rel, k, self._eval(e, row))
                if var is not None:
                    row[var] = rel
        return row

    def _add_node(self, labels, props):
        node = _N(self._new_id(), labels)
        self._nodes[node.id] = node
        for label in node.labels:
            self._labels.setdefault(label, {})[node.id] = node
        self._undo.append(lambda: self._unlink_node(node))
        self._counts["nodes_created"] += 1
        self._counts["labels_added"] += len(node.labels)
        for key, value in props.items():
            self._put(node, key, value)
        return node

    def _unlink_node(self, node):
        del self._nodes[node.id]
        for label in node.labels:
            del self._labels[label][node.id]

    def _add_rel(self, kind, start, end):
        rel = _R(self._new_id(), kind, start, end)
        self._link(rel)
        self._undo.append(lambda: self._unlink(rel))
        self._counts["relationships_created"] += 1
        return rel

    def _link(self, rel):
        rel.start.out[rel.id] = rel
        rel.end.in_[rel.id] = rel
        self._rels += 1

    def _unlink(self, rel):
        del rel.start.out[rel.id]
        del rel.end.in_[rel.id]
        self._rels -= 1

    def _put(self, item, key, value):
        """Set or (with null) remove one property, keeping the constraints true."""
        if value is not None and not (type(value) in _SCALARS or
                                      (isinstance(value, list) and all(type(v) in _SCALARS for v in value))):
            raise Neo4jError("Neo.ClientError.Statement.TypeError", f"a property cannot hold {type(value).__name__}")
        had = item.props.get(key)
        if isinstance(item, _N):
            for label in item.labels:
                index = self._unique.get((label, key))
                if index is None:
                    continue
                if value is not None:
                    if isinstance(value, list):
                        raise _constraint(f"{label}.{key} is unique and cannot hold a list")
                    if index.get(value, item) is not item:
                        raise _constraint(f"a node with label {label} and property {key} = {value!r} already exists")
                self._index(index, item, had, value)
                self._undo.append(lambda i=index, h=had, v=value: self._index(i, item, v, h))
        self._store(item, key, value)
        self._undo.append(lambda: self._store(item, key, had))
        self._counts["properties_set"] += 1

    def _index(self, index, node, old, new):
        if old is not None:
            index.pop(old, None)
        if new is not None:
            index[new] = node

    def _store(self, item, key, value):
        if value is None:
            item.props.pop(key, None)
        else:
            item.props[key] = _copy(value)

    def _set(self, items, row):
        for item in items:
            kind, var = item[0], item[1]
            target = row.get(var)
            if not isinstance(target, (_N, _R)):
                raise fail(f"SET needs a node or a relationship, and {var} is not one")
            if kind == "prop":
                self._put(target, item[2], self._eval(item[3], row))
                continue
            values = self._eval(item[2], row)
            if not isinstance(values, dict):
                raise fail("SET with = or += takes a map")
            if kind == "replace":
                for key in [k for k in target.props if k not in values]:
                    self._put(target, key, None)
            for key, value in values.items():
                self._put(target, key, value)

    def _merge(self, pattern, on_create, on_match, row):
        found = self._match([pattern], row)
        if not found:
            # Why a direction is chosen: MERGE may name none, and then creates left to right
            nodes, rels = pattern
            made = self._create([(nodes, [(*r[:4], "out") if r[4] == "both" else r for r in rels])], row)
            self._set(on_create, made)
            return [made]
        for hit in found:
            self._set(on_match, hit)
        return found

    def _delete(self, names, detach, rows):
        nodes, rels = {}, {}
        for row in rows:
            for name in names:
                if name not in row:
                    raise fail(f"the variable {name} is not defined")
                value = row[name]
                for item in value if isinstance(value, list) else [value]:
                    if isinstance(item, _N):
                        nodes[item.id] = item
                    elif isinstance(item, _R):
                        rels[item.id] = item
        for node in nodes.values():
            held = {**node.out, **node.in_}
            if detach:
                rels.update(held)
            elif any(r not in rels for r in held):
                raise _constraint("cannot delete a node that still has relationships; use DETACH DELETE")
        for rel in rels.values():
            if rel.id in rel.start.out:
                self._unlink(rel)
                self._undo.append(lambda r=rel: self._link(r))
                self._counts["relationships_deleted"] += 1
        for node in nodes.values():
            if node.id not in self._nodes:
                continue
            for key in list(node.props):
                if any((label, key) in self._unique for label in node.labels):
                    self._put(node, key, None)
            self._unlink_node(node)
            self._undo.append(lambda n=node: self._relink_node(n))
            self._counts["nodes_deleted"] += 1

    def _relink_node(self, node):
        self._nodes[node.id] = node
        for label in node.labels:
            self._labels.setdefault(label, {})[node.id] = node

    # ---- values and RETURN ------------------------------------------------------------------------------------
    def _eval(self, expr, row):
        kind = expr[0]
        if kind == "lit":
            return expr[1]
        if kind == "param":
            if expr[1] not in self._params:
                raise Neo4jError("Neo.ClientError.Statement.ParameterMissing", f"Expected parameter(s): {expr[1]}")
            return self._params[expr[1]]
        if kind == "var":
            if expr[1] not in row:
                raise fail(f"the variable {expr[1]} is not defined")
            return row[expr[1]]
        if kind == "prop":
            target = self._eval(("var", expr[1]), row)
            if isinstance(target, dict):
                return target.get(expr[2])
            return target.props.get(expr[2]) if isinstance(target, (_N, _R)) else None
        if kind == "list":
            return [self._eval(e, row) for e in expr[1]]
        if kind == "map":
            return {k: self._eval(e, row) for k, e in expr[1]}
        if kind == "cmp":
            return _compare(expr[1], self._eval(expr[2], row), self._eval(expr[3], row))
        if kind == "isnull":
            return self._eval(expr[1], row) is None
        if kind == "not":
            value = self._eval(expr[1], row)
            return None if value is None else value is not True
        if kind in ("and", "or"):
            both = (self._eval(expr[1], row), self._eval(expr[2], row))
            stop = kind == "or"
            if stop in both:
                return stop
            return None if None in both else not stop
        if kind == "type":
            target = self._eval(expr[1], row)
            return target.type if isinstance(target, _R) else None
        if kind == "labels":
            target = self._eval(expr[1], row)
            return sorted(target.labels) if isinstance(target, _N) else None
        raise fail("count() is only available in RETURN")

    def _return(self, clause, rows):
        _, items, order, limit = clause
        keys = [name for name, _ in items]
        counting = [i for i, (_, e) in enumerate(items) if e[0] == "count"]
        if counting:
            groups = {}
            for row in rows:
                values = [None if e[0] == "count" else self._eval(e, row) for _, e in items]
                group = groups.setdefault(tuple(map(_key, values)), (values, [0] * len(items)))
                for i in counting:
                    inner = items[i][1][1]
                    group[1][i] += inner is None or self._eval(inner, row) is not None
            if not groups and len(counting) == len(items):
                groups[()] = ([None] * len(items), [0] * len(items))
            out = [([n[i] if i in counting else v[i] for i in range(len(items))], {}) for v, n in groups.values()]
        else:
            out = [([self._eval(e, row) for _, e in items], row) for row in rows]
        # Why from the last key to the first: the sort is stable, so the first key decides
        for text, expr, down in reversed(order):
            def ordered(pair, text=text, expr=expr):
                values, row = pair
                if text in keys:
                    return _key(values[keys.index(text)])
                # Why the returned column: after grouping there is no single row to count or read the key from
                if counting:
                    for i, (_, returned) in enumerate(items):
                        if returned == expr:
                            return _key(values[i])
                return _key(self._eval(expr, {**row, **dict(zip(keys, values))}))
            out.sort(key=ordered, reverse=down)
        if limit is not None:
            most = self._eval(limit, {})
            if type(most) is not int or most < 0:
                raise fail("LIMIT takes a whole number")
            out = out[:most]
        seen = {}
        return keys, [[self._outward(v, seen) for v in values] for values, _ in out]

    def _outward(self, value, seen):
        """A copy for the reader: stored nodes and relationships become result objects."""
        if isinstance(value, _N):
            if value.id not in seen:
                seen[value.id] = Node(value.id, value.labels, {k: _copy(v) for k, v in value.props.items()})
            return seen[value.id]
        if isinstance(value, _R):
            return Relationship(value.id, value.type, {k: _copy(v) for k, v in value.props.items()},
                                self._outward(value.start, seen), self._outward(value.end, seen))
        if isinstance(value, list):
            return [self._outward(v, seen) for v in value]
        if isinstance(value, dict):
            return {k: self._outward(v, seen) for k, v in value.items()}
        return value

    # ---- the world's actions ----------------------------------------------------------------------------------
    def flush(self):
        self._nodes.clear()
        self._labels.clear()
        self._rels = 0
        for index in self._unique.values():
            index.clear()

    def snapshot(self):
        return {"nodes": [{"id": n.id, "labels": sorted(n.labels), "properties": dict(n.props)}
                          for n in self._nodes.values()],
                "relationships": [{"id": r.id, "type": r.type, "start": r.start.id, "end": r.end.id,
                                   "properties": dict(r.props)}
                                  for n in self._nodes.values() for r in n.out.values()]}

    def sizes(self):
        return {"nodes": len(self._nodes), "relationships": self._rels}

    def stats(self):
        return dict(self._stats)


def _key(value):
    """A sortable, hashable stand-in for any value; null sorts last ascending, as in the real database."""
    if value is None:
        return (9, 0)
    if isinstance(value, (_N, _R)):
        return (0, int(value.id))
    if isinstance(value, str):
        return (1, value)
    if isinstance(value, bool):
        return (2, value)
    if isinstance(value, (int, float)):
        return (3, value)
    if isinstance(value, list):
        return (4, tuple(map(_key, value)))
    return (5, tuple(sorted((k, _key(v)) for k, v in value.items())))


def _equal(a, b):
    """Cypher's equality: null with anything is null, and true is not 1."""
    if a is None or b is None:
        return None
    return _key(a) == _key(b)


def _compare(op, a, b):
    if op in ("=", "<>"):
        same = _equal(a, b)
        return None if same is None else same == (op == "=")
    if a is None or b is None:
        return None
    if op == "IN":
        if not isinstance(b, list):
            raise fail("IN takes a list")
        return any(_equal(a, x) is True for x in b)
    if op in ("STARTS", "ENDS", "CONTAINS"):
        if not isinstance(a, str) or not isinstance(b, str):
            return None
        return a.startswith(b) if op == "STARTS" else a.endswith(b) if op == "ENDS" else b in a
    ka, kb = _key(a), _key(b)
    if ka[0] != kb[0]:
        return None
    return {"<": ka < kb, "<=": ka <= kb, ">": ka > kb, ">=": ka >= kb}[op]
