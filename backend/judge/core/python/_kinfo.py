# _kinfo: static facts about one reader file (what it defines, which SDK calls it makes), read from the `ast` the checker already walked (JUDGE.md 5.1, 5.2).
# Handed to JavaScript as plain data, so the compile stage and the wiring check never parse Python; _krt.compile_files calls analyse().
import ast

# the SDK calls that need an arrow on the canvas (JUDGE.md 5.2), plus `on` (the arrow runs the other way)
_ARROW_CALLS = frozenset(['call', 'db', 'cache', 'publish', 'external', 'on'])
# the declarations a file kind is made of (JUDGE.md 3.2, 3.3)
_DECLARATIONS = frozenset(['Table', 'Cache', 'Topic', 'Every', 'key', 'index', 'unique'])
# `app`, whose methods are the route decorators of a server written like a small FastAPI app (JUDGE.md 3.1)
_ROUTING = frozenset(['app'])
# every name of the SDK that changes what a file is: a call that needs an arrow, a declaration or the route object
_KATTA_NAMES = _ARROW_CALLS | _DECLARATIONS | _ROUTING
# the route decorators `app` has, as the HTTP method each one names
_ROUTE_METHODS = {'get': 'GET', 'post': 'POST', 'put': 'PUT', 'patch': 'PATCH', 'delete': 'DELETE'}


# only a string literal is a name that can be checked before anything runs; anything else is None, left to the engine
def _literal_str(node):
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


def _params(args):
    # Why every kind of parameter, in source order: the contract compares parameter names in order (JUDGE.md 5.1), and a
    # `*args` or `**kw` must show as such so it can never be mistaken for a parameter the problem names.
    names = [a.arg for a in args.posonlyargs + args.args]
    if args.vararg:
        names.append('*' + args.vararg.arg)
    names.extend(a.arg for a in args.kwonlyargs)
    if args.kwarg:
        names.append('**' + args.kwarg.arg)
    return names


# the statements that run only when their condition says so; a declaration inside one may or may not run (JUDGE.md 8.5)
_BRANCHING = tuple(t for t in (ast.If, ast.For, ast.AsyncFor, ast.While, ast.Try, ast.With, ast.AsyncWith, ast.IfExp, getattr(ast, 'TryStar', None), getattr(ast, 'Match', None)) if t)
# the statements whose body is a scope of its own, which the load-time walk does not enter
_SCOPES = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)


def _is_empty(body):
    # Why a fact read here and not guessed in JS: "not written yet" is the one question the endpoint check asks of a body, and only the ast knows
    # whether it holds more than a docstring, `pass` or `...` (what a reader leaves while they are still planning the function)
    for stmt in body:
        if isinstance(stmt, ast.Pass):
            continue
        if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant) and (isinstance(stmt.value.value, str) or stmt.value.value is Ellipsis):
            continue
        return False
    return True


def _load_time(body):
    # Why this walk: a def or an import inside a module-level `if`, `try` or `with` runs when the file loads just like one
    # at the top, so it must be seen; function and class bodies are another scope and are not entered. Statement nodes only,
    # plus the except handlers and match cases that hold statements, so every binding made while loading is reached once.
    for stmt in body:
        yield stmt
        if isinstance(stmt, _SCOPES):
            continue
        for child in ast.iter_child_nodes(stmt):
            if isinstance(child, ast.stmt):
                yield from _load_time([child])
            elif not isinstance(child, ast.expr) and hasattr(child, 'body') and isinstance(child.body, list):
                yield child
                yield from _load_time(child.body)


def _bound(target, out):
    # every plain name a target binds: `a`, `a, b = ...`, `*rest`
    if isinstance(target, ast.Name):
        out.add(target.id)
    elif isinstance(target, (ast.Tuple, ast.List)):
        for t in target.elts:
            _bound(t, out)
    elif isinstance(target, ast.Starred):
        _bound(target.value, out)


