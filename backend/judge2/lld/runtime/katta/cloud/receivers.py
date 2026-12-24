"""What the names of the reader's files hold, so a method is read as a cloud call only on a client of its service.

Why its own file: the AWS and Azure wiring checks share it, and it loads no library code.
"""

import ast


class Holds:
    """name -> the labels (a service or a client class) it may hold. Why keys by name only, not by scope: one extra
    label only asks for an arrow the file does use somewhere."""

    def __init__(self, trees, make):
        """`make(call node)`: the label of the client the call makes, or None."""
        self._make, self._table = make, {}
        bound = []
        for tree in trees:
            for node in ast.walk(tree):
                if isinstance(node, ast.Assign):
                    bound += [(self._key(t), node.value) for t in node.targets]
                elif isinstance(node, (ast.AnnAssign, ast.NamedExpr)):
                    bound.append((self._key(node.target), node.value))
                elif isinstance(node, ast.withitem):
                    bound.append((self._key(node.optional_vars), node.context_expr))
                elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    # Why: `def sqs(): return boto3.client("sqs")` is how a client is often made on first use
                    bound += [("()" + node.name, r.value) for r in ast.walk(node) if isinstance(r, ast.Return)]
        bound = [(key, value) for key, value in bound if key is not None and value is not None]
        # Why twice: `self.sqs = sqs` or `client = make_client()` may stand above what it names
        for _ in range(2):
            for key, value in bound:
                found = self.of(value)
                if found:
                    self._table.setdefault(key, set()).update(found)

    @staticmethod
    def _key(target):
        """A plain name, or `.name` for an attribute of any object. Why apart: `self.sqs` is not the local `sqs`."""
        if isinstance(target, ast.Name):
            return target.id
        return "." + target.attr if isinstance(target, ast.Attribute) else None

    def of(self, node):
        """The labels of an expression; empty when it is not known to be a client."""
        if isinstance(node, ast.Call):
            made = self._make(node, self)
            if made is not None:
                return {made}
            func = node.func
            name = func.id if isinstance(func, ast.Name) else func.attr if isinstance(func, ast.Attribute) else None
            return self._table.get(f"(){name}", set())
        if isinstance(node, ast.Name):
            return self._table.get(node.id, set())
        if isinstance(node, ast.Attribute):
            # Why: a boto3 resource hands out its client as `.meta.client`
            if node.attr == "client" and isinstance(node.value, ast.Attribute) and node.value.attr == "meta":
                return self.of(node.value.value)
            # Why the bare name too: `clients.sqs` of a helper module is that module's `sqs`
            return self._table.get("." + node.attr, set()) | self._table.get(node.attr, set())
        if isinstance(node, ast.IfExp):
            return self.of(node.body) | self.of(node.orelse)
        if isinstance(node, ast.BoolOp):
            return set().union(*(self.of(v) for v in node.values))
        return set()
