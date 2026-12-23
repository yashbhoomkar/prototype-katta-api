"""Reads operations out of botocore's service models and out of the official Python packages."""
import importlib
import inspect
import re
from importlib import metadata

from classify import classify

# WHY: plumbing every SDK client has; none of it is an operation of the service
SKIP = re.compile(r'^(_|from_|close$|parse_|common_\w+_path$|\w+_path$|can_paginate|get_paginator|get_waiter|'
                  r'get_transport_class|get_mtls_endpoint|api_endpoint$|transport$|universe_domain$|meta$|exceptions$|'
                  r'with_raw_response|with_streaming_response|send_request$)')
# WHY: transport knobs on every generated method, not part of the request
KNOBS = {'self', 'cls', 'retry', 'timeout', 'metadata', 'kwargs', 'args'}

VERSIONS = {}  # WHY: package versions used, written into each provider file


def version(dist):
    """WHY: a list is only reproducible with the version it was read from."""
    VERSIONS[dist] = metadata.version(dist)


# ---------------- AWS
def shape_type(shape):
    """WHY: a list says what it holds, so the library knows what to accept."""
    if shape.type_name == 'list':
        return f'list<{shape.member.type_name}>'
    return shape.type_name


def members(shape, depth=1):
    """WHY two levels at most: enough to build a fake response, small enough to review."""
    if shape is None:
        return {}
    out = {}
    required = set(getattr(shape, 'required_members', []))
    for name, m in shape.members.items():
        t = shape_type(m) + ('!' if name in required else '')
        inner = m.member if m.type_name == 'list' else m
        if depth == 1 and inner.type_name == 'structure' and inner.members:
            out[name] = [t, members(inner, 2)]
        else:
            out[name] = t
    return out


def aws_ops(spec):
    """WHY botocore: it is the machine-readable definition boto3 itself is generated from."""
    import botocore.session
    version('botocore')
    session = botocore.session.get_session()
    ops = []
    for api in spec['aws']:
        model = session.get_service_model(api)
        for op in model.operation_names:
            name = f'{api}.{op}'
            # the api is the owner, so exceptions can be written against "api.Op"
            row = {'name': name, 'use': classify(spec, op, api)}
            if row['use'] == 'run-time':
                o = model.operation_model(op)
                row['in'] = members(o.input_shape)
                row['out'] = members(o.output_shape)
                row['err'] = sorted({e.name for e in o.error_shapes})
            ops.append(row)
    return ops


# ---------------- Python packages
def short(annotation):
    """WHY: full module paths triple the file size and say nothing a library author needs."""
    if annotation is inspect.Signature.empty:
        return ''
    text = annotation if isinstance(annotation, str) else getattr(annotation, '__name__', None) or str(annotation)
    if not isinstance(annotation, str) and getattr(annotation, '__args__', None):
        text = str(annotation)
    text = re.sub(r"ForwardRef\('([^']+)'[^)]*\)", r'\1', text)
    text = re.sub(r"[~'\"]", '', text)
    text = re.sub(r'\b(?:[A-Za-z_]\w*\.)+([A-Za-z_]\w*)', r'\1', text)
    text = re.sub(r'\bOptional\[(.*)\]$', r'\1', text)
    return text[:80]


def doc_errors(doc):
    """WHY: Azure writes ':raises X:', Google writes a 'Raises:' block; both are the documented errors."""
    found = set()
    for m in re.finditer(r':raises?\s+([^:\n][^\n]*?):(?!`)|:raises?:\s*([~\w.]+)', doc):
        for part in re.split(r'\s+or\s+|,', m.group(1) or m.group(2)):
            found.add(part.strip(' ~`').split('.')[-1])
    block = re.search(r'\n\s*Raises:\s*\n((?:[ \t]+.*\n?|\n)+?)(?=\n\S|\n\s*\n\s*\S+:\s*\n|\Z)', doc)
    if block:
        lines = [l for l in block.group(1).splitlines() if l.strip()]
        if lines:
            indent = len(lines[0]) - len(lines[0].lstrip())
            for line in lines:
                m = re.match(r'\s{%d}(?::class:)?[`~]*([A-Za-z_][\w.]*)[`]*:' % indent, line)
                if m:
                    found.add(m.group(1).split('.')[-1])
    return sorted(e for e in found if re.match(r'^[A-Za-z_]\w*$', e) and e[0].isupper())


def doc_return(doc):
    """WHY: hand-written methods often state the result only in the docstring."""
    m = re.search(r':rtype:\s*([^\n]+)', doc)
    if m:
        return short(re.sub(r':\w+:', '', m.group(1)).strip(' `'))
    m = re.search(r'\n\s*Returns:\s*\n\s*([^\s:][^:\n]{0,60}):', doc)
    return short(re.sub(r':\w+:', '', m.group(1)).strip(' `')) if m else ''


def proto_fields(package, name):
    """WHY: a generated Google method's real parameters are the fields of its request message."""
    msg = None
    for mod in (package, f'{package}.types'):
        try:
            msg = getattr(importlib.import_module(mod), name, None)
        except ImportError:
            continue
        if msg is not None:
            break
    meta = getattr(msg, 'meta', None)
    if meta is None or not hasattr(meta, 'fields'):
        return None
    out = {}
    # WHY the docstring: proto-plus messages drop field_behavior, but their attribute docs keep the word "Required."
    required_fields = set(re.findall(r'^ *(\w+) \([^\n]*\):\n\s+Required\b', inspect.cleandoc(msg.__doc__ or ''), re.M))
    for fname, f in meta.fields.items():
        required = fname in required_fields
        nested = getattr(f, 'message', None) or getattr(f, 'enum', None)
        if nested is None:
            kind = {1: 'double', 2: 'float', 3: 'int', 4: 'int', 5: 'int', 8: 'bool', 9: 'string', 11: 'message',
                    12: 'bytes', 13: 'int'}.get(f.proto_type, 'scalar')
        else:  # WHY both spellings: proto-plus classes have __name__, plain protobuf wrappers only a DESCRIPTOR
            kind = getattr(getattr(nested, 'DESCRIPTOR', None), 'name', None) or nested.__dict__.get('__name__') \
                or getattr(type(nested), '__name__', 'message') if not isinstance(nested, type) else nested.__name__
        if f.repeated:
            kind = f'list<{kind}>'
        out[fname] = kind + ('!' if required else '')
    return out


