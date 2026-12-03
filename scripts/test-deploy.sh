#!/usr/bin/env bash
# Tests for the deploy scripts, with no server involved: release.sh runs against a temporary
# folder with a fake systemctl and a fake curl, and build-env.sh is checked on its output.
# Run: scripts/test-deploy.sh   (CI runs it too)
# shellcheck disable=SC2016  # the bash -c snippets are meant to expand inside the child shell
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
fails=0

ok() { echo "ok   $*"; }
fail() { echo "FAIL $*"; fails=$((fails + 1)); }
check() { # check <description> <command...>
  local d="$1"; shift
  if "$@" >/dev/null 2>&1; then ok "$d"; else fail "$d"; fi
}
check_not() {
  local d="$1"; shift
  if "$@" >/dev/null 2>&1; then fail "$d"; else ok "$d"; fi
}

# --- fakes -------------------------------------------------------------------------------------
bin="$work/bin"
mkdir -p "$bin"
# systemctl: records every call. A restart fails while `current` is the release named in $TK_ROOT/restart_fails.
cat >"$bin/systemctl" <<'FAKE'
#!/usr/bin/env bash
echo "$*" >>"$TK_ROOT/systemctl.log"
if [ -f "$TK_ROOT/restart_fails" ] && [ "$(basename "$(readlink "$TK_ROOT/current")")" = "$(cat "$TK_ROOT/restart_fails")" ]; then exit 1; fi
FAKE
# curl: /ready answers only while `current` points at a release listed in $TK_ROOT/healthy.
# /health reports $TK_ROOT/served_version if that file exists, else the release `current` points at.
cat >"$bin/curl" <<'FAKE'
#!/usr/bin/env bash
target="$(basename "$(readlink "$TK_ROOT/current")")"
grep -qx "$target" "$TK_ROOT/healthy" || exit 1
case "$*" in
  *"/health"*) printf '{"status":"ok","version":"%s"}' "$(cat "$TK_ROOT/served_version" 2>/dev/null || echo "$target")" ;;
esac
FAKE
chmod +x "$bin/systemctl" "$bin/curl"

export PATH="$bin:$PATH"
export SYSTEMCTL="$bin/systemctl"
export READY_TIMEOUT=1 READY_INTERVAL=0.2

sha() { printf '%040x' "$1"; }
fresh_root() {
  export TK_ROOT="$work/root-$1"
  rm -rf "$TK_ROOT"
  mkdir -p "$TK_ROOT"
  : >"$TK_ROOT/healthy"
  : >"$TK_ROOT/systemctl.log"
}
release=("$here/release.sh")
# make_release <n>: a release directory as `receive` would leave it
make_release() {
  local s; s="$(sha "$1")"
  mkdir -p "$TK_ROOT/releases/$s/dist" "$TK_ROOT/releases/$s/node_modules"
  echo "// release $1" >"$TK_ROOT/releases/$s/dist/server.js"
  printf '%s' "$s" >"$TK_ROOT/releases/$s/RELEASE"
}
live() { basename "$(readlink "$TK_ROOT/current")"; }
restarts() { grep -c '^restart tk-api$' "$TK_ROOT/systemctl.log" || true; }

# --- receive -----------------------------------------------------------------------------------
echo "# receive"
fresh_root receive
s="$(sha 1)"
mkdir -p "$work/pkg/dist" "$work/pkg/node_modules"
echo x >"$work/pkg/dist/server.js"
printf '%s' "$s" >"$work/pkg/RELEASE"
tar -czf "$work/good.tgz" -C "$work/pkg" dist node_modules RELEASE
check "unpacks a good tarball into releases/<sha>" bash -c '"$1" receive "$2" <"$3"' _ "${release[0]}" "$s" "$work/good.tgz"
check "  and the files are there" test -f "$TK_ROOT/releases/$s/dist/server.js" -a -f "$TK_ROOT/releases/$s/RELEASE"
check_not "rejects a tarball whose RELEASE is a different sha" bash -c '"$1" receive "$2" <"$3"' _ "${release[0]}" "$(sha 2)" "$work/good.tgz"
check_not "  and leaves nothing behind for it" test -e "$TK_ROOT/releases/$(sha 2)"
check_not "rejects a bad release id (path traversal)" bash -c '"$1" receive "../../etc" <"$2"' _ "${release[0]}" "$work/good.tgz"
check_not "rejects a short sha" bash -c '"$1" receive abc123 <"$2"' _ "${release[0]}" "$work/good.tgz"
check "leaves no .tmp- folders" bash -c '! ls -A "$1/releases" | grep -q "^\.tmp-"' _ "$TK_ROOT"