def _param_names(args):
    # every name a parameter list binds, `*args`, `**kwargs` and keyword-only ones included (unlike _params, no star prefix)
    names = {a.arg for a in args.posonlyargs + args.args + args.kwonlyargs}
    if args.vararg:
        names.add(args.vararg.arg)
    if args.kwarg:
        names.add(args.kwarg.arg)
    return names


class _Binder(ast.NodeVisitor):
    # Why this walk: the names a function binds shadow the module's (an SDK name included) everywhere in that function, so a
    # call through one is not an SDK call. It stops at a nested def, class, lambda or comprehension: those are scopes of their own,
    # and only their own name (or, for a walrus, the name it makes here) is bound in this one.
    def __init__(self):
        self.bound = set()
        self.globals = set()
        self.nonlocals = set()

    def visit_Name(self, node):
        # a Store or Del target of any form: assignment, for, with-as, augmented/annotated assignment, walrus, tuple and star targets
        if isinstance(node.ctx, (ast.Store, ast.Del)):
            self.bound.add(node.id)

    def _def(self, node):
        self.bound.add(node.name)
        # decorators and defaults run in this scope (a walrus there binds here); the body does not
        for d in node.decorator_list:
            self.visit(d)
        if not isinstance(node, ast.ClassDef):
            for d in node.args.defaults + [k for k in node.args.kw_defaults if k is not None]:
                self.visit(d)

    visit_FunctionDef = visit_AsyncFunctionDef = visit_ClassDef = _def

    # a lambda is a scope of its own: only its defaults run in the enclosing one
    def visit_Lambda(self, node):
        for d in node.args.defaults + [k for k in node.args.kw_defaults if k is not None]:
            self.visit(d)

    def _comp(self, node):
        # the targets live in the comprehension's own scope; only an assignment expression inside binds a name of this one
        self.visit(node.generators[0].iter)
        for g in node.generators:
            for c in g.ifs:
                self.visit(c)
            if g is not node.generators[0]:
                self.visit(g.iter)
        for part in (getattr(node, 'elt', None), getattr(node, 'key', None), getattr(node, 'value', None)):
            if part is not None:
                self.visit(part)

    visit_ListComp = visit_SetComp = visit_GeneratorExp = visit_DictComp = _comp

    def visit_Import(self, node):
        for a in node.names:
            self.bound.add(a.asname or a.name.split('.')[0])

    def visit_ImportFrom(self, node):
        for a in node.names:
            if a.name != '*':
                self.bound.add(a.asname or a.name)

    def visit_ExceptHandler(self, node):
        if node.name:
            self.bound.add(node.name)
        self.generic_visit(node)

    def visit_Global(self, node):
        self.globals.update(node.names)

    def visit_Nonlocal(self, node):
        self.nonlocals.update(node.names)

    def visit_MatchAs(self, node):
        if node.name:
            self.bound.add(node.name)
        self.generic_visit(node)

    visit_MatchStar = visit_MatchAs

    def visit_MatchMapping(self, node):
        if node.rest:
            self.bound.add(node.rest)
        self.generic_visit(node)


def _function_scope(node):
    # (names bound here, names declared global): a `global x` makes x the module's again, and a `nonlocal x` leaves it to the
    # enclosing function, so neither shadows anything on its own
    b = _Binder()
    for stmt in node.body:
        b.visit(stmt)
    bound = (b.bound | _param_names(node.args)) - b.globals - b.nonlocals
    return bound, frozenset(b.globals)


