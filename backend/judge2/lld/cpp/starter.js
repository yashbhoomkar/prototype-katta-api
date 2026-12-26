'use strict'
// Why this file exists: what a new C++ file starts from, and which handlers of it are still untouched. The same as the
// page's templates.js and browser.js do for Python: every value and error of an endpoint is there, only the work is not.
//
// Why pure and with one small require: the page bundles this file as it is, and only once a reader has chosen C++.
// test/judge2-lld-cpp-starter.test.js compiles the start of every problem and runs every example call below.
const { codeOnly } = require('./text')

// ---- the parts a file can call ----------------------------------------------------------------------------------------

// kind of part -> the class that calls it, example calls [code, what comes back], and the error of a part that is away.
// Why example calls in the file: the reader has no katta.h to look into, and nobody knows these names by heart.
const CLIENTS = Object.freeze({
  'sql-database': {
    type: 'Sql', away: 'DbUnavailable',
    rows: (v) => [
      [`${v}.exec("INSERT INTO items (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", "a1", "Asha")`, 'rows changed: 0 if the id is taken'],
      [`auto row = ${v}.query_one("SELECT id, name FROM items WHERE id = $1", "a1")`, 'row->get<std::string>("name"); nothing if no row'],
      [`auto rows = ${v}.query("SELECT id, name FROM items")`, 'a std::vector<Row>'],
      [`auto tx = ${v}.begin(); tx.exec("UPDATE items SET name = $1", "B"); tx.commit()`, 'all or nothing; without commit() nothing stays'],
    ],
  },
  'wide-column-database': {
    type: 'Cql', away: 'CqlUnavailable',
    rows: (v) => [
      [`${v}.exec("INSERT INTO items (id, name) VALUES (?, ?) IF NOT EXISTS", "a1", "Asha")`, 'false if the row is there'],
      [`auto row = ${v}.query_one("SELECT id, name FROM items WHERE id = ?", "a1")`, 'row->get<std::string>("name"); nothing if no row'],
    ],
  },
  cache: {
    type: 'Redis', away: 'RedisUnavailable',
    rows: (v) => [
      [`${v}.set("key", "value", {.ex = 60})`, 'ex: the seconds it lives'],
      [`auto text = ${v}.get("key")`, '*text; nothing if the key is not there'],
      [`auto n = ${v}.incr("count")`, 'the new number'],
    ],
  },
  'key-value-store': {
    type: 'Kv', away: 'KvUnavailable',
    rows: (v) => [
      [`${v}.put({{"id", "a1"}, {"n", 1}}, {.condition = "attribute_not_exists(id)"})`, 'throws ConditionFailed if it is there'],
      [`auto item = ${v}.get({{"id", "a1"}}, {.consistent = true})`, 'item->at("n").get<int>(); nothing if no item'],
      [`${v}.update({{"id", "a1"}}, "ADD n :one", {.values = {{":one", 1}}})`, 'adds in one step'],
    ],
  },
  'document-database': {
    type: 'Docs', away: 'DocsUnavailable',
    rows: (v) => [
      [`${v}.update_one({{"_id", "a1"}}, {{"$set", {{"name", "Asha"}}}}, {.upsert = true})`, 'writes or changes one'],
      [`auto one = ${v}.find_one({{"_id", "a1"}})`, 'one->at("name"); nothing if none'],
      [`auto all = ${v}.find({{"name", "Asha"}}, {.sort = {{"_id", 1}}, .limit = 20})`, 'a std::vector<Json>'],
    ],
  },
  queue: {
    type: 'Queue', away: 'QueueUnavailable',
    rows: (v) => [[`${v}.send({{"id", "a1"}})`, 'a worker gets it as msg.json()']],
  },
  'event-stream': {
    type: 'Stream', away: 'StreamUnavailable',
    rows: (v) => [[`${v}.send("a1", {{"id", "a1"}})`, 'records with one key keep their order']],
  },
  'object-storage': {
    type: 'Blob', away: 'BlobUnavailable',
    rows: (v) => [
      [`${v}.put("a1.txt", "hello", {.only_new = true})`, 'throws ObjectExists if the name is taken'],
      [`auto content = ${v}.get("a1.txt")`, '*content; nothing if there is none'],
    ],
  },
  'search-engine': {
    type: 'Search', away: 'SearchUnavailable',
    rows: (v) => [
      [`${v}.index("${v}", "a1", {{"name", "Blue Door"}})`, 'writes the whole document'],
      [`auto found = ${v}.search("${v}", {{"query", {{"match", {{"name", "blue"}}}}}})`, 'found["hits"]["hits"], each with "_source"'],
    ],
  },
})
// Why HTTP apart: many kinds of part are called with it
const HTTP = Object.freeze({
  type: 'Http', away: 'HttpUnavailable',
  rows: (v) => [[`auto reply = ${v}.post("/path", {{"id", "a1"}})`, 'reply.status, reply.ok(), reply.json()']],
})
const CALLABLE = new Set(['server', 'load-balancer', 'api-gateway', 'cdn', 'waf', 'external-service'])

