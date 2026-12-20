"""Rewrites the reader's attribute stores into guarded calls, after the static check and before compiling.

Why a rewrite and not only a check: whether `a.b = v` is safe depends on what `a` IS at run time (the reader's own
class or instance, or a class shared with every other world), which no syntax tree can show. The statement is
replaced by a call that looks at the object (owned.py). Line numbers are copied from the original statement, so
traces and error messages still point at the reader's line.

The helper names are dunder names: the static check refuses a dunder name in the reader's source, so the reader can
neither call, replace nor shadow them; they live in the restricted builtins.
"""

import ast
import itertools

SET = "__katta_setattr__"
DEL = "__katta_delattr__"
AUG = "__katta_augattr__"

# Why a map from the AST operator to the in-place function name used by owned._AUG_OPERATORS.
_AUG_NAMES = {
    ast.Add: "iadd", ast.Sub: "isub", ast.Mult: "imul", ast.Div: "itruediv", ast.FloorDiv: "ifloordiv",
    ast.Mod: "imod", ast.Pow: "ipow", ast.LShift: "ilshift", ast.RShift: "irshift", ast.BitOr: "ior",
    ast.BitAnd: "iand", ast.BitXor: "ixor", ast.MatMult: "imatmul",
}


def _call(helper, args, like):
    node = ast.Expr(ast.Call(ast.Name(helper, ast.Load()), args, []))
    return ast.copy_location(node, like)


class _Rewriter(ast.NodeTransformer):
    def __init__(self):
        self._temp = itertools.count(1)

    def _temp_name(self):
        # Why a dunder temp name: the reader cannot write one, so it cannot collide with its own variables.
        return f"__katta_t{next(self._temp)}__"

    def _replace_attrs(self, target, stores):
        """Replace each Attribute inside an assignment target with a temp Name; record (attr node, temp) pairs."""
        if isinstance(target, ast.Attribute):
            name = self._temp_name()
            stores.append((target, name))
            return ast.copy_location(ast.Name(name, ast.Store()), target)
        if isinstance(target, (ast.Tuple, ast.List)):
            target.elts = [self._replace_attrs(e, stores) for e in target.elts]
        elif isinstance(target, ast.Starred):
            target.value = self._replace_attrs(target.value, stores)
        return target

    def visit_Assign(self, node):
        self.generic_visit(node)
        stores = []
        node.targets = [self._replace_attrs(t, stores) for t in node.targets]
        if not stores:
            return node
        # `a.b = c.d = v`: value evaluated once into temps, then each attribute set through the guard.
        out = [node]
        for attr, temp in stores:
            out.append(_call(SET, [attr.value, ast.Constant(attr.attr), ast.Name(temp, ast.Load())], node))
        return out

    def visit_AnnAssign(self, node):
        self.generic_visit(node)
        if isinstance(node.target, ast.Attribute) and node.value is not None:
            attr = node.target
            return _call(SET, [attr.value, ast.Constant(attr.attr), node.value], node)
        return node

    def visit_AugAssign(self, node):
        self.generic_visit(node)
        if isinstance(node.target, ast.Attribute):
            attr = node.target
            return _call(AUG, [attr.value, ast.Constant(attr.attr), ast.Constant(_AUG_NAMES[type(node.op)]), node.value], node)
        return node

    def visit_Delete(self, node):
        self.generic_visit(node)
        if not any(isinstance(t, ast.Attribute) for t in node.targets):
            return node
        out = []
        for target in node.targets:
            if isinstance(target, ast.Attribute):
                out.append(_call(DEL, [target.value, ast.Constant(target.attr)], node))
            else:
                out.append(ast.copy_location(ast.Delete([target]), node))
        return out


def rewrite_attribute_stores(tree):
    """Return `tree` with every attribute store, augmented store and delete replaced by a guarded call."""
    tree = _Rewriter().visit(tree)
    return ast.fix_missing_locations(tree)
