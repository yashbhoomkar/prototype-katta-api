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
  sudo: 'shift; exec env "$@"',
  sleep: 'exit 0',
  chgrp: 'exit 0',
  chmod: 'exit 0',
  test: 'if [ "$1" = -S ]; then [ -e "$2" ]; else exec /usr/bin/test "$@"; fi',
  stat: 'echo 660',
  getent: '[ -e "$S/group" ]',
  groupadd: 'touch "$S/group"',
  groupdel: 'rm "$S/group"',
  id: '[ -e "$S/user" ]',
  useradd: 'touch "$S/user"',
  userdel: 'rm "$S/user"',
  systemctl: `
echo "$*" >> "$S/calls"
case "$1" in
  is-active) [ -e "$S/active" ] ;;
  restart) case "$2" in syscode-judge-runner@1) [ -z "$BROKEN_RUNNER" ] || exit 1; touch "$S/active"; mkdir -p "$S/run/1"; touch "$S/run/1/sock" ;; esac ;;
  disable) rm -f "$S/active" ;;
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
const run = ({ installed = false, memoryMb = 900, mode = 'on', env = {} } = {}) => {
  const S = fs.mkdtempSync(path.join(os.tmpdir(), 'syscode-runner-'))
  for (const d of ['bin', 'etc', 'data', 'run']) fs.mkdirSync(path.join(S, d))
  for (const [name, body] of Object.entries(STUBS)) fs.writeFileSync(path.join(S, 'bin', name), `#!/bin/bash\n${body}\n`, { mode: 0o755 })
  fs.writeFileSync(path.join(S, 'meminfo'), memoryMb === null ? '' : `MemAvailable: ${memoryMb * 1024} kB\n`)
  const wired = installed && mode === 'on'
  const socketDir = wired ? `${S}/run` : `${S}/data/no-runner`
  fs.writeFileSync(path.join(S, 'etc', 'api.env'), `PORT="5400"\nJUDGE_SOCKET_DIR="${socketDir}"\n${wired ? 'JUDGE_WORKERS="1"\n' : ''}`)
  fs.writeFileSync(path.join(S, 'dropin'), wired ? '[Service]\nSupplementaryGroups=syscode-judge-socket\n' : '[Service]\n')
  if (installed) for (const f of ['active', 'group', 'user', 'unit']) fs.writeFileSync(path.join(S, f), '')

  const paths = { APP: root, DATA: `${S}/data`, ETC: `${S}/etc`, DROPIN: `${S}/dropin`, RUNNER_UNIT: `${S}/unit`, SOCK_DIR: `${S}/run`, MEMINFO: `${S}/meminfo` }
  let head = script.slice(0, script.indexOf('# Never touch another deployment'))
  for (const [name, value] of Object.entries(paths)) head = head.replace(new RegExp(`^${name}=.*$`, 'm'), `${name}='${value}'`)
  const block = script.slice(script.indexOf('# >>> LLD runner'), script.indexOf('# <<< LLD runner'))
  const file = path.join(S, 'run.sh')
  fs.writeFileSync(file, `${head}\nNAME=R1\nWIRE=${wired ? 1 : 0}\n${block}`)
  const res = spawnSync('bash', [file], { encoding: 'utf8', env: { PATH: `${S}/bin:${process.env.PATH}`, S, LLD_RUNNER: mode, DEPLOY_SHA: 'abc', DEPLOY_REPO: 'o/r', ...env } })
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