const clientOf = (part) => CLIENTS[part.block] || (CALLABLE.has(part.block) ? HTTP : null)

// ---- names ------------------------------------------------------------------------------------------------------------

const WORDS = new Set(('alignas alignof and and_eq asm auto bitand bitor bool break case catch char char8_t char16_t char32_t class compl concept const consteval ' +
  'constexpr constinit const_cast continue co_await co_return co_yield decltype default delete do double dynamic_cast else enum explicit export extern false float for ' +
  'friend goto if inline int long mutable namespace new noexcept not not_eq nullptr operator or or_eq private protected public register reinterpret_cast requires return ' +
  'short signed sizeof static static_assert static_cast struct switch template this thread_local throw true try typedef typeid typename union unsigned using virtual void ' +
  'volatile wchar_t while xor xor_eq').split(' '))
// A name of the description as a C++ name. Why a changed name does no harm: a body's field is tied to its JSON name by
// text, and a value of the path by its place.
const cppName = (name) => {
  const plain = String(name).replace(/[^A-Za-z0-9_]/g, '_').replace(/^(\d)/, '_$1')
  return WORDS.has(plain) ? `${plain}_` : plain
}
const words = (e) => String(e.title || `${e.method} ${e.path}`).split(/[^A-Za-z0-9]+/).filter(Boolean)
// "Set the stock" -> SetTheStockBody
const structName = (e, end) => `${words(e).map((w) => w[0].toUpperCase() + w.slice(1)).join('').replace(/^(\d)/, 'N$1')}${end}`

const TYPES = { string: 'std::string', integer: 'long long', number: 'double', boolean: 'bool', object: 'Json', list: 'std::vector<Json>' }
const typeOf = (shape) => {
  const type = TYPES[shape?.type] || 'std::string'
  return shape?.optional ? `std::optional<${type}>` : type
}

// ---- a server ---------------------------------------------------------------------------------------------------------

const quoted = (text) => JSON.stringify(String(text))
// A comment of any text. Why the backslash: at the end of a line it would pull the next line into the comment
const comment = (text, indent = '') => String(text).split('\n').map((line) => `${indent}// ${line}`.trimEnd().replace(/\\+$/, '')).join('\n')

const EXAMPLE_MAX = 160
const example = (value) => {
  const text = JSON.stringify(value)
  return text.length > EXAMPLE_MAX ? `${text.slice(0, EXAMPLE_MAX)} ...` : text
}

// The struct of a body or of the query values
const struct = (about, name, fields) => [
  comment(about),
  `struct ${name} {`,
  ...fields.map(([n, shape]) => `  ${typeOf(shape)} ${cppName(n)};`),
  '  static auto fields() {',
  `    return std::tuple(${fields.map(([n]) => `field(${quoted(n)}, &${name}::${cppName(n)})`).join(',\n                      ')});`,
  '  }',
  '};',
].join('\n')

const entries = (fields) => Object.entries(fields || {})
const hasBody = (e) => e.request?.body?.type === 'object' && entries(e.request.body.fields).length > 0

const structs = (e) => [
  ...(hasBody(e) ? [struct(`The body of ${e.method} ${e.path}, checked before your code runs.`, structName(e, 'Body'), entries(e.request.body.fields))] : []),
  ...(entries(e.request?.query).length ? [struct(`The query values of ${e.method} ${e.path}.`, structName(e, 'Query'), entries(e.request.query))] : []),
]

const METHOD = { GET: 'get', POST: 'post', PUT: 'put', PATCH: 'patch', DELETE: 'del' }