# --- write-env ---------------------------------------------------------------------------------
echo "# write-env"
fresh_root env
s="$(sha 1)"
printf 'DATABASE_URL="postgresql://x"\nAPP_VERSION="%s"\n' "$s" | "${release[0]}" write-env "$s" >/dev/null
check "stages the environment as shared/.env.next" test -s "$TK_ROOT/shared/.env.next"
check "  with mode 600" test "$(stat -c %a "$TK_ROOT/shared/.env.next")" = 600
check "  and does not touch the live .env" test ! -e "$TK_ROOT/shared/.env"
check_not "rejects an environment without DATABASE_URL" bash -c 'printf "APP_VERSION=\"%s\"\n" "$2" | "$1" write-env "$2"' _ "${release[0]}" "$s"
check "  and keeps what was staged" grep -q 'postgresql://x' "$TK_ROOT/shared/.env.next"
out="$(printf 'DATABASE_URL="postgresql://secretvalue"\nAPP_VERSION="%s"\n' "$s" | "${release[0]}" write-env "$s" 2>&1)"
check_not "does not print values" grep -q secretvalue <<<"$out"

# --- activate: first release, update, rollback ------------------------------------------------
echo "# activate"
fresh_root activate
a="$(sha 10)"; b="$(sha 11)"; c="$(sha 12)"
make_release 10; make_release 11; make_release 12
printf '%s\n%s\n' "$a" "$b" >"$TK_ROOT/healthy"

"${release[0]}" activate "$a" >/dev/null 2>&1
check "first release goes live" test "$(live)" = "$a"
check "  with one restart" test "$(restarts)" = 1

"${release[0]}" activate "$b" >/dev/null 2>&1
check "second release switches current" test "$(live)" = "$b"
check "  and the first one is kept" test -d "$TK_ROOT/releases/$a"

# the third release is broken: it must be rolled back to b, with b's environment restored
mkdir -p "$TK_ROOT/shared"
echo 'WHICH=b' >"$TK_ROOT/shared/.env"
echo 'WHICH=c' >"$TK_ROOT/shared/.env.next"
: >"$TK_ROOT/systemctl.log"
"${release[0]}" activate "$c" >/dev/null 2>&1; rc=$?
check "an unhealthy release makes activate fail" test "$rc" -ne 0
check "  and current is back on the previous release" test "$(live)" = "$b"
check "  with a restart for the switch and one for the rollback" test "$(restarts)" = 2
check "  and the previous environment is restored" grep -qx 'WHICH=b' "$TK_ROOT/shared/.env"
check "  and the failed release is deleted" test ! -d "$TK_ROOT/releases/$c"

# a restart that fails outright (e.g. the sudo rule does not match) is rolled back too
make_release 13; d="$(sha 13)"
printf '%s' "$d" >"$TK_ROOT/restart_fails"
check_not "a failing restart makes activate fail" "${release[0]}" activate "$d"
check "  and current is back on the previous release" test "$(live)" = "$b"
rm -f "$TK_ROOT/restart_fails"

# a leftover temporary link from a run that was cut off does not get in the way
mkdir -p "$TK_ROOT/releases/$a"
ln -s "$TK_ROOT/releases/$a" "$TK_ROOT/.current.new"
check "a stale .current.new link is replaced" "${release[0]}" activate "$b"
check "  and current is the requested release" test "$(live)" = "$b"

