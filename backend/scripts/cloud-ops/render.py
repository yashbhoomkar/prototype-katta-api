"""Writes the provider files and the summary, stable in order so a regeneration diffs cleanly."""
import json
import os

import sources
from services import SERVICES

NAMES_SHOWN = 30  # WHY: a summary row has to stay readable; the JSON has the rest
LIMIT = 6 * 1024 * 1024  # WHY: the task's ceiling for the committed files


def dumps(value):
    """WHY compact: the files are data for tests, not prose."""
    return json.dumps(value, separators=(',', ':'), ensure_ascii=False)


def service_entry(component, spec):
    """WHY a fixed key order: stable diffs."""
    ops = sources.aws_ops(spec) if 'aws' in spec else sources.py_ops(spec) if 'py' in spec else []
    entry = {'kind': component['block'], 'client': spec['client']}
    for key in ('katta', 'note'):
        if spec.get(key):
            entry[key] = spec[key]
    for key in ('oss', 'settings_only', 'no_package'):
        if spec.get(key):
            entry[key] = True
    entry['operations'] = ops
    return entry


def write_provider(path, provider, services):
    """WHY one operation per line: a new or changed operation is a one-line diff."""
    lines = ['{', f'"provider":{dumps(provider)},', f'"packages":{dumps(dict(sorted(sources.VERSIONS.items())))},',
             '"services":{']
    for i, (sid, entry) in enumerate(services.items()):
        head = dumps({k: v for k, v in entry.items() if k != 'operations'})[:-1]
        ops = ',\n'.join(dumps(o) for o in entry['operations'])
        tail = ',' if i < len(services) - 1 else ''
        lines.append(f'{dumps(sid)}:{head},"operations":[' + (f'\n{ops}\n' if ops else '') + f']}}{tail}')
    lines += ['}', '}', '']
    with open(path, 'w', encoding='utf-8') as f:
        f.write('\n'.join(lines))


def short_names(ops):
    """WHY: with one client or API the prefix repeats on every name and only adds noise."""
    prefixes = {o['name'].rsplit('.', 1)[0] for o in ops}
    return [o['name'].rsplit('.', 1)[1] if len(prefixes) == 1 else o['name'] for o in ops]


def summary(all_services):
    """WHY: the owner reads this to see what each service will support, without opening JSON."""
    out = ['# Cloud operations per service', '',
           'Made by `backend/scripts/cloud-ops/build.py`; do not edit. Classification rules: `classify.py` there.', '',
           '| Service | Kind | Client | Run-time | Management | Run-time operations |', '|---|---|---|---|---|---|']
    for sid, e in all_services.items():
        run = [o for o in e['operations'] if o['use'] == 'run-time']
        client = e['client'] or 'none'
        if e.get('katta'):
            client += f' → katta `{e["katta"]}`'
        names = ', '.join(short_names(run)[:NAMES_SHOWN])
        if len(run) > NAMES_SHOWN:
            names += f', … (+{len(run) - NAMES_SHOWN} more)'
        if not run:
            names = 'settings only' if e.get('settings_only') else 'no operation list' if e.get('oss') else '-'
        out.append(f'| {sid} | {e["kind"]} | {client} | {len(run)} | {len(e["operations"]) - len(run)} | {names} |')
    out += ['', '## No official package found', '']
    out += [f'- {sid}: {e.get("note", "")}' for sid, e in all_services.items() if e.get('no_package')]
    return '\n'.join(out) + '\n'


def run(components_file, out_dir):
    """WHY fail on a mismatch: a sidebar service without a row would silently be missing."""
    with open(components_file, encoding='utf-8') as f:
        cloud = [c for c in json.load(f)['components'] if c['provider']]
    ids = {c['id'] for c in cloud}
    if ids != set(SERVICES):
        raise SystemExit(f'services.py differs from the sidebar: missing {sorted(ids - set(SERVICES))}, '
                         f'extra {sorted(set(SERVICES) - ids)}')
    os.makedirs(out_dir, exist_ok=True)
    everything, total = {}, 0
    for provider in ('aws', 'azure', 'gcp'):
        sources.VERSIONS.clear()
        services = {c['id']: service_entry(c, SERVICES[c['id']]) for c in cloud if c['provider'] == provider}
        path = os.path.join(out_dir, f'{provider}.json')
        write_provider(path, provider, services)
        everything.update(services)
        ops = [o for e in services.values() for o in e['operations']]
        runtime = sum(o['use'] == 'run-time' for o in ops)
        size = os.path.getsize(path)
        total += size
        print(f'{provider}: {len(services)} services, {runtime} run-time, {len(ops) - runtime} management, {size // 1024} KB')
    with open(os.path.join(out_dir, 'SUMMARY.md'), 'w', encoding='utf-8') as f:
        f.write(summary(everything))
    total += os.path.getsize(os.path.join(out_dir, 'SUMMARY.md'))
    print(f'total {total // 1024} KB (limit {LIMIT // 1024} KB)')
