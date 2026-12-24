'use strict'
// Why this file exists: turns the source (context repo) and the author's short spec into problem.yaml, hld/hld.yaml, the
// test files, lld/lld.yaml, lld/model.py, lld/calibration.yaml and the page's list entry (content/problems/<slug>.json).
// Every block gets its "why" here, so all problems explain themselves the same way.
const YAML = require('yaml')
const { object } = require('./shapes')

// Why no aliases and no line folding: the files are read by people, and a repeated object must stay readable
const yaml = (v, indent = 0) => YAML.stringify(v, { lineWidth: 0, aliasDuplicateObjects: false }).trimEnd().split('\n').map((l) => (l ? ' '.repeat(indent) + l : l)).join('\n')
// Why flow style for tests: one step on one line reads as one request
const flow = (v) => { const d = new YAML.Document(v, { aliasDuplicateObjects: false }); d.contents.flow = true; return d.toString({ lineWidth: 0 }).trim() }
const line = (text) => { const [name, about] = text.split(' | '); return { name, about } }
const ESTIMATE = "The numbers and the design here are our own estimates, not the company's."

// "A. B. C." -> [A., B., C.]. Why a capital or digit after the space: "e.g. x" and "2.5" are not ends of a rule
const sentences = (text) => text.split(/(?<=[.!?]) (?=[A-Z0-9"`])/).map((s) => s.trim()).filter(Boolean)
const rulesOf = (source, spec) => [...(spec.rules || sentences(source.rules)), ...(spec.more_rules || [])]

// One endpoint of problem.yaml, from its table row and the author's entry
function endpoint(row, spec) {
  const e = spec.endpoints[row.key]
  if (!e) throw new Error(`spec.endpoints has no "${row.key}"`)
  const where = row.key
  const query = object(e.query || {}, where), params = object(e.params || {}, where), body = e.body && object(e.body, where), out = e.out && object(e.out, where)
  for (const [, name] of row.path.matchAll(/\{(\w+)\}/g)) if (!(e.params || {})[name]) throw new Error(`${where}: params needs ${name}`)
  for (const name of row.query || []) if (!(e.query || {})[name] && !(e.query || {})[`${name}?`]) throw new Error(`${where}: query needs ${name}`)
  const errors = row.errors.map((x) => {
    const when = (e.errors || {})[x.code]
    if (!when) throw new Error(`${where}: errors needs a "when" for ${x.code}`)
    return { ...x, when }
  })
  // Why refused: the page would leave it out in silence, and a right answer with this error would then be called a mistake
  for (const code of Object.keys(e.errors || {})) if (!row.errors.some((x) => x.code === code)) throw new Error(`${where}: the statement has no error ${code}; add it to its table`)
  const has = (o) => Object.keys(o).length > 0
  return {
    title: e.title, method: row.method, path: row.path, called_by: [].concat(e.by), traffic_share: row.share,
    target: { p99_ms: e.p99 || row.p99 || (row.method === 'GET' ? 100 : 200) },
    request: { ...(has(params.example) ? { path_params: params.shape.fields } : {}), ...(has(query.example) ? { query: query.shape.fields } : {}), ...(body ? { body: body.shape } : {}) },
    response: { status: row.status, ...(out ? { body: out.shape } : {}) },
    errors,
    examples: [{
      name: e.example || 'a request that succeeds',
      request: { ...(has(params.example) ? { path: params.example } : {}), ...(has(query.example) ? { query: query.example } : {}), ...(body ? { body: body.example } : {}) },
      response: { status: row.status, ...(out ? { body: out.example } : {}) },
    }],
    safe_to_retry: e.retry ?? row.method === 'GET',
    ...(e.rules ? { rules: e.rules } : {}),
    work_per_request: e.work,
  }
}

function problemYaml(source, spec, caps) {
  const block = (why, value) => `${why.split('\n').map((l) => `# ${l}`).join('\n')}\n${yaml(value)}\n`
  const callers = Object.entries(spec.callers).map(([id, text]) => { const { name, about } = line(text); return { id, name, description: about } })
  return [
    `# Problem ${source.no}, ${source.slug}, as the reader sees it. The page, main.py and both judges read this one description.\n# Made by backend/scripts/problem-gen from problem ${source.no} of the context repo; from here on this file is the truth.`,
    block('Why a version: a judge records which description it judged against, so raise it on every change a reader could notice.',
      { version: 1, slug: source.slug, title: source.title, difficulty: source.difficulty }),
    block('Why only the story here: the callers and the endpoints come next, never hints about the design.', { story: `${spec.story.trim()}\n\n(${ESTIMATE})\n` }),
    block('Why ids: the reader draws each caller on the canvas and the endpoints name them.', { callers }),
    block('Why in full: main.py is built from these, and the LLD judge checks every answer against them.', { endpoints: source.endpoints.map((r) => endpoint(r, spec)) }),
    block('Why one peak: both judges scale it themselves; each endpoint gets peak_rps x traffic_share.', { traffic: { peak_rps: source.peak, note: spec.peak_note } }),
    block('Why: the judges check that the data after this time still fits the stores. Our estimate.', { data: { horizon_days: spec.horizon_days || source.horizon || 1095, entities: spec.records } }),
    block('Why: the hot-key tests need to know how uneven the traffic is. Our estimate.', { key_skew: { top_fraction: spec.skew.fraction, top_share: spec.skew.share, note: spec.skew.note } }),
    block('Why: the limits that the failure tests compare against.', { targets: { max_error_rate: 0.01, recover_within_s: 30, ...source.targets, ...(spec.drain_s ? { queue_drain_within_s: spec.drain_s } : {}) } }),
    block('Why: the most units one part may have. Wide enough for every kind of store that can serve this problem.', { caps }),
    block('Why: every behaviour that a test relies on is written where the reader can see it.', { rules: rulesOf(source, spec) }),
  ].join('\n')
}

function hldYaml(source, spec) {
  // Why the edge row: a CDN in front of a read may answer some of it; without it the drawing's CDN would carry nothing
  const costs = Object.fromEntries(source.endpoints.map((e) => {
    const rows = (spec.costs || {})[e.key] || source.work[e.key]
    if (!rows) throw new Error(`no work for ${e.key}`)
    return [e.key, [{ role: 'server', op: 'handle', count: 1 }, ...rows]]
  }))
  const hidden = { ...(source.hitRatio === null ? {} : { cache_hit_ratio: { value: source.hitRatio, unit: 'share of reads', why: spec.hit_why || 'Our estimate of the reads that ask for something read a moment ago.' } }), ...(source.hidden || {}), ...(spec.hidden || {}) }
  return [
    `# The HLD judge's own file for ${source.slug}: the work of one request as counts. The reader never sees it, the LLD judge never reads it.`,
    `# Why these versions: raise tests_version on every change to a test, a count or a hidden number.\n${yaml({ tests_version: 1, problem_version: 1 })}`,
    `# Why by role: the reader names parts freely, so the judge maps a role to whichever part can do it. Estimates, never measured\n# from a reference design. Rows of a cache count only in a drawing that has one.\n${yaml({ costs })}`,
    ...(Object.keys(hidden).length ? [`# Why hidden: the reader sees the work in words only; these decide how hard the stores are hit.\n${yaml({ hidden })}`] : []),
    ...(spec.hld_generic ? [`# Why: settings of the generic tests that this problem needs, each with its reason.\n${yaml({ generic: spec.hld_generic })}`] : []),
  ].join('\n\n') + '\n'
}

// The rows of a test file, each step on one line
function testsYaml(rows, head) {
  const out = rows.map((t) => {
    const { id, steps, check, title, why, kind, catches, ...rest } = t
    const lines = [`- id: ${id}`, yaml({ title, why, kind }, 2), ...Object.entries(rest).map(([k, v]) => `  ${k}: ${flow({ v }).replace(/^\{ v: ([\s\S]*) \}$/, '$1')}`), `  catches: ${flow(catches)}`]
    if (steps) lines.push('  steps:', ...steps.map((s) => `    - ${flow(s)}`))
    if (check) lines.push(`  check: ${flow(check)}`)
    return lines.join('\n')
  })
  return `${head}\n${out.length ? out.join('\n\n') : '[]'}\n`
}

function lldYaml(source, spec) {
  const s = spec.sample
  return [
    `# The LLD judge's own settings for ${source.slug}. The reader never sees it and the HLD judge never reads it.`,
    `# Why these versions: raise tests_version on every change to a test, a setting or a skip. Why one seed: the same result everywhere.\n${yaml({ short: source.lld.visible[0].id.split('-')[2], tests_version: 1, problem_version: 1, seed: 1 })}`,
    `# Why: the requests the meter sends to measure the cost of each endpoint; reads must find records that exist.\n${yaml({ sample_workload: { requests: 100, min_per_endpoint: 12, seed: 1, warm_records: s.warm || 100, record: s.record, endpoints: s.endpoints } })}`,
    `# Why: the clock moves of the random sequences, past every time limit of this problem. Why no catches: the generic tests are\n# proven by the first 12 problems; the flawed designs here are for this problem's own rules.\n${yaml({ generic: { settings: { 'L-G11': { reason: spec.advances_why || 'Nothing here ends by itself, so a day is enough to find data that goes away with a cache.', sequences: 12, steps_per_sequence: 12, advances: spec.advances || ['61s', '1d'] }, ...(spec.lld_generic || {}) }, skips: spec.lld_skips || [] } })}`,
    // Why as it is: the figures and the file of an outside company are the author's to say, and the schema of lld.yaml checks them
    ...(spec.lld_outside ? [`# Why: the company the code calls: what it takes in calls a second, and its file, shown to the reader read-only.\n${yaml({ outside_service: spec.lld_outside })}`] : []),
  ].join('\n\n') + '\n'
}

// The behaviour model: the shared part, and the author's methods (one for each endpoint, named by `fn`)
function modelPy(source, spec, methods) {
  const routes = source.endpoints.map((e) => `    (${JSON.stringify(e.method)}, ${JSON.stringify(e.path)}, ${JSON.stringify(spec.endpoints[e.key].fn)}),`).join('\n')
  return `"""The behaviour model of ${source.slug} (23-LLD-JUDGE-PLAN.md section 7.2).

Why it exists: the race test (L-G10) and the random sequences (L-G11) cannot list every answer by hand, so they ask this
model what the description allows after a given history. Plain, one process, written from problem.yaml; not a design.
"""

import copy as _copy

# Why a table: the request's method and path decide which rule of the description answers it.
ROUTES = [
${routes}
]


def error(status, code):
    """The description's error body, always {"error": "<code>"}."""
    return status, {"error": code}


def match(template, path):
    """The path parameters when \`path\` fits \`template\`, else None."""
    want, have = template.split("/"), path.split("/")
    if len(want) != len(have):
        return None
    found = {}
    for w, h in zip(want, have):
        if w.startswith("{"):
            found[w[1:-1]] = h
        elif w != h:
            return None
    return found


class Model:
    """The state of the service as the description defines it."""

    def __init__(self):
        self.start()

    def copy(self):
        """An independent copy, to try another order of the same racing requests."""
        return _copy.deepcopy(self)

    # Why the time range: a request may be handled at any moment between its sending and its answer.
    def observe(self, method, path, body, sent_ms, done_ms, response, query=None):
        """None if \`response\` is allowed after the history so far (and record it), else the reason it is not."""
        self.sent, self.done = sent_ms, done_ms
        status, got = response[0], response[1] if isinstance(response[1], dict) else {}
        for verb, template, name in ROUTES:
            found = match(template, path) if verb == method else None
            if found is None:
                continue
            want_status, want = getattr(self, name)(got, body or {}, **found, **(query or {}))
            # Why extra fields pass: only the described fields are the service's promise.
            if status == want_status and all(k in got and got[k] == v for k, v in want.items()):
                return None
            return f"{method} {path} gave {status} {got}; allowed: {want_status} {want}"[:600]
        raise ValueError(f"the description has no endpoint {method} {path}")

    # ---- the rules of this problem: each method gets the answer (for ids the service picks), the body, the path and the query ----

${methods.trimEnd().split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}
`
}

// The page's list entry. Why short: the page draws problem.yaml; this file only puts the problem in the list and on its page
function listEntry(source, spec) {
  const text = (t) => ({ t: 'p', x: t })
  const share = (e) => `${Math.round(e.share * 100)} % of the requests`
  return {
    _why: [`Made by backend/scripts/problem-gen. The page draws content/problems2/${source.slug}/problem.yaml; this entry puts the problem in the list.`],
    format: 1, slug: source.slug, number: source.no, title: source.title, difficulty: source.difficulty, topics: spec.topics,
    updated: spec.updated, related: { articles: spec.articles || [] },
    sections: [
      { id: 'brief', title: 'Brief', blocks: [...spec.story.trim().split(/\n\s*\n/).map((p) => text(p.replace(/\n/g, ' '))), text(ESTIMATE)] },
      { id: 'requirements', title: 'Requirements', blocks: [{ t: 'list', items: rulesOf(source, spec) }] },
      { id: 'constraints', title: 'Constraints', blocks: [{ t: 'numbers', items: [
        { label: 'Peak traffic', value: `${source.peak.toLocaleString('en-US')} requests a second`, note: spec.peak_note },
        ...source.endpoints.map((e) => ({ label: spec.endpoints[e.key].title, value: share(e), note: `\`${e.key}\`` })),
      ] }] },
    ],
  }
}

module.exports = { problemYaml, hldYaml, testsYaml, lldYaml, modelPy, listEntry, yaml, line }
