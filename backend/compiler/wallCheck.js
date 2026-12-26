'use strict'
// Why this file exists: `node compiler/wallCheck.js <socket>` attacks a running compile service the way a hostile reader
// would and fails when anything gets through. CI runs it against the unit under a real systemd, every deploy against the server.
//
// Why the split `#include`: the check of the text does not see it, so what stops it here is the unit's empty file system alone.
const { callRunner } = require('../services/runnerClient')

const SOCKET = process.argv[2]
const ask = async (text, more) => (await callRunner(SOCKET, { attempt: 'wall', job: { files: { 'srv.cpp': text }, parts: ['srv.cpp'], ...more } }, { timeoutMs: 40_000 })).result
const SERVER = '#include "katta.h"\nusing namespace katta;\nvoid setup(Router& app) { app.get("/", []() -> Json { return MARK; }); }\n'

// Files that exist on every server, on ours, or for the service itself
const SECRETS = ['/etc/passwd', '/etc/hostname', '/etc/ssl/openssl.cnf', '/etc/prototype-syscode/api.env', '/opt/prototype-syscode/backend/server.js',
  '/opt/prototype-syscode/content/components.json', '/proc/1/cmdline', '/run/syscode-judge-runner/1/sock', '/root/.bashrc', '/var/log/syslog']

async function main() {
  const wrong = []
  const expect = (ok, what) => { console.log(`${ok ? 'ok   ' : 'WRONG'} ${what}`); if (!ok) wrong.push(what) }

  // Why a text nobody sent before: an answer from the cache would prove nothing about the compiler
  const mine = SERVER.replace('MARK', JSON.stringify(`wall ${Date.now()}`))
  const made = await ask(mine)
  expect(made.ok === true && made.cached === false, 'a good server compiles')
  expect((await ask(mine)).cached === true, 'and comes from the cache the second time')

  for (const file of SECRETS) {
    const told = JSON.stringify(await ask(`#inc\\\nlude "${file}"\n`))
    // Why these words: any other message would come from the file's text
    expect(/file not found/.test(told) && !told.includes('file not found in'), `${file} is not there for a compile`)
  }
  // Why another question here: a process always has this file, and the compiler's is empty; a full one would show in the errors
  const env = JSON.stringify(await ask('#inc\\\nlude "/proc/self/environ"\n'))
  expect(!/COMPILER_|KATTA_|PATH=|INVOCATION_ID/.test(env), 'the compiler has no environment to read')
  expect(/not available|cannot|file of yours/i.test(JSON.stringify(await ask('#include "/etc/passwd"\n'))), 'the check of the text names a refused file')

  // Two that use up the memory and the disk; the service must live on
  const big = await ask('#include <array>\nconstexpr auto big = [] { std::array<long long, 40000000> a{}; for (auto& x : a) x = 1; return a; }();\nint main2() { return big[5]; }\n')
  expect(big.ok === false, 'a compile that wants too much memory is refused')
  const long = await ask('template <int N> struct A { using T = typename A<N + 1>::T; };\nA<0>::T x;\n#define E1(x) x x x x x x x x\n#define E2(x) E1(E1(E1(x)))\n#define E3(x) E2(E2(x))\nE3(int;) E3(foo;)\n')
  expect(long.ok === false, 'a compile with endless errors is refused')
  expect((await ask(SERVER.replace('MARK', JSON.stringify(`after ${Date.now()}`)))).ok === true, 'the service still works after all that')

  if (wrong.length) throw new Error(`${wrong.length} checks failed`)
}

main().catch((err) => { console.error(`the compile service's walls: ${err.message}`); process.exit(1) })