def detail(fn, package):
    """WHY: parameters, result and documented errors are what a fake of this method must honour."""
    doc = inspect.cleandoc(fn.__doc__ or '')
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return {'err': doc_errors(doc)}
    params, request_type = {}, None
    for p in sig.parameters.values():
        if p.name in KNOBS or p.kind in (p.VAR_KEYWORD,):
            continue
        t = short(p.annotation)
        if p.name == 'request':
            m = re.search(r'(\w+Request)\b', str(p.annotation))
            request_type = m.group(1) if m else None
            continue
        if p.kind == p.VAR_POSITIONAL:
            params['*' + p.name] = t
            continue
        required = p.default is p.empty
        if not required and p.default not in (None, p.empty) and isinstance(p.default, (str, int, float, bool)):
            t = f'{t}={p.default}'
        params[p.name] = t + ('!' if required else '')
    # WHY: Azure puts most options in **kwargs and documents them as ':keyword type name:'
    for m in re.finditer(r':(?:keyword|paramtype)\s+([^:\n]*?)\s*\b(\w+):', doc):
        if m.group(0).startswith(':keyword') and m.group(2) not in KNOBS:
            params.setdefault(m.group(2), short(m.group(1)))
    # WHY: unannotated hand-written methods state types as ':type name: str'
    for m in re.finditer(r':type\s+(\w+):\s*([^\n]+)', doc):
        name, t = m.group(1), short(re.sub(r':\w+:', '', m.group(2)).strip(' `.'))
        if name in params and params[name] in ('', '!'):
            params[name] = t + params[name]
    out = short(sig.return_annotation)
    if request_type:
        fields = proto_fields(package, request_type)
        if fields is not None:
            params = fields
    if not out:
        out = doc_return(doc)
    pager = re.match(r'(?:Async)?(List\w+|Search\w+|\w+)Pager$', out)
    if pager:
        fields = proto_fields(package, pager.group(1) + 'Response')
        out = fields if fields is not None else out
    elif re.match(r'^\w+$', out or ''):
        fields = proto_fields(package, out)
        out = fields if fields is not None else out
    return {'in': params, 'out': out, 'err': doc_errors(doc)}


def public_methods(klass):
    """WHY getattr_static: properties and nested objects are not operations and must not be evaluated."""
    for name in sorted(dir(klass)):
        if SKIP.match(name):
            continue
        raw = inspect.getattr_static(klass, name)
        if isinstance(raw, (staticmethod, classmethod)):
            continue  # constructors and path helpers
        if inspect.isfunction(raw):
            yield name, raw


class Credential:
    """WHY: clients insist on a credential object to be built; this one can never authenticate anything."""

    def get_token(self, *scopes, **kwargs):
        raise RuntimeError('no cloud call may be made')

    get_token_info = get_token


def client_groups(klass):
    """WHY instantiate: operation groups exist only on a built client. Building one sends nothing."""
    sig = inspect.signature(klass.__init__)
    given = {'credential': Credential(), 'subscription_id': 'none', 'endpoint': 'https://example.invalid',
             'base_url': 'https://example.invalid'}
    client = klass(**{k: v for k, v in given.items() if k in sig.parameters})
    found = {}
    for name in sorted(dir(client)):
        if name.startswith('_'):
            continue
        value = getattr(client, name)
        if type(value).__name__.endswith('Operations'):
            found[name] = type(value)
    return client, found


def py_ops(spec):
    """WHY: one walk for the three target shapes of services.py; the first of two equal names wins."""
    rows = {}

    def add(owner, name, fn, package):
        key = f'{owner}.{name}'
        if key in rows:
            key = f'{owner}[{package.split(".")[-1]}].{name}'
        row = {'name': key, 'use': classify(spec, name, owner)}
        if row['use'] == 'run-time':
            row.update(detail(fn, package))
        rows[key] = row

    for target in spec['py']:
        kind, dist, module = target[:3]
        version(dist)
        mod = importlib.import_module(module)
        if kind == 'class':
            klass = getattr(mod, target[3])
            for name, fn in public_methods(klass):
                add(target[3], name, fn, module)
        elif kind == 'module':
            pattern = target[3]
            for name in sorted(getattr(mod, '__all__', None) or dir(mod)):
                value = getattr(mod, name, None)
                if pattern.endswith('Operations$'):
                    if inspect.isclass(value) and re.search(pattern, name):
                        for m, fn in public_methods(value):
                            add(name, m, fn, module)
                elif not name.startswith('_') and inspect.isfunction(value) and re.search(pattern, name):
                    add(module, name, value, module)
        else:
            client, found = client_groups(getattr(mod, target[3]))
            for group, klass in found.items():
                if not re.search(target[4], group):
                    continue
                for name, fn in public_methods(klass):
                    add(group, name, fn, module)
            # methods on the client itself (get_openai_client and the like)
            for name, fn in public_methods(type(client)):
                if not target[4]:
                    add(target[3], name, fn, module)
    return [rows[k] for k in sorted(rows)]
