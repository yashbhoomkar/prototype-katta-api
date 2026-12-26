// Intent: the judge runner block of deploy-syscode.yml only ever ends installed and healthy, or completely off with a warning,
// and never fails a deployed API. The real script text is run with sudo, systemctl, curl and the account tools stubbed.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const YAML = require('yaml')

const root = path.join(__dirname, '..', '..')
const job = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'deploy-syscode.yml'), 'utf8')).jobs.deploy
const script = job.steps.find((s) => s.with && s.with.script).with.script

// Why a state folder: the stubs keep "installed", "running" and so on as files, which a test sets up and reads afterwards
const STUBS = {
  // drops -n and -u <user>
  sudo: 'while :; do case "$1" in -n) shift ;; -u) shift 2 ;; *) break ;; esac; done; exec env "$@"',
  sleep: 'exit 0',
  chgrp: 'exit 0',
  chmod: 'exit 0',
  test: 'if [ "$1" = -S ]; then [ -e "$2" ]; else exec /usr/bin/test "$@"; fi',
  stat: 'echo 660',
  getent: '[ -e "$S/group" ]',
  groupadd: 'touch "$S/group"',
  groupdel: 'rm "$S/group"',
  // the last word names the user: the runner's or the compile service's
  id: 'case "$1" in *compiler) [ -e "$S/cuser" ] ;; *) [ -e "$S/user" ] ;; esac',
  useradd: 'case "${@: -1}" in *compiler) touch "$S/cuser" ;; *) touch "$S/user" ;; esac',
  userdel: 'case "$1" in *compiler) rm "$S/cuser" ;; *) rm "$S/user" ;; esac',
  df: 'printf "x\\nx 1 1 %s 1 x\\n" "$DISK"',
  nice: 'shift 2; exec "$@"',
  timeout: 'shift; exec "$@"',
  // stands for the download, the version it names, and the attack on the walls. Why the folder: another user may not read the login user's home
  // (stood for by $S), and a program started there fails
  node: `
[ "$PWD" != "$S" ] || { echo 'permission denied: the login home'; exit 1; }
echo "node $*" >> "$S/calls"
case "$*" in *cpp-toolchain*) [ -z "$BAD_DOWNLOAD" ] || exit 1; mkdir -p "$S/data/cpp/v2" ;; -p*) echo v2 ;; *wallCheck*) [ -z "$HOLE" ] ;; esac`,
  systemctl: `
echo "$*" >> "$S/calls"
case "$1" in
  is-active) case "$*" in *compiler) [ -e "$S/cactive" ] ;; *) [ -e "$S/active" ] ;; esac ;;
  restart) case "$2" in syscode-judge-compiler) [ -z "$BROKEN_COMPILER" ] || exit 1; touch "$S/cactive" "$S/csock" ;; syscode-judge-runner@1) [ -z "$BROKEN_RUNNER" ] || exit 1; touch "$S/active"; mkdir -p "$S/run/1"; touch "$S/run/1/sock" ;; esac ;;
  disable) case "$*" in *compiler) rm -f "$S/cactive" "$S/csock" ;; *) rm -f "$S/active" ;; esac ;;
  show) case "$*" in *MemoryCurrent*) if [ -e "$S/active" ]; then echo 36700160; else echo '[not set]'; fi ;; *) echo ActiveState=failed ;; esac ;;
esac`,
  curl: `
out=; code=
while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift ;; -w) code=1; shift ;; --max-time) shift ;; http*) url=$1 ;; esac; shift; done
case "$url" in
  *:5400/*) judge=
    if grep -q JUDGE_WORKERS "$S/etc/api.env"; then r=0; [ -e "$S/active" ] && [ -z "$UNREACHABLE" ] && r=1; judge=",\\"judge\\":{\\"runners\\":1,\\"reachable\\":$r}"; fi
    body="{\\"release\\":\\"R1\\"$judge}" ;;
  *:5300/*) r=1; [ -n "$HURTS_RENOVATE" ] && [ -e "$S/active" ] && r=0; body="{\\"judge\\":{\\"runners\\":1,\\"reachable\\":$r}}" ;;
  *) body='{"status":"ok"}' ;;
esac
if [ -n "$out" ]; then echo "$body" > "$out"; else echo "$body"; fi
[ -z "$code" ] || printf 200`,
}

