"""The static check: reads the reader's source as a syntax tree and refuses forbidden code before anything runs.

Why before running: the reader gets a clear message with file, line and column at build time ("line 14: `import
os`: os reads files and the environment"), and nothing forbidden ever executes, even on the first line.
This check is one layer. The restricted builtins and imports (builtins.py, imports.py) and the runner (no network,
no secrets, a wall-clock kill) are the others: a hole in one is not a hole in the system.
"""

import ast
import re
import string

from .limits import Limits
from .rules import (ALLOWED_DUNDER_ATTRS, ALLOWED_DUNDER_NAMES, BANNED_DEF_NAMES, BANNED_NAMES, CLOUD_MODULES,
                    BLOCKED_MODULES, FRAME_ATTRS, PUBLIC_NAMES)


def is_dunder(name):
    return len(name) > 4 and name.startswith("__") and name.endswith("__")


def attr_refusal(name):
    """Why attribute `name` is refused, or None. Shared with the runtime getattr/setattr guards."""
    if name in FRAME_ATTRS:
        return f"`.{name}` hands out frames or code objects, which reach the runtime's own namespaces"
    if is_dunder(name) and name not in ALLOWED_DUNDER_ATTRS:
        return f"`.{name}` is a special attribute; reaching it is how code climbs out of a sandbox"
    return None


def _module_refusal(name, allowed, local):
    """Why importing `name` is refused, or None when it is allowed."""
    if name in allowed or name in local:
        return None
    reason = BLOCKED_MODULES.get(name) or BLOCKED_MODULES.get(name.partition(".")[0])
    if reason:
        return f"`import {name}` is not allowed: {name.partition('.')[0]} {reason}"
    return f"`import {name}` is not allowed: it is not on the allow list ({', '.join(sorted(allowed))})"


# Why one regex for the "field name" of a format string: in "{0.name[1]}" the part before the first '.' or '[' is
# the argument; everything after it is attribute and index access that `str.format` performs by itself.
_FIELD_ATTR = re.compile(r"\.([^.\[]+)")


def _format_string_refusal(text):
    """Why a string used as a format template reaches a refused attribute, or None.

    Why this rule: `"{0.__class__.__init__.__globals__}".format(x)` makes `str.format` read attributes that the
    attribute rule would refuse in code. It can only produce text (a repr), never hand back an object, so the
    harm is limited to leaking text; the rule catches the obvious attempt with a clear message. A template built
    at run time from pieces is not caught (and stays text-only).
    """
    try:
        parsed = list(string.Formatter().parse(text))
    except ValueError:
        return None  # not a format template at all (for example, JSON-looking text with stray braces)
    for _literal, field, spec, _conv in parsed:
        if field:
            for attr in _FIELD_ATTR.findall(field):
                reason = attr_refusal(attr)
                if reason:
                    return f"the format string reads an attribute: {reason}"
        if spec and "{" in spec:
            nested = _format_string_refusal(spec)
            if nested:
                return nested
    return None


def _walk_finally(body, in_loop=False):
    """Yield return/break/continue statements in a `finally` block that would swallow a pending exception.

    Why: `finally: return` (or a `break`/`continue` that leaves the try) discards the exception in flight, which
    would hide a limit error. A `break` inside a loop that is itself inside the finally block is harmless.
    """
    for node in body:
        if isinstance(node, ast.Return):
            yield node
        elif isinstance(node, (ast.Break, ast.Continue)) and not in_loop:
            yield node
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue  # a return inside a nested def does not leave the finally block
        else:
            inner_loop = in_loop or isinstance(node, (ast.For, ast.While))
            for field in ("body", "orelse", "finalbody", "handlers"):
                children = getattr(node, field, None)
                if children:
                    flat = []
                    for child in children:
                        flat.extend(child.body if isinstance(child, ast.ExceptHandler) else [child])
                    yield from _walk_finally(flat, inner_loop)


def _has_attribute_target(target):
    if isinstance(target, ast.Attribute):
        return True
    if isinstance(target, (ast.Tuple, ast.List)):
        return any(_has_attribute_target(e) for e in target.elts)
    if isinstance(target, ast.Starred):
        return _has_attribute_target(target.value)
    return False


def _declared_fields(tree):
    """The Name targets that only declare a class field (`open: bool`, with or without a default).

    Why these are let through the banned names: a model names its fields after the payload (`open`, `input`, `help`),
    and declaring one reads nothing and reaches no builtin. Why only an annotated assignment standing directly in the
    class body: that stores into the class's own namespace; anywhere else the name would be a variable the reader's
    code goes on to use, and reading or calling it stays refused.
    """
    return {stmt.target for node in ast.walk(tree) if isinstance(node, ast.ClassDef) for stmt in node.body
            if isinstance(stmt, ast.AnnAssign) and stmt.simple and isinstance(stmt.target, ast.Name)}


