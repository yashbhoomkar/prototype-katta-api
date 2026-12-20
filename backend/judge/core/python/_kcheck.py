# _kcheck: the restricted-Python checker (JUDGE.md 5.1). It refuses code that reaches the interpreter's internals, on the `ast`, before any reader code loads.
# Each rule is a Compile Error naming the file and line; _krt.compile_files calls it. The operating system is the real boundary (JUDGE.md 6.1): this keeps honest code honest,
# and every escape route we learn of becomes a rule and a CI test (test/judgeEscape.test.js).
import ast
import re
import string
import _string

# JUDGE.md 5.1: the only dunder names that may be read
_READ_OK = frozenset(['__name__', '__doc__'])
# ... and the only ones that may be called, and only on a zero-argument super()
_SUPER_OK = frozenset(['__init__', '__post_init__', '__eq__', '__ne__', '__lt__', '__le__', '__gt__', '__ge__', '__hash__', '__repr__', '__str__'])
# JUDGE.md 5.1: frame, code and traceback attributes by pattern, not by list, so a new spelling of the same attribute is caught too
_BAD_PREFIXES = ('gi_', 'cr_', 'ag_', 'tb_', 'f_', 'co_')
_BAD_SUFFIXES = ('_code', '_frame')
# Why an exception to the suffix rule: `status_code` is the one public attribute of the SDK's HTTPException (as in FastAPI), and no frame, code or
# traceback object has an attribute of that name, so the rule's reason does not apply to it
_ATTR_OK = frozenset(['status_code'])
# Why: Literal["a"] and Annotated[int, "doc"] take strings that are data, not code
_STRING_OK_IN = frozenset(['Literal', 'Annotated'])
# Why: `Cls.mro()` lists the base classes of a library class, and the first base of our datetime subclass is the real C
# datetime whose now() reads the host clock; it is the one public (no underscore) name that leads to a class's bases
_BAD_NAMES = frozenset(['mro'])


# the one form of super() the rules allow, so the clock subclass cannot be skipped by naming a class
def _is_zero_arg_super(node):
    return isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == 'super' and not node.args and not node.keywords


def _attr_problem(attr, ctx, value):
    # Returns why an attribute name is not allowed, or None. Shared by attribute access, class patterns and the fields of
    # a literal format string, so every route to an attribute follows one rule.
    if attr.startswith('__'):
        if isinstance(ctx, ast.Load) and attr in _READ_OK:
            return None
        if isinstance(ctx, ast.Load) and attr in _SUPER_OK and _is_zero_arg_super(value):
            return None
        return "the attribute '" + attr + "' is not allowed (names that start with __ lead to the interpreter's internals)"
    if attr not in _ATTR_OK and (attr.startswith(_BAD_PREFIXES) or attr.endswith(_BAD_SUFFIXES)):
        return "the attribute '" + attr + "' is not allowed (frame, code and traceback attributes are out)"
    if attr in _BAD_NAMES:
        return "the attribute '" + attr + "' is not allowed (it leads to the base classes of a library class)"
    return None


# Why a folder's file name is a plain Python name: the import rules below read it from the source, so only this shape may be a helper's name
_HELPER_NAME = re.compile(r'[a-z][a-z0-9_]{0,40}\Z')


# part name -> kind (store, cache, service, topic, ...), set by _krt when a submission begins: it lets the refusal of an import say what to write instead
PART_KINDS = {}

# how a part of each kind is reached from code: the SDK call that stands for the arrow (JUDGE.md 4)
_REACH = {'store': 'db("{}")', 'cache': 'cache("{}")', 'service': 'call("{}", "function", ...)', 'topic': 'publish("{}", ...)'}


def import_refusal(who, target):
    # Why one function for the static check and the import hook: both must say the same words, and the words must tell the reader what to write
    # (parts talk over the network, as on a real system), not only what is wrong. A part of a kind with no call of its own gets the general sentence.
    reach = _REACH.get(PART_KINDS.get(target))
    if reach is None:
        return who + " cannot import from " + target + ". Draw an arrow and call it."
    return who + " cannot import " + target + ": parts talk over the network, not by import. Use " + reach.format(target) + " to reach it (it needs an arrow from " + who + ")."