// Builds a scratch server, then runs the script's definitions followed by its runner block against it
// cpp: null runs the runner's block alone; else the compile service's follows it with LLD_CPP=cpp
const run = ({ installed = false, memoryMb = 900, mode = 'on', cpp = null, cppInstalled = false, diskMb = 5000, env = {} } = {}) => {
  const S = fs.mkdtempSync(path.join(os.tmpdir(), 'syscode-runner-'))
  for (const d of ['bin', 'etc', 'data', 'run']) fs.mkdirSync(path.join(S, d))
  for (const [name, body] of Object.entries(STUBS)) fs.writeFileSync(path.join(S, 'bin', name), `#!/bin/bash\n${body}\n`, { mode: 0o755 })
  fs.writeFileSync(path.join(S, 'meminfo'), memoryMb === null ? '' : `MemAvailable: ${memoryMb * 1024} kB\n`)
  const wired = installed && mode === 'on'
  const socketDir = wired ? `${S}/run` : `${S}/data/no-runner`
  fs.writeFileSync(path.join(S, 'etc', 'api.env'), `PORT="5400"\nJUDGE_SOCKET_DIR="${socketDir}"\n${wired ? 'JUDGE_WORKERS="1"\n' : ''}${wired && cppInstalled ? 'JUDGE_COMPILER_SOCKET="x"\n' : ''}`)
  fs.writeFileSync(path.join(S, 'dropin'), wired ? '[Service]\nSupplementaryGroups=syscode-judge-socket\n' : '[Service]\n')
  if (installed) for (const f of ['active', 'group', 'user', 'unit']) fs.writeFileSync(path.join(S, f), '')
  if (cppInstalled) for (const f of ['cactive', 'csock', 'cuser', 'cunit']) fs.writeFileSync(path.join(S, f), '')
  if (cppInstalled) fs.mkdirSync(path.join(S, 'data', 'cpp', 'v1'), { recursive: true })

  const paths = { APP: root, DATA: `${S}/data`, ETC: `${S}/etc`, DROPIN: `${S}/dropin`, RUNNER_UNIT: `${S}/unit`, SOCK_DIR: `${S}/run`, MEMINFO: `${S}/meminfo`,
    COMPILER_UNIT: `${S}/cunit`, COMPILER_SOCK: `${S}/csock`, COMPILER_CACHE: `${S}/ccache` }
  let head = script.slice(0, script.indexOf('# Never touch another deployment'))
  for (const [name, value] of Object.entries(paths)) head = head.replace(new RegExp(`^${name}=.*$`, 'm'), `${name}='${value}'`)
  const block = script.slice(script.indexOf('# >>> LLD runner'), script.indexOf(cpp === null ? '# <<< LLD runner' : '# <<< C++ compiler'))
  const file = path.join(S, 'run.sh')
  fs.writeFileSync(file, `${head}\nNAME=R1\nWIRE=${wired ? 1 : 0}\n${block}`)
  const res = spawnSync('bash', [file], { cwd: S, encoding: 'utf8', env: { PATH: `${S}/bin:${process.env.PATH}`, S, LLD_RUNNER: mode, LLD_CPP: cpp ?? '', DISK: String(diskMb), DEPLOY_SHA: 'abc', DEPLOY_REPO: 'o/r', ...env } })
  const has = (f) => fs.existsSync(path.join(S, f))
  const read = (f) => fs.readFileSync(path.join(S, f), 'utf8')
  const result = { code: res.status, out: res.stdout + res.stderr, has, apiEnv: read('etc/api.env'), dropin: read('dropin'), calls: has('calls') ? read('calls') : '' }
  return result
}

const apiRestarts = (r) => r.calls.split('\n').filter((l) => l === 'restart prototype-syscode-api').length
const assertOn = (r) => {
  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /::warning::|::error::/)
  for (const f of ['unit', 'user', 'group', 'active']) assert.ok(r.has(f), f)
  assert.match(r.apiEnv, /^PORT="5400"$/m)
  assert.match(r.apiEnv, /^JUDGE_WORKERS="1"$/m)
  assert.match(r.dropin, /^SupplementaryGroups=syscode-judge-socket$/m)
  assert.match(r.out, /runner memory: 35 MB/)
}
const assertOff = (r) => {
  assert.equal(r.code, 0, r.out)
  for (const f of ['unit', 'user', 'group', 'active']) assert.ok(!r.has(f), f)
  assert.match(r.apiEnv, /^PORT="5400"$/m)
  assert.match(r.apiEnv, /no-runner/)
  assert.doesNotMatch(r.apiEnv, /JUDGE_WORKERS/)
  assert.doesNotMatch(r.dropin, /SupplementaryGroups/)
}