# the facts of one file, read in one walk: what it defines, which SDK calls it makes and what it declares at load; analyse() hands them to JavaScript
class _Info(ast.NodeVisitor):
    def __init__(self, tree):
        self.tree = tree
        self.stmts = list(_load_time(tree.body))
        # Why sets of ids: "does this def run at load" and "is it a direct top-level statement" are asked for every def, and a list lookup would make a big file quadratic
        self.load = {id(n) for n in self.stmts}
        self.top = {id(n) for n in tree.body}
        self.branched = 0  # how many module-level branching statements the walk is inside
        self.maybe = {'caches': 0, 'topics': 0, 'schedules': 0}
        self.names = {}  # local name -> the katta name it stands for (`from katta import call as c`)
        self.modules = set()  # local names of the katta module itself (`import katta as k`)
        self.depth = 0  # how many functions or lambdas deep the walk is: only depth 0 runs when the file loads
        self.scopes = []  # (bound names, global names) of each function, lambda or comprehension the walk is inside, innermost last
        self.defs = []
        self.sdk = []
        self.caches = []
        self.topics = []
        self.schedules = []
        self.classes = {}
        self.route_issues = []  # route decorators the compile stage must refuse: { kind: 'path' | 'scope' | 'async', method, line, col, what? }
        self._imports()

    # which local names stand for SDK names, read from the top-level imports; a name the file binds some other way is dropped at the end
    def _imports(self):
        rebound = set()
        for node in self.stmts:
            if isinstance(node, ast.ImportFrom) and node.module == 'katta' and not node.level:
                for a in node.names:
                    if a.name in _KATTA_NAMES:
                        self.names[a.asname or a.name] = a.name
                    else:
                        rebound.add(a.asname or a.name)
            elif isinstance(node, ast.ImportFrom):
                # `from other import call` binds the name to something that is not the SDK's
                for a in node.names:
                    rebound.add(a.asname or a.name)
            elif isinstance(node, ast.Import):
                for a in node.names:
                    if a.name == 'katta':
                        self.modules.add(a.asname or a.name)
                    else:
                        rebound.add(a.asname or a.name.split('.')[0])
            elif isinstance(node, _SCOPES):
                rebound.add(node.name)
            elif isinstance(node, ast.Assign):
                for t in node.targets:
                    _bound(t, rebound)
            elif isinstance(node, (ast.AnnAssign, ast.AugAssign)):
                _bound(node.target, rebound)
            elif isinstance(node, (ast.For, ast.AsyncFor)):
                _bound(node.target, rebound)
            elif isinstance(node, (ast.With, ast.AsyncWith)):
                for item in node.items:
                    if item.optional_vars is not None:
                        _bound(item.optional_vars, rebound)
            elif isinstance(node, ast.ExceptHandler) and node.name:
                rebound.add(node.name)
        # Why: a file that defines its own `call` or `db` is not using the SDK's, so it must not be read as if it were
        for n in rebound:
            self.names.pop(n, None)
            self.modules.discard(n)

    def shadowed(self, name):
        # Why the enclosing scopes are asked: a parameter or local called `db` is not the SDK's `db`, so `db("lookup")` inside
        # that function is no SDK call and must not be read as one (it would be a false wiring error). A `global` declaration
        # ends the search, as the name is then the module's.
        for bound, declared_global in reversed(self.scopes):
            if name in declared_global:
                return False
            if name in bound:
                return True
        return False

    def sym(self, func):
        # which katta name a call's function is, or None
        if isinstance(func, ast.Name):
            return None if self.shadowed(func.id) else self.names.get(func.id)
        if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) and func.value.id in self.modules and func.attr in _KATTA_NAMES:
            return None if self.shadowed(func.value.id) else func.attr
        return None

    def _is_app(self, base):
        # `app` as imported from katta (`from katta import app`, or `katta.app` after `import katta`), not a name the file made itself
        if isinstance(base, ast.Name):
            return not self.shadowed(base.id) and self.names.get(base.id) == 'app'
        return isinstance(base, ast.Attribute) and base.attr == 'app' and isinstance(base.value, ast.Name) and base.value.id in self.modules and not self.shadowed(base.value.id)

    def _route_decorator(self, dec):
        # (method, path node or None) when the decorator is `app.get(...)` or any other verb, else None; a decorator written without
        # its call (`@app.get`) gives a path of None, which is refused as "not a literal path"
        target = dec.func if isinstance(dec, ast.Call) else dec
        if not (isinstance(target, ast.Attribute) and target.attr in _ROUTE_METHODS and self._is_app(target.value)):
            return None
        path = None
        if isinstance(dec, ast.Call):
            path = dec.args[0] if dec.args else next((k.value for k in dec.keywords if k.arg == 'path'), None)
        return _ROUTE_METHODS[target.attr], path

    def _routes(self, node, top):
        # Why the routes are read here: the compile stage finds a contract function by the route above it (JUDGE.md 5.1), and the
        # same facts say which route decorators it must refuse. Only a def that is a direct top-level statement serves a route; only a
        # literal path can be compared with the problem's. An async def still serves its route, and is refused for being async.
        routes = []
        for dec in node.decorator_list:
            found = self._route_decorator(dec)
            if found is None:
                continue
            method, path = found
            issue = {'method': method, 'line': dec.lineno, 'col': dec.col_offset + 1}
            if not top:
                self.route_issues.append({**issue, 'kind': 'scope', 'what': 'class' if isinstance(node, ast.ClassDef) else 'nested'})
                continue
            if isinstance(node, ast.AsyncFunctionDef):
                self.route_issues.append({**issue, 'kind': 'async'})
            literal = _literal_str(path) if path is not None else None
            if literal is None:
                self.route_issues.append({**issue, 'kind': 'path'})
            else:
                routes.append({**issue, 'path': literal})
        return routes

    def visit_FunctionDef(self, node):
        top = self.depth == 0 and id(node) in self.top
        routes = self._routes(node, top)
        if self.depth == 0 and id(node) in self.load:
            # `branched` marks a def under a module-level if/try/with: it may be one of two alternatives, so only direct ones count towards "defined twice"
            self.defs.append({'name': node.name, 'line': node.lineno, 'params': _params(node.args), 'branched': id(node) not in self.top, 'routes': routes, 'empty': _is_empty(node.body)})
        self.depth += 1
        # Why the arguments (defaults, annotations) are visited before the scope is pushed: they run where the def does, not inside it
        self.visit(node.args)
        self.scopes.append(_function_scope(node))
        for stmt in node.body:
            self.visit(stmt)
        self.scopes.pop()
        for d in node.decorator_list:
            self.visit(d)
        if node.returns is not None:
            self.visit(node.returns)
        self.depth -= 1

    visit_AsyncFunctionDef = visit_FunctionDef

    def _branch(self, node):
        # Why counted: only a Cache, Topic or Every that is a direct top-level statement is certain to run once; one under a branch is left to the run-time check
        self.branched += 1
        self.generic_visit(node)
        self.branched -= 1

    # a lambda body runs only when called, so it is one level deeper and its parameters shadow SDK names inside it
    def visit_Lambda(self, node):
        self.depth += 1
        self.visit(node.args)
        self.scopes.append((_param_names(node.args), frozenset()))
        self.visit(node.body)
        self.scopes.pop()
        self.depth -= 1

    def _comp(self, node):
        # Why a scope of its own: `[db(k) for db in dbs]` calls the loop variable, not the SDK. The first iterable is evaluated outside it.
        first = node.generators[0]
        self.visit(first.iter)
        bound = {n.id for g in node.generators for n in ast.walk(g.target) if isinstance(n, ast.Name)}
        self.scopes.append((bound, frozenset()))
        for part in (getattr(node, 'elt', None), getattr(node, 'key', None), getattr(node, 'value', None)):
            if part is not None:
                self.visit(part)
        for g in node.generators:
            self.visit(g.target)
            if g is not first:
                self.visit(g.iter)
            for c in g.ifs:
                self.visit(c)
        self.scopes.pop()

    visit_ListComp = visit_SetComp = visit_GeneratorExp = visit_DictComp = _comp

    def visit_ClassDef(self, node):
        # Why only module-level classes: a Table subclass is found where the file defines it; its fields are the class's own body
        if self.depth == 0 and id(node) in self.load:
            self.classes[node.name] = node
        self._routes(node, False)
        self.generic_visit(node)

    # SDK calls are recorded wherever they are (they need an arrow in any scope); declarations only when they run at load
    def visit_Call(self, node):
        s = self.sym(node.func)
        line, col = node.lineno, node.col_offset + 1
        if s in _ARROW_CALLS:
            name = _literal_str(node.args[0]) if node.args else None
            entry = {'op': s, 'name': name, 'line': line, 'col': col}
            if s == 'call':
                entry['fn'] = _literal_str(node.args[1]) if len(node.args) > 1 else None
            self.sdk.append(entry)
        elif self.depth == 0:
            # Why only calls that run at load: a Cache(...) inside a function is not a declaration (JUDGE.md 5.1 counts the
            # lines a file declares when it loads), and the world only applies what the load collected
            # Why direct statements only: `if x: Cache(a) else: Cache(b)` runs one of them, so counting both would refuse a file that is fine
            # (JUDGE.md 8.5); the branched ones are counted apart, so "has none" is not said of a file that declares one under a branch
            if s in ('Cache', 'Topic', 'Every'):
                key = {'Cache': 'caches', 'Topic': 'topics', 'Every': 'schedules'}[s]
                if self.branched:
                    self.maybe[key] += 1
                elif s == 'Cache':
                    self.caches.append({'line': line})
                elif s == 'Topic':
                    self.topics.append({'line': line})
                else:
                    self.schedules.append(self._every(node, line))
        self.generic_visit(node)

    def _every(self, node, line):
        # `call=("order_service", "expire")` as two literals, so the compile stage can check both exist; anything else
        # is left for the runtime to judge (service and fn stay None)
        out = {'line': line, 'service': None, 'fn': None}
        for kw in node.keywords:
            if kw.arg == 'call' and isinstance(kw.value, (ast.Tuple, ast.List)) and len(kw.value.elts) == 2:
                service, fn = _literal_str(kw.value.elts[0]), _literal_str(kw.value.elts[1])
                if service is not None and fn is not None:
                    out['service'], out['fn'] = service, fn
        return out

    # ---- tables ----

    def tables(self):
        # A class is a table when it derives from `Table`, directly or through another class of this file. Its key()
        # count is what the schema shape needs (JUDGE.md 3.2: exactly one per table); inherited fields count, as they do
        # when the runtime builds the table from the whole class chain.
        memo = {}

        def is_table(cls, seen):
            if cls.name in memo:
                return memo[cls.name]
            ok = False
            for b in cls.bases:
                if self._is_table_base(b):
                    ok = True
                elif isinstance(b, ast.Name) and b.id in self.classes and b.id not in seen:
                    ok = is_table(self.classes[b.id], seen | {cls.name}) or ok
            memo[cls.name] = ok
            return ok

        def fields(cls, seen):
            # field name -> its marker, bases first so a subclass can redeclare one
            out = {}
            for b in cls.bases:
                if isinstance(b, ast.Name) and b.id in self.classes and b.id not in seen:
                    out.update(fields(self.classes[b.id], seen | {cls.name}))
            for stmt in cls.body:
                if isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
                    marker = None
                    if isinstance(stmt.value, ast.Call):
                        marker = self.sym(stmt.value.func)
                    out[stmt.target.id] = marker
            return out

        result = []
        for name, cls in self.classes.items():
            if is_table(cls, frozenset()):
                markers = fields(cls, frozenset()).values()
                result.append({'name': name, 'line': cls.lineno, 'keys': sum(1 for m in markers if m == 'key')})
        return result

    def _is_table_base(self, base):
        # `class Orders(Table)` and `class Orders(katta.Table)`
        if isinstance(base, ast.Name):
            return self.names.get(base.id) == 'Table'
        return isinstance(base, ast.Attribute) and isinstance(base.value, ast.Name) and base.value.id in self.modules and base.attr == 'Table'


# every branching statement counts a declaration inside it as "may or may not run", whatever kind of statement it is
for _t in _BRANCHING:
    setattr(_Info, 'visit_' + _t.__name__, _Info._branch)


def analyse(tree):
    # returns the facts of one file as plain data (lists and dicts of strings and numbers), ready for json
    info = _Info(tree)
    info.visit(tree)
    return {
        'defs': info.defs,
        'tables': info.tables(),
        'caches': info.caches,
        'topics': info.topics,
        'schedules': info.schedules,
        'sdk': info.sdk,
        'routeIssues': info.route_issues,
        'branched': info.maybe,
    }