// One route with an empty handler
const route = (e) => {
  const paths = [...e.path.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1])
  const parameters = [
    // Why without the optional: a path without one of its values is another path
    ...paths.map((n) => `${typeOf({ ...e.request?.path_params?.[n], optional: false })} ${cppName(n)}`),
    ...(hasBody(e) ? [`${structName(e, 'Body')} body`] : e.request?.body ? ['Json body'] : []),
    ...(entries(e.request?.query).length ? [`Query<${structName(e, 'Query')}> query`] : []),
  ]
  const shown = (e.examples || []).find((x) => x.response?.status < 300)
  const { path = {}, query = {}, body } = shown?.request || {}
  const given = [...entries({ ...path, ...query }).map(([n, v]) => `${n} = ${example(v)}`), ...(body === undefined ? [] : [`body = ${example(body)}`])]
  const about = [
    `${e.title || `${e.method} ${e.path}`}.`,
    ...(shown ? [`  Input:  ${given.join(', ') || 'nothing'}`, `  Return: ${example(shown.response.body)}`] : []),
    ...(e.errors || []).map((x) => `  fail(${x.status}, ${quoted(x.code)})${x.when ? `  when ${x.when}` : ''}`),
  ]
  const status = e.response?.status && e.response.status !== 200 ? `${e.response.status}, ` : ''
  const empty = !e.response?.body
  return [
    comment(about.join('\n'), '  '),
    `  app.${METHOD[e.method]}(${quoted(e.path)}, ${status}[](${parameters.join(', ')}) -> ${empty ? 'Response' : 'Json'} {`,
    '    not_written();',
    '  });',
  ].join('\n')
}

const FAIL = `// Ends the request with an error of the description, e.g. fail(404, "not_found")
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }`

// How to call one part: { name, lines (without the comment mark), declare }, or null for a part no code calls.
// Why for the page too: an edited file gets no new text when an arrow is added, so the page offers these lines
function callsOf(part) {
  const c = clientOf(part)
  if (!c) return null
  const v = cppName(part.stem)
  return {
    name: v,
    lines: [`${v}: how to call it. If it cannot be reached or is slow, a call throws ${c.away}.`, ...c.rows(v).map(([code, says]) => `  ${code};  // ${says}`)],
    declare: `${c.type} ${v}(${quoted(part.name)});`,
  }
}

// The clients of the parts this file has an arrow to, each with its calls
const clients = (outgoing) => outgoing.map(callsOf).filter(Boolean).map(({ lines, declare }) => [...lines.map((line) => `// ${line}`), declare].join('\n'))

const HEAD = '#include "katta.h"\nusing namespace katta;'

function server({ stem, outgoing, serves, problem }) {
  const endpoints = (problem.endpoints || []).filter((e) => serves.includes(`${e.method} ${e.path}`))
  const routes = endpoints.length ? endpoints.map(route).join('\n\n') : '  // This server serves no endpoint yet (the Serves list on the canvas).'
  return `${[
    `// ${stem}.cpp: the handlers this server runs. Copies are set on the canvas.\n${HEAD}`,
    ...clients(outgoing),
    ...(endpoints.some((e) => (e.errors || []).length) ? [FAIL] : []),
    ...endpoints.flatMap(structs),
    `void setup(Router& app) {\n${routes}\n}`,
  ].join('\n\n')}\n`
}

const worker = ({ stem, outgoing }) => `${[
  `// ${stem}.cpp: called for each message. Return to delete it; throw to get it again.\n${HEAD}`,
  ...clients(outgoing),
  `// msg.json(): the message as it was sent; msg.receive_count: how many times it has come\nvoid on_message(const Message& msg) {\n}`,
].join('\n\n')}\n`

const KINDS = Object.freeze({ server, worker })

// ctx as templates.js has it: { stem, block, problem, serves, outgoing: [{ stem, block, name }] }.
// null for a kind of part that has no C++ yet.
const startOf = (ctx) => (KINDS[ctx.block] ? KINDS[ctx.block](ctx) : null)

// ---- what is still untouched ------------------------------------------------------------------------------------------

const ROUTE = /\.\s*(get|post|put|patch|del)\s*\(/g
const METHOD_OF = Object.fromEntries(Object.entries(METHOD).map(([method, call]) => [call, method]))

// The routes of these files as [method, path, untouched]. Why by the text and not by running it: the page asks before a
// run, and a handler that was begun may still call not_written() in one of its branches.
function writtenRoutes(files) {
  const out = []
  for (const [name, text] of Object.entries(files)) {
    if (!name.endsWith('.cpp')) continue
    // Why the text without comments and strings finds the call: one that was put into a comment must not count
    const code = codeOnly(text)
    const found = [...code.matchAll(ROUTE)].map((m) => ({ at: m.index, method: METHOD_OF[m[1]], path: /^\s*"([^"\n]*)"/.exec(text.slice(m.index + m[0].length))?.[1] }))
      // Why a slash: reply.get("name") is a call of the same look
      .filter((r) => r.path?.startsWith('/'))
    found.forEach((r, i) => out.push([r.method, r.path, /\bnot_written\s*\(/.test(code.slice(r.at, found[i + 1]?.at))]))
  }
  return out
}

module.exports = { startOf, callsOf, writtenRoutes, CLIENTS, HTTP }