def check_source(source, filename, allowed_modules, local_modules=()):
    """Return the list of rule violations in one file's source (empty when clean).

    Each violation is a dict {file, line, column, rule, message}. A syntax error is reported as rule "syntax".
    """
    if len(source.encode("utf-8")) > Limits.MAX_SOURCE_BYTES:
        return [{"file": filename, "line": 1, "column": 0, "rule": "size",
                 "message": f"the file is larger than {Limits.MAX_SOURCE_BYTES // 1024} KiB"}]
    try:
        tree = ast.parse(source, filename=filename)
    except SyntaxError as err:
        return [{"file": filename, "line": err.lineno or 1, "column": (err.offset or 1) - 1,
                 "rule": "syntax", "message": err.msg}]
    except ValueError as err:  # e.g. source containing null bytes
        return [{"file": filename, "line": 1, "column": 0, "rule": "syntax", "message": str(err)}]

    out = []
    # Why once, before the walk: a Name node does not know its parent, and one pass over the classes answers for all
    fields = _declared_fields(tree)
    # Why: `logging` is allowed only beside Azure Functions or Cloud Run functions, whose documented code logs with
    # it; every other file keeps the usual refusal
    hosted = {"katta.azure": ("functions", "FunctionApp", "Blueprint"), "katta.gcp": ("functions_framework",)}
    if any(isinstance(n, ast.ImportFrom) and any(a.name in hosted.get(n.module, ()) for a in n.names)
           for n in ast.walk(tree)):
        allowed_modules = frozenset(allowed_modules) | {"logging"}

    def add(node, rule, message):
        out.append({"file": filename, "line": getattr(node, "lineno", 1),
                    "column": getattr(node, "col_offset", 0), "rule": rule, "message": message})

    # Why ast.walk (every node, any depth): an import or a dunder inside a function, a lambda or an f-string is
    # as dangerous as one at the top of the file.
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name in CLOUD_MODULES:
                    add(node, "import", f"`import {alias.name}` is not allowed: write `from {alias.name} import ...`")
                    continue
                reason = _module_refusal(alias.name, allowed_modules, local_modules)
                if reason:
                    add(node, "import", reason)
        elif isinstance(node, ast.ImportFrom):
            if node.level:
                add(node, "import", "relative imports are not allowed; import the other file by name")
            elif node.module in CLOUD_MODULES:
                for alias in node.names:
                    if alias.name != "*" and alias.name not in CLOUD_MODULES[node.module]:
                        add(node, "import", f"`from {node.module} import {alias.name}` is not allowed: "
                                            f"{node.module} has no {alias.name!r}")
            else:
                reason = _module_refusal(node.module or "", allowed_modules, local_modules)
                if reason:
                    add(node, "import", reason.replace("`import ", "`from ", 1))
                elif node.module == "katta":
                    # Why check the names here: `from katta import clock` names a submodule or private object, and
                    # the module itself is allowed, so only the imported names can tell it apart.
                    for alias in node.names:
                        if alias.name != "*" and alias.name not in PUBLIC_NAMES:
                            add(node, "import", f"`from katta import {alias.name}` is not allowed: "
                                                f"{alias.name!r} is not a public katta name")
        elif isinstance(node, ast.Attribute):
            reason = attr_refusal(node.attr)
            if reason:
                add(node, "attribute", reason)
            elif is_dunder(node.attr) and not isinstance(node.ctx, ast.Load):
                # Why refuse assigning a special method (`SomeClass.__eq__ = f`): classes of the allowed modules
                # are shared objects, and replacing one of their special methods would change them for every
                # later request in the process.
                add(node, "attribute", f"assigning `.{node.attr}` is not allowed: it would change a class for everyone")
        elif isinstance(node, ast.Name):
            # Why only the banned reason is waived: a declared field named like a dunder is still refused below
            why = None if node in fields else BANNED_NAMES.get(node.id)
            if why:
                add(node, "name", f"`{node.id}` is not allowed: it {why}")
            elif is_dunder(node.id) and node.id not in ALLOWED_DUNDER_NAMES:
                add(node, "name", f"`{node.id}` is a special name; reaching it is how code climbs out of a sandbox")
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            why = BANNED_DEF_NAMES.get(node.name)
            if why:
                add(node, "definition", f"defining `{node.name}` is not allowed: {why}")
        elif isinstance(node, ast.ExceptHandler):
            # Why refuse bare `except:` and `except BaseException`: they would catch the limit errors.
            # (`except BaseException` is refused by the Name rule, which bans the name everywhere.)
            if node.type is None:
                add(node, "except", "a bare `except:` is not allowed; catch `Exception` (it would also catch the time and memory limits)")
        elif isinstance(node, ast.Constant) and isinstance(node.value, str):
            reason = _format_string_refusal(node.value)
            if reason:
                add(node, "format", reason)
        # Why refuse an attribute as a loop, `with` or comprehension target: plain assignments are rewritten into
        # guarded calls (rewrite.py), and these three forms cannot be, so they are asked to use a plain name.
        targets = []
        if isinstance(node, (ast.For, ast.comprehension)):
            targets.append(node.target)
        elif isinstance(node, ast.withitem) and node.optional_vars is not None:
            targets.append(node.optional_vars)
        if any(_has_attribute_target(t) for t in targets):
            add(node.target if hasattr(node, "target") else node.optional_vars, "assignment",
                "an attribute cannot be the target of a for loop, with or comprehension; assign to a plain name first")
        # Why a separate `if` (not part of the elif chain above): these checks apply to nodes the chain also
        # handles (an async function can also have a banned name), so each must run on its own.
        if isinstance(node, (ast.AsyncFunctionDef, ast.AsyncFor, ast.AsyncWith, ast.Await)):
            add(node, "async", "async code is not available: the simulated world has no event loop")
        if isinstance(node, (ast.Try, getattr(ast, "TryStar", ast.Try))):
            for bad in _walk_finally(node.finalbody):
                add(bad, "finally", "`return`, `break` or `continue` inside `finally` would discard a pending error, including a limit")

    out.sort(key=lambda v: (v["line"], v["column"]))
    return out[:Limits.MAX_VIOLATIONS_REPORTED]