# a successful activate installs the staged environment, and leaves no backup behind
make_release 14; e="$(sha 14)"; echo "$e" >>"$TK_ROOT/healthy"
echo 'WHICH=e' >"$TK_ROOT/shared/.env.next"
"${release[0]}" activate "$e" >/dev/null 2>&1
check "a good release installs the staged environment" grep -qx 'WHICH=e' "$TK_ROOT/shared/.env"
check "  and removes .env.prev and .env.next" test ! -e "$TK_ROOT/shared/.env.prev" -a ! -e "$TK_ROOT/shared/.env.next"
b="$e"

# a release that does not exist leaves everything alone
: >"$TK_ROOT/systemctl.log"
check_not "activating an unknown release fails" "${release[0]}" activate "$(sha 99)"
check "  without touching current or restarting" test "$(live)" = "$b" -a "$(restarts)" = 0

# the very first deploy failing: nothing to go back to
fresh_root first
make_release 20
check_not "a failing first release fails the job" "${release[0]}" activate "$(sha 20)"

# rolling back when the live release had no .env at all puts "no .env" back
fresh_root noenv
make_release 40; make_release 41
sha 40 >"$TK_ROOT/healthy"
"${release[0]}" activate "$(sha 40)" >/dev/null 2>&1
mkdir -p "$TK_ROOT/shared"; echo 'WHICH=bad' >"$TK_ROOT/shared/.env.next"
check_not "a bad release with a staged env fails" "${release[0]}" activate "$(sha 41)"
check "  and a previously absent .env is absent again" test ! -e "$TK_ROOT/shared/.env"

# an activate that was cut off leaves an unchecked release as `current`; rollback goes to the last good one
fresh_root lastgood
make_release 50; make_release 51; make_release 52
printf '%s\n' "$(sha 50)" >"$TK_ROOT/healthy"
"${release[0]}" activate "$(sha 50)" >/dev/null 2>&1
ln -sfn "$TK_ROOT/releases/$(sha 51)" "$TK_ROOT/current"   # 51 was switched to but never confirmed
check_not "a failing release after a cut-off one fails" "${release[0]}" activate "$(sha 52)"
check "  and rolls back to the last good release, not the unchecked one" test "$(live)" = "$(sha 50)"

# a failed first deploy leaves nothing to go back to, and the next failing deploy must not "roll back" onto it
fresh_root nofirst
make_release 60; make_release 61
check_not "first deploy failing" "${release[0]}" activate "$(sha 60)"
out="$("${release[0]}" activate "$(sha 61)" 2>&1)"
check "  the next failure reports there is no previous release" grep -q 'no previous release' <<<"$out"

# manual rollback switches, checks /ready and records the release as the rollback target
fresh_root manual
make_release 70; make_release 71
printf '%s\n%s\n' "$(sha 70)" "$(sha 71)" >"$TK_ROOT/healthy"
"${release[0]}" activate "$(sha 70)" >/dev/null 2>&1
"${release[0]}" activate "$(sha 71)" >/dev/null 2>&1
check "rollback to an older release" "${release[0]}" rollback "$(sha 70)"
check "  switches current" test "$(live)" = "$(sha 70)"
make_release 72; make_release 73; sha 73 >>"$TK_ROOT/healthy"; echo >>"$TK_ROOT/healthy"
check_not "a deploy that then fails rolls back to the release chosen by hand" "${release[0]}" activate "$(sha 72)"
check "  which is the one rolled back to" test "$(live)" = "$(sha 70)"
check_not "rollback to a release that is not on the server fails" "${release[0]}" rollback "$(sha 99)"

# a stray process answering on the port with another version does not count as the new release
fresh_root stray
make_release 80; make_release 81
printf '%s\n%s\n' "$(sha 80)" "$(sha 81)" >"$TK_ROOT/healthy"
"${release[0]}" activate "$(sha 80)" >/dev/null 2>&1
printf 'DATABASE_URL="postgresql://x"\nAPP_VERSION="%s"\n' "$(sha 81)" | "${release[0]}" write-env "$(sha 81)" >/dev/null
sha 80 >"$TK_ROOT/served_version"
check_not "the wrong version answering /health fails the deploy" "${release[0]}" activate "$(sha 81)"
check "  and rolls back" test "$(live)" = "$(sha 80)"
rm -f "$TK_ROOT/served_version"
make_release 81   # the failed release was deleted by the rollback
printf 'DATABASE_URL="postgresql://x"\nAPP_VERSION="%s"\n' "$(sha 81)" | "${release[0]}" write-env "$(sha 81)" >/dev/null
check "the right version passes" "${release[0]}" activate "$(sha 81)"

