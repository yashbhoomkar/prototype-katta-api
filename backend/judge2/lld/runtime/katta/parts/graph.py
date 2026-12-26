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

import math

from ..errors import ConstraintError, CypherTypeError, Neo4jClientError, Neo4jError, ServiceUnavailable
from .base import PartConfigError, config_line
from .graph_cypher import HOPS_MAX, fail, parse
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
        # Why a dict: labels(n) lists them in the order they were added
        self.id, self.labels, self.props, self.out, self.in_ = id, dict.fromkeys(labels), {}, {}, {}


class _R:
    __slots__ = ("id", "type", "start", "end", "props")

    def __init__(self, id, kind, start, end):
        self.id, self.type, self.start, self.end, self.props = id, kind, start, end, {}


class _P:
    """A path bound by `p = ...`."""
    __slots__ = ("nodes", "rels")

    def __init__(self, nodes, rels):
        self.nodes, self.rels = nodes, rels


def _client(code, message):
    return Neo4jClientError(f"Neo.ClientError.Statement.{code}", message)


def _wrong_type(message):
    return CypherTypeError("Neo.ClientError.Statement.TypeError", message)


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
        writes = [c[0] for c in clauses if c[0] in ("create", "merge", "set", "remove", "delete")]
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
                kind = clause[0]
                if kind == "match":
                    rows = self._matching(clause[1], clause[2], clause[3], rows)
                elif kind == "create":
                    rows = [self._create(clause[1], row) for row in rows]
                elif kind == "merge":
                    rows = [r for row in rows for r in self._merge(*clause[1:], row)]
                elif kind == "set":
                    for row in rows:
                        self._set(clause[1], row)
                elif kind == "remove":
                    for row in rows:
                        self._remove(clause[1], row)
                elif kind == "delete":
                    self._delete(clause[1], clause[2], rows)
                elif kind == "unwind":
                    rows = [{**row, clause[2]: item} for row in rows for item in _listed(self._eval(clause[1], row))]
                elif kind == "with":
                    keys, out = self._project(clause[1], rows)
                    rows = [dict(zip(keys, values)) for values in out]
                    if clause[2] is not None:
                        rows = [r for r in rows if self._eval(clause[2], r) is True]
                    keys = []
                else:
                    keys, out = self._project(clause[1], rows)
                    seen = {}
                    records = [[self._outward(v, seen) for v in values] for values in out]
        except BaseException:
            for undo in reversed(self._undo):
                undo()
            raise
        finally:
            self._undo = []
        ctx.detail = {"walked": self._walked, "rows": len(records)}
        return keys, records, self._counts

    # ---- matching ---------------------------------------------------------------------------------------------
    def _matching(self, patterns, where, optional, rows):
        out = []
        for row in rows:
            hits = [r for r in self._match(patterns, row) if where is None or self._eval(where, r) is True]
            if not hits and optional:
                # Why nulls and one row: OPTIONAL MATCH keeps the row and leaves what it did not find empty
                missing = dict(row)
                for nodes, rels, path, _ in patterns:
                    for var in [n[0] for n in nodes] + [r[0] for r in rels] + [path]:
                        if var is not None:
                            missing.setdefault(var, None)
                hits = [missing]
            out += hits
        return out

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

    def _sides(self, node, direction):
        return ([(rel, "end") for rel in node.out.values()] if direction != "in" else []) + \
               ([(rel, "start") for rel in node.in_.values()] if direction != "out" else [])

    def _count_walk(self):
        self._walked += 1
        if self._walked > _WALK_MAX:
            raise Neo4jError("Neo.TransientError.General.OutOfMemoryError",
                             f"the query walks more than {_WALK_MAX} relationships; narrow the pattern")

    def _shortest(self, pattern, row, used):
        """One shortest path per pair of ends, found breadth first."""
        (first, last), (rel_part,), path_name, _ = pattern
        var, types, props, hops, direction = rel_part
        low, high = hops or (1, 1)
        out = []
        for start in self._starts(first, row):
            if not self._fits(first, start, row):
                continue
            frontier, seen = [(start, [], [start])], {start.id}
            for depth in range(1, (high or HOPS_MAX) + 1):
                ahead = []
                for here, path, visited in frontier:
                    for rel, far in self._sides(here, direction):
                        self._count_walk()
                        node = getattr(rel, far)
                        if node.id in seen or (types and rel.type not in types) or not self._same(rel.props, props, row):
                            continue
                        seen.add(node.id)
                        step = (node, path + [rel], visited + [node])
                        ahead.append(step)
                        if depth >= low and self._fits(last, node, row):
                            bound = dict(row)
                            for name, value in ((first[0], start), (last[0], node), (var, step[1]),
                                                (path_name, _P(step[2], step[1]))):
                                if name is not None:
                                    bound[name] = value
                            out.append((bound, used))
                frontier = ahead
                if not frontier:
                    break
        return out

    def _walk(self, pattern, row, used):
        nodes, rels, path_name, shortest = pattern
        if shortest:
            return self._shortest(pattern, row, used)
        # Why from the end when only it is known: the walk then starts at one node, not at every node of a label
        if rels and not self._anchored(nodes[0], row) and self._anchored(nodes[-1], row):
            flip = {"in": "out", "out": "in", "both": "both"}
            nodes = nodes[::-1]
            rels = [(*r[:4], flip[r[4]]) for r in rels[::-1]]
            backwards = True
        else:
            backwards = False
        out = []

        def step(i, at, row, used, walked):
            if i == len(rels):
                if path_name is not None:
                    # Why turned round: the path reads in the order the pattern was written
                    seq = walked[::-1] if backwards else walked
                    visited = [at if backwards else first_node[0]]
                    for rel in seq:
                        visited.append(rel.end if rel.start is visited[-1] else rel.start)
                    row = {**row, path_name: _P(visited, seq)}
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
                    step(i + 1, here, bound, used, walked + path)
                if len(path) == high:
                    return
                for rel, far in self._sides(here, direction):
                    self._count_walk()
                    # Why refused and not cut: a `*` with no bound would otherwise answer with too little, silently
                    if len(path) == HOPS_MAX and rel.id not in used:
                        raise Neo4jError("Katta.NotAvailable", f"the path is longer than {HOPS_MAX} hops; give a bound")
                    if rel.id in used or (types and rel.type not in types) or not self._same(rel.props, props, row):
                        continue
                    extend(getattr(rel, far), path + [rel], used | {rel.id})

            extend(at, [], used)

        first_node = [None]
        for start in self._starts(nodes[0], row):
            self._walked += 1
            if self._fits(nodes[0], start, row):
                first_node[0] = start
                step(0, start, row if nodes[0][0] is None else {**row, nodes[0][0]: start}, used, [])
        return out

    # ---- writing ----------------------------------------------------------------------------------------------
    def _new_id(self):
        self._next += 1
        return str(self._next)

    def _create(self, patterns, row):
        row = dict(row)
        for nodes, rels, path_name, shortest in patterns:
            if shortest:
                raise fail("shortestPath only finds, it cannot create")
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
            if path_name is not None:
                raise fail("a path cannot be named while it is created")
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
            # Why null is skipped: a property given as null is not stored and not counted
            if value is not None:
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
            raise _wrong_type(f"a property cannot hold {type(value).__name__}")
        had = item.props.get(key)
        if had is None and value is None:
            return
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
            # Why nothing: SET on what OPTIONAL MATCH did not find does nothing
            if target is None and var in row:
                continue
            if kind == "label" and isinstance(target, _N):
                for label in item[2]:
                    self._label(target, label)
                continue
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

    def _label(self, node, label, remove=False):
        """Add or remove one label, keeping the label list and the constraints true."""
        if (label in node.labels) != remove:
            return
        keys = [(key, index) for (at, key), index in self._unique.items() if at == label and key in node.props]
        for key, index in keys:
            value = node.props[key]
            if not remove and index.get(value, node) is not node:
                raise _constraint(f"a node with label {label} and property {key} = {value!r} already exists")

        def put(on):
            if on:
                node.labels[label] = None
                self._labels.setdefault(label, {})[node.id] = node
            else:
                del node.labels[label]
                del self._labels[label][node.id]
            for key, index in keys:
                self._index(index, node, None if on else node.props[key], node.props[key] if on else None)

        put(not remove)
        self._undo.append(lambda: put(remove))
        self._counts["labels_removed" if remove else "labels_added"] = \
            self._counts.get("labels_removed" if remove else "labels_added", 0) + 1

    def _remove(self, items, row):
        for kind, var, name in items:
            target = row.get(var)
            if target is None and var in row:
                continue
            if not isinstance(target, (_N, _R)) or (kind == "label" and not isinstance(target, _N)):
                raise fail(f"REMOVE needs a node or a relationship, and {var} is not one")
            if kind == "prop":
                self._put(target, name, None)
            else:
                self._label(target, name, remove=True)

    def _merge(self, pattern, on_create, on_match, row):
        # Why refused: MERGE cannot match on null, so it would create a new node on every run
        if any(self._eval(e, row) is None for part in (*pattern[0], *pattern[1]) for _, e in part[2]):
            raise _client("SemanticError", "Cannot merge using a null property value")
        found = self._match([pattern], row)
        if not found:
            # Why a direction is chosen: MERGE may name none, and then creates left to right
            nodes, rels, path_name, _ = pattern
            made = self._create([(nodes, [(*r[:4], "out") if r[4] == "both" else r for r in rels], path_name, False)],
                                row)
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
                raise _client("ParameterMissing", f"Expected parameter(s): {expr[1]}")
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
        if kind == "xor":
            a, b = self._eval(expr[1], row), self._eval(expr[2], row)
            return None if a is None or b is None else (a is True) != (b is True)
        if kind == "math":
            return _math(expr[1], self._eval(expr[2], row), self._eval(expr[3], row))
        if kind == "pattern":
            return bool(self._match([(*expr[1], None, False)], row))
        if kind == "call":
            return self._function(expr[1], [self._eval(e, row) for e in expr[2]])
        if kind == "agg":
            return self._aggregate(expr, row)
        raise fail(f"{kind} is not available")

    def _function(self, name, args):
        value = args[0]
        if name == "coalesce":
            return next((a for a in args if a is not None), None)
        if name == "exists":
            return value not in (None, False)
        if value is None:
            return None
        if name == "type" and isinstance(value, _R):
            return value.type
        if name == "labels" and isinstance(value, _N):
            return list(value.labels)
        if name == "size" and isinstance(value, (list, str)):
            return len(value)
        if name == "length" and isinstance(value, _P):
            return len(value.rels)
        if name in ("nodes", "relationships") and isinstance(value, _P):
            return list(value.nodes if name == "nodes" else value.rels)
        if name in ("toupper", "tolower") and isinstance(value, str):
            return value.upper() if name == "toupper" else value.lower()
        if name == "tostring" and isinstance(value, _SCALARS):
            return ("true" if value else "false") if isinstance(value, bool) else str(value)
        if name == "tointeger" and isinstance(value, _SCALARS):
            try:
                return int(float(value)) if isinstance(value, str) else int(value)
            except ValueError:
                return None
        raise _wrong_type(f"{name}() does not take a {type(value).__name__}")

    def _aggregate(self, expr, row):
        _, name, inner, distinct = expr
        # Why from the row: _project puts the rows of one group there; anywhere else an aggregate has no meaning
        if _GROUP not in row:
            raise fail(f"{name}() is only available in RETURN and WITH")
        group = row[_GROUP]
        if inner is None:
            return len(group)
        values = [v for v in (self._eval(inner, r) for r in group) if v is not None]
        if distinct:
            values = list({_key(v): v for v in values}.values())
        if name == "count":
            return len(values)
        if name == "collect":
            return values
        if name in ("min", "max"):
            return (min if name == "min" else max)(values, key=_key, default=None)
        if not all(type(v) in (int, float) for v in values):
            raise _wrong_type(f"{name}() takes numbers")
        if name == "sum":
            return sum(values)
        return sum(values) / len(values) if values else None

    def _project(self, projection, rows):
        """RETURN and WITH: (column names, the values of each row), grouped when a column aggregates."""
        distinct, items, order, skip, limit = projection
        keys = [name for name, _ in items]
        if len(set(keys)) != len(keys):
            raise fail("two columns have the same name")
        grouped = [_aggregates(e) for _, e in items]
        if any(grouped):
            groups = {}
            for row in rows:
                values = [None if agg else self._eval(e, row) for (_, e), agg in zip(items, grouped)]
                groups.setdefault(tuple(map(_key, values)), []).append(row)
            # Why one group from nothing: count() of no rows is 0, when no other column names a group
            if not groups and all(grouped):
                groups[()] = []
            out = []
            for group in groups.values():
                scope = {**(group[0] if group else {}), _GROUP: group}
                out.append(([self._eval(e, scope) for _, e in items], {}))
        else:
            out = [([self._eval(e, row) for _, e in items], row) for row in rows]
        if distinct:
            out = list({tuple(map(_key, values)): (values, row) for values, row in out}.values())
        # Why from the last key to the first: the sort is stable, so the first key decides
        for expr, down in reversed(order):
            def ordered(pair, expr=expr):
                values, row = pair
                # Why the returned column first: after grouping there is no single row to read the key from
                for i, (_, returned) in enumerate(items):
                    if returned == expr:
                        return _key(values[i])
                return _key(self._eval(expr, {**row, **dict(zip(keys, values))}))
            out.sort(key=ordered, reverse=down)
        for bound, what in ((skip, "SKIP"), (limit, "LIMIT")):
            if bound is None:
                continue
            count = self._eval(bound, {})
            if type(count) is not int or count < 0:
                raise fail(f"{what} takes a whole number")
            out = out[count:] if what == "SKIP" else out[:count]
        return keys, [values for values, _ in out]

    def _outward(self, value, seen):
        """A copy for the reader: stored nodes and relationships become result objects."""
        if isinstance(value, _N):
            if value.id not in seen:
                seen[value.id] = Node(value.id, value.labels, {k: _copy(v) for k, v in value.props.items()})
            return seen[value.id]
        if isinstance(value, _R):
            return Relationship(value.id, value.type, {k: _copy(v) for k, v in value.props.items()},
                                self._outward(value.start, seen), self._outward(value.end, seen))
        if isinstance(value, _P):
            raise fail("returning a whole path is not available; return nodes(p), relationships(p) or length(p)")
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
    if isinstance(value, _P):
        return (6, tuple(int(r.id) for r in value.rels))
    if isinstance(value, str):
        return (1, value)
    if isinstance(value, bool):
        return (2, value)
    if isinstance(value, (int, float)):
        return (3, value)
    if isinstance(value, list):
        return (4, tuple(map(_key, value)))
    return (5, tuple(sorted((k, _key(v)) for k, v in value.items())))