# one walk over the ast of one file; every rule adds an error with its place, and none stops the walk, so a file lists all its problems at once
class _Checker(ast.NodeVisitor):
    # folder: the folder the file is in (JUDGE.md 3.4), or None for a flat file, which has no folder and so no relative import;
    # siblings: the stems of the other files of that folder; others: the names of the other parts, which a folder may not import
    def __init__(self, folder=None, siblings=frozenset(), others=frozenset()):
        self.folder = folder
        self.siblings = siblings
        self.others = others
        self.errors = []
        self.imported = set()
        # the `super` names that are the function of a zero-argument `super()` call; any other use of the name is out
        self.plain_super = set()

    # the place is the node's own line and column, so a clicked error lands on the code
    def error(self, node, message):
        self.errors.append((getattr(node, 'lineno', 1), getattr(node, 'col_offset', 0) + 1, message))

    # collects what is imported first because the attribute rule needs the names of the whole file, whatever order the file imports in
    def run(self, tree):
        # Names bound by an import anywhere in the file: JUDGE.md 5.1 forbids assigning to an attribute of one of them
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for a in node.names:
                    self.imported.add(a.asname or a.name.split('.')[0])
            elif isinstance(node, ast.ImportFrom):
                for a in node.names:
                    self.imported.add(a.asname or a.name)
        self.visit(tree)
        return self.errors

    # ---- names ----

    # a name that starts with __ is one of the interpreter's own; only __name__ and __doc__ may be read
    def _name_ok(self, name, node, ctx=None):
        if name.startswith('__'):
            if isinstance(ctx, ast.Load) and name in _READ_OK:
                return
            self.error(node, "the name '" + name + "' is not allowed (names that start with __ lead to the interpreter's internals)")

    def visit_Name(self, node):
        self._name_ok(node.id, node, node.ctx)
        if node.id == 'super' and id(node) not in self.plain_super:
            # Why: JUDGE.md 5.1 allows only the zero-argument form. `super(datetime, datetime).now()` skips the clock
            # subclass and reaches the real C datetime, so the name may not be passed around or called with arguments.
            # The message starts with "the name" so it sorts after the attribute messages when both are on one line.
            self.error(node, "the name 'super' is only allowed as the zero-argument call super()")

    def visit_Call(self, node):
        if _is_zero_arg_super(node):
            self.plain_super.add(id(node.func))
        elif isinstance(node.func, ast.Name) and node.func.id == 'super':
            # reported here with the call's position; the name itself is then not reported a second time
            self.plain_super.add(id(node.func))
            self.error(node, "the call super(...) with arguments is not allowed (write the zero-argument super())")
        self.generic_visit(node)

    def visit_arg(self, node):
        self._name_ok(node.arg, node)
        self._annotation(node.annotation)
        self.generic_visit(node)

    def visit_keyword(self, node):
        if node.arg is not None:
            self._name_ok(node.arg, node)
        self.generic_visit(node)

    def visit_ClassDef(self, node):
        self._name_ok(node.name, node)
        self.generic_visit(node)

    def visit_FunctionDef(self, node):
        # A class may still define __init__, __eq__ and the like (JUDGE.md 5.1): only names that start with __ and do not end with it are out
        if node.name.startswith('__') and not node.name.endswith('__'):
            self.error(node, "the name '" + node.name + "' is not allowed")
        self._annotation(node.returns)
        self.generic_visit(node)

    visit_AsyncFunctionDef = visit_FunctionDef

    # global and nonlocal bind a name too, so they follow the same name rule as an assignment
    def visit_Global(self, node):
        for n in node.names:
            self._name_ok(n, node)

    visit_Nonlocal = visit_Global

    # `except E as __x` binds a name, so it follows the name rule
    def visit_ExceptHandler(self, node):
        if node.name:
            self._name_ok(node.name, node)
        self.generic_visit(node)

    # match patterns bind names too (as, star, mapping rest), so each follows the name rule
    def visit_MatchAs(self, node):
        if node.name:
            self._name_ok(node.name, node)
        self.generic_visit(node)

    def visit_MatchStar(self, node):
        if node.name:
            self._name_ok(node.name, node)
        self.generic_visit(node)

    def visit_MatchMapping(self, node):
        if node.rest:
            self._name_ok(node.rest, node)
        self.generic_visit(node)

    def visit_MatchClass(self, node):
        # `case Order(f_x=1)` looks an attribute up by name, so it follows the attribute rules
        for attr in node.kwd_attrs:
            problem = _attr_problem(attr, ast.Load(), None)
            if problem:
                self.error(node, problem)
        self.generic_visit(node)

    # ---- imports ----

    # the module path and an `as` name both follow the name rule; a folder file also gets the import rules
    def visit_Import(self, node):
        for a in node.names:
            if any(part.startswith('__') for part in a.name.split('.')):
                self.error(node, "the module '" + a.name + "' is not allowed")
            else:
                self._absolute(a.name, node)
            if a.asname:
                self._name_ok(a.asname, node)

    def visit_ImportFrom(self, node):
        if node.module and any(part.startswith('__') for part in node.module.split('.')):
            # `from __future__ import ...` is out by this rule (JUDGE.md 5.1); a helper whose name starts with __ is out by it too
            self.error(node, "the module '" + node.module + "' is not allowed")
        elif node.level:
            self._relative(node)
        elif node.module:
            self._absolute(node.module, node)
        for a in node.names:
            self._name_ok(a.name, node)
            if a.asname:
                self._name_ok(a.asname, node)

    def _cannot_import(self, target, node):
        # Why this one sentence: JUDGE.md 3.4 says the way to another part is an arrow and a call, as on a real network
        self.error(node, import_refusal(self.folder, target))

    def _absolute(self, module, node):
        # Why only in a folder: a flat file gets the import hook's own message (the module is not allowed); a folder file is taught what to write instead
        if self.folder is None:
            return
        top = module.split('.')[0]
        if top in self.siblings:
            self.error(node, "'" + top + "' is a file of this folder, so write it with one dot: from . import " + top)
        elif top in self.others:
            self._cannot_import(top, node)

    def _relative(self, node):
        # JUDGE.md 3.4: one dot means "this folder" and nothing else, so it can never be confused with a module of Python's own
        if self.folder is None:
            self.error(node, "relative imports are not allowed")
            return
        if node.level > 1:
            target = (node.module or (node.names[0].name if node.names else '')).split('.')[0]
            if target and not target.startswith('__'):
                self._cannot_import(target, node)
            else:
                self.error(node, self.folder + " cannot import from outside its own folder. Draw an arrow and call it.")
            return
        if any(a.name == '*' for a in node.names):
            self.error(node, "import * is not allowed from a file of the folder: name what you import")
            return
        # `from .codes import x` names one file; `from . import codes, util` names several
        wanted = [node.module] if node.module else [a.name for a in node.names]
        for name in wanted:
            if name.startswith('__'):
                continue
            if '.' in name or not _HELPER_NAME.match(name):
                self.error(node, "'" + name + "' is not the name of a file of this folder (folders inside folders are not allowed)")
            elif name not in self.siblings:
                self.error(node, "there is no file " + self.folder + "/" + name + ".py (the import ." + name + " looks for it)")

    # ---- attributes ----

    # every attribute read, write or delete passes _attr_problem, and a write to an imported name's attribute is refused
    def visit_Attribute(self, node):
        problem = _attr_problem(node.attr, node.ctx, node.value)
        if problem:
            self.error(node, problem)
        if node.attr in ('format', 'format_map'):
            self._format_target(node)
        if isinstance(node.ctx, (ast.Store, ast.Del)):
            self._imported_target(node)
        self.generic_visit(node)

    # `math.table["x"] = 1` changes a shared object through a subscript, so a store or delete is checked like an attribute
    def visit_Subscript(self, node):
        if isinstance(node.ctx, (ast.Store, ast.Del)):
            self._imported_target(node)
        self.generic_visit(node)

    def _imported_target(self, node):
        # JUDGE.md 5.1: no assignment to an attribute of an imported name (math.orders = {}, Counter.store = {}) or del of one
        base = node
        through_attribute = False
        while isinstance(base, (ast.Attribute, ast.Subscript)):
            if isinstance(base, ast.Attribute):
                through_attribute = True
            base = base.value
        if through_attribute and isinstance(base, ast.Name) and base.id in self.imported:
            self.error(node, "cannot assign to or delete an attribute of the imported name '" + base.id + "'")

    # ---- str.format ----

    def _format_target(self, node):
        # JUDGE.md 5.1: .format and .format_map only on a string literal, whose replacement fields follow the attribute rules
        if not (isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)):
            self.error(node, "." + node.attr + " is only allowed on a string literal")
            return
        self._format_fields(node.value.value, node)

    def _format_fields(self, text, node, depth=0):
        try:
            parsed = list(string.Formatter().parse(text))
        except ValueError as e:
            self.error(node, "bad format string: " + str(e))
            return
        for _literal, field, spec, _conv in parsed:
            if field is None:
                continue
            try:
                _first, rest = _string.formatter_field_name_split(field)
                for is_attr, name in rest:
                    if is_attr:
                        problem = _attr_problem(name, ast.Load(), None)
                        if problem:
                            self.error(node, problem + " in the format field '{" + field + "}'")
            except ValueError as e:
                self.error(node, "bad format field: " + str(e))
            # a nested replacement field in the format spec is a field too: "{0:{1.__class__}}"
            if spec and depth < 3:
                self._format_fields(spec, node, depth + 1)

    # ---- annotations ----

    # an annotation on an assignment is checked like any other (no strings)
    def visit_AnnAssign(self, node):
        self._annotation(node.annotation)
        self.generic_visit(node)

    def _annotation(self, node, in_literal=False):
        # JUDGE.md 5.1: no string annotations, since a library may evaluate them as code later
        if node is None:
            return
        if isinstance(node, ast.Constant) and isinstance(node.value, str) and not in_literal:
            self.error(node, "string annotations are not allowed (write the type itself, not a string)")
            return
        if isinstance(node, ast.Subscript):
            head = node.value.id if isinstance(node.value, ast.Name) else node.value.attr if isinstance(node.value, ast.Attribute) else None
            self._annotation(node.value, in_literal)
            self._annotation(node.slice, in_literal or head in _STRING_OK_IN)
            return
        for child in ast.iter_child_nodes(node):
            self._annotation(child, in_literal)


# the one entry the loader calls (_krt.compile_files): the folder facts decide which import rules apply
def check_tree(tree, folder=None, siblings=frozenset(), others=frozenset()):
    # returns [(line, col, message), ...] sorted by position, so the first error shown is the first in the file
    return sorted(_Checker(folder, siblings, others).run(tree))