# --- prune -------------------------------------------------------------------------------------
echo "# prune"
fresh_root prune
for n in 31 32 33 34 35 36 37 38; do make_release "$n"; sha "$n" >>"$TK_ROOT/healthy"; echo >>"$TK_ROOT/healthy"; done
# older numbers are older directories
i=0
for n in 31 32 33 34 35 36 37 38; do i=$((i + 1)); touch -d "2024-01-0$i" "$TK_ROOT/releases/$(sha "$n")"; done
# an old release is live (e.g. a redeploy of an old sha): it must survive pruning
"${release[0]}" activate "$(sha 31)" >/dev/null 2>&1
left="$(find "$TK_ROOT/releases" -mindepth 1 -maxdepth 1 -type d | wc -l)"
check "keeps 5 releases, counting an old live one as the newest" test "$left" = 5
check "  the live (old) release survives" test -d "$TK_ROOT/releases/$(sha 31)"
check "  the newest releases survive" test -d "$TK_ROOT/releases/$(sha 38)"
check "  the oldest unneeded release is gone" test ! -d "$TK_ROOT/releases/$(sha 32)"
"${release[0]}" activate "$(sha 38)" >/dev/null 2>&1
left="$(find "$TK_ROOT/releases" -mindepth 1 -maxdepth 1 -type d | wc -l)"
check "still 5 once a newer release is live" test "$left" = 5
check "  the release before it is kept for rollback" test -d "$TK_ROOT/releases/$(sha 31)"

# --- build-env ---------------------------------------------------------------------------------
echo "# build-env"
s="$(sha 1)"
env_out="$(env -i PATH="$PATH" DATABASE_URL='postgresql://u:p"w\d@h/db' CORS_ORIGINS='https://a.example' AUTH_COOKIE_SECRET='s3cret' "$here/build-env.sh" "$s")"
check "has the fixed settings" grep -q '^NODE_ENV="production"$' <<<"$env_out"
check "  PORT" grep -q '^PORT="5100"$' <<<"$env_out"
check "  APP_VERSION is the sha" grep -qx "APP_VERSION=\"$s\"" <<<"$env_out"
check "quotes and backslashes are escaped" grep -qF 'DATABASE_URL="postgresql://u:p\"w\\d@h/db"' <<<"$env_out"
check "skips optional secrets that are unset" bash -c '! grep -q GOOGLE_CLIENT_SECRET <<<"$1"' _ "$env_out"
check "includes optional secrets that are set" grep -q '^AUTH_COOKIE_SECRET="s3cret"$' <<<"$env_out"
check_not "requires DATABASE_URL" env -i PATH="$PATH" "$here/build-env.sh" "$s"
check_not "treats an empty DATABASE_URL as missing" env -i PATH="$PATH" DATABASE_URL= "$here/build-env.sh" "$s"
check "a trailing newline in a secret is dropped" grep -qx 'AUTH_COOKIE_SECRET="abc"' <(env -i PATH="$PATH" DATABASE_URL=postgresql://x AUTH_COOKIE_SECRET=$'abc\n' "$here/build-env.sh" "$s")
check_not "rejects a value with a line break" env -i PATH="$PATH" DATABASE_URL=postgresql://x CORS_ORIGINS=$'a\nNODE_ENV=development' "$here/build-env.sh" "$s"
err="$(env -i PATH="$PATH" DATABASE_URL=postgresql://x CORS_ORIGINS=$'leakme\nx' "$here/build-env.sh" "$s" 2>&1 >/dev/null)"
check_not "  and the error does not print the value" grep -q leakme <<<"$err"
check_not "rejects a bad sha" env -i PATH="$PATH" DATABASE_URL=postgresql://x "$here/build-env.sh" "not-a-sha"

echo
if [ "$fails" -eq 0 ]; then echo "all passed"; else echo "$fails failed"; exit 1; fi