# Why a key no query can write: the rows of one group travel with it to the aggregate functions
_GROUP = "\0group"


def _aggregates(expr):
    """Whether an expression holds count(), sum() and the like."""
    if isinstance(expr, tuple):
        return expr[:1] == ("agg",) or any(_aggregates(e) for e in expr[1:])
    return isinstance(expr, list) and any(_aggregates(e) for e in expr)


def _listed(value):
    """UNWIND: null gives no rows, a single value gives one."""
    return [] if value is None else value if isinstance(value, list) else [value]


def _math(op, a, b):
    """Arithmetic as the real database does it: null stays null, whole numbers divide towards zero."""
    if a is None or b is None:
        return None
    if op == "+":
        if isinstance(a, list) or isinstance(b, list):
            return (a if isinstance(a, list) else [a]) + (b if isinstance(b, list) else [b])
        if (isinstance(a, str) and type(b) in (str, int, float)) or (isinstance(b, str) and type(a) in (int, float)):
            return str(a) + str(b)
    if type(a) not in (int, float) or type(b) not in (int, float):
        raise _wrong_type(f"cannot apply {op} to {type(a).__name__} and {type(b).__name__}")
    whole = type(a) is int and type(b) is int
    if op in ("/", "%"):
        if b == 0:
            if whole:
                raise _client("ArithmeticError", "/ by zero")
            return float("nan") if a == 0 or op == "%" else math.copysign(float("inf"), a)
        if op == "%":
            return int(math.fmod(a, b)) if whole else math.fmod(a, b)
        if not whole:
            return a / b
        out = abs(a) // abs(b)
        return out if (a < 0) == (b < 0) else -out
    return a + b if op == "+" else a - b if op == "-" else a * b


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