test('the script holds no expression and passes bash -n', () => {
  assert.doesNotMatch(script, /\$\{\{/)
  const res = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
})

test('the switch reaches the server', () => {
  assert.equal(job.env.LLD_RUNNER, 'on')
  assert.match(job.steps.find((s) => s.with && s.with.script).with.envs, /\bLLD_RUNNER\b/)
})

test('fresh install: runner up, API pointed at it, the service user added to no group', () => {
  const r = run()
  assertOn(r)
  assert.equal(apiRestarts(r), 1)
  for (const line of [/memory available before: 900 MB/, /memory available after: 900 MB/, /health syscode: /, /health production: /, /health renovate: /]) assert.match(r.out, line)
  assert.doesNotMatch(script, /usermod/)
})

test('too little or unreadable memory: nothing is installed', () => {
  for (const memoryMb of [699, null]) {
    const r = run({ memoryMb })
    assertOff(r)
    assert.match(r.out, memoryMb ? /::warning::.*699 MB/ : /::warning::.*unreadable MB/)
    assert.doesNotMatch(r.calls, /restart|enable|daemon-reload/)
  }
})

test('an unhealthy runner is taken off and the API restarted without it', () => {
  for (const env of [{ BROKEN_RUNNER: '1' }, { UNREACHABLE: '1' }, { HURTS_RENOVATE: '1' }]) {
    const r = run({ env })
    assertOff(r)
    assert.match(r.out, /::warning::LLD judge runner taken off/)
  }
})

test('redeploy: no memory check, the runner restarts, the API is not restarted again', () => {
  const r = run({ installed: true, memoryMb: 100 })
  assertOn(r)
  assert.match(r.calls, /restart syscode-judge-runner@1/)
  assert.equal(apiRestarts(r), 0)
})

test('off removes an installed runner', () => {
  const r = run({ installed: true, mode: 'off' })
  assertOff(r)
  assert.match(r.out, /runner is off/)
})

// ---- the compile service of C++ designs -------------------------------------------------------------------------------

const assertCppOn = (r) => {
  assertOn(r)
  for (const f of ['cunit', 'cuser', 'cactive', 'data/cpp/v2']) assert.ok(r.has(f), f)
  assert.match(r.apiEnv, /^JUDGE_COMPILER_SOCKET=/m)
}
// Why the runner is looked at too: nothing about C++ may cost the readers their Python judge
const assertCppOff = (r, runner = true) => {
  assert.equal(r.code, 0, r.out)
  for (const f of ['cunit', 'cuser', 'cactive']) assert.ok(!r.has(f), f)
  assert.doesNotMatch(r.apiEnv, /JUDGE_COMPILER_SOCKET/)
  for (const f of ['unit', 'user', 'group', 'active']) assert.equal(r.has(f), runner, f)
}

test('C++: a fresh install is attacked, then the API learns of it; C++ stays closed for readers', () => {
  const r = run({ cpp: 'on' })
  assertCppOn(r)
  assert.ok(r.calls.indexOf('wallCheck.js') > r.calls.indexOf('restart syscode-judge-compiler'))
  assert.equal(job.env.LLD_CPP, 'on')
  assert.equal(job.steps[0].env.LLD_LANGUAGES, 'python')
  for (const name of ['NAMES']) assert.match(job.steps[0].env[name], /\bLLD_LANGUAGES\b/)
})

test('C++: too little memory or disk installs nothing and says the figures', () => {
  for (const given of [{ memoryMb: 699, installed: true }, { diskMb: 1699 }]) {
    const r = run({ cpp: 'on', ...given })
    assertCppOff(r)
    assert.match(r.out, /::warning::C\+\+ compiler not installed: \d+ MB of memory/)
    assert.doesNotMatch(r.calls, /cpp-toolchain|(enable|restart) syscode-judge-compiler/)
  }
})

test('C++: a failed download, a service that does not start and a hole in its walls take it off, never the runner', () => {
  for (const env of [{ BAD_DOWNLOAD: '1' }, { BROKEN_COMPILER: '1' }, { HOLE: '1' }]) {
    for (const cppInstalled of [false, true]) {
      const r = run({ cpp: 'on', installed: cppInstalled, cppInstalled, env })
      assertCppOff(r)
      assert.match(r.out, /::warning::C\+\+ compiler taken off/)
    }
  }
})

test('C++: a redeploy restarts and attacks it, needs no free room, removes the old version and leaves the API running', () => {
  const r = run({ cpp: 'on', installed: true, cppInstalled: true, memoryMb: 100, diskMb: 10 })
  assertCppOn(r)
  assert.ok(!r.has('data/cpp/v1'))
  assert.match(r.calls, /restart syscode-judge-compiler/)
  assert.match(r.calls, /wallCheck/)
  assert.equal(apiRestarts(r), 0)
})

test('C++: off removes it alone; without a runner it goes too', () => {
  assertCppOff(run({ cpp: 'off', installed: true, cppInstalled: true }))
  assertCppOff(run({ cpp: 'on', mode: 'off', installed: true, cppInstalled: true }), false)
})
