#!/usr/bin/env bash
# Server-side release steps for the API. deploy.yml copies this file to
# /opt/tk-api/shared/release.sh on the server and calls it over SSH, one subcommand at a time:
#
#   receive <sha>    read a .tgz of the release from stdin and unpack it into releases/<sha>
#   write-env <sha>  read the environment file from stdin and stage it as shared/.env.next (mode 600)
#   activate <sha>   install the staged environment and point `current` at releases/<sha> together,
#                    restart, wait for /ready; on failure go back to the previous release and its
#                    environment, restart, and exit 1. On success keep the newest 5.
#   rollback <sha>   by hand: switch to an older release still on the server, restart, check /ready
#
# The deploy does not run database migrations: the Migrate database workflow does that when
# migrations reach main.
#
# Settings (environment variables; the defaults are the real server, tests override them):
#   TK_ROOT=/opt/tk-api   READY_URL=http://127.0.0.1:5100/ready   HEALTH_URL=.../health
#   READY_TIMEOUT=60 (seconds)
#   READY_INTERVAL=2      KEEP=5      SYSTEMCTL="sudo -n systemctl"
# Never prints the environment file or any value from it.
set -euo pipefail

ROOT="${TK_ROOT:-/opt/tk-api}"
READY_URL="${READY_URL:-http://127.0.0.1:5100/ready}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:5100/health}"
READY_TIMEOUT="${READY_TIMEOUT:-60}"
READY_INTERVAL="${READY_INTERVAL:-2}"
KEEP="${KEEP:-5}"
UNIT="tk-api"
read -r -a SYSTEMCTL_CMD <<<"${SYSTEMCTL:-sudo -n systemctl}"

RELEASES="$ROOT/releases"
SHARED="$ROOT/shared"
CURRENT="$ROOT/current"
ENV_FILE="$SHARED/.env"
LAST_GOOD="$ROOT/last-good"
ENV_NEXT="$SHARED/.env.next"
ENV_PREV="$SHARED/.env.prev"

# Messages must never end a deploy half done: if the SSH session is gone, writing to it fails.
log() {
  echo "$@" >&2 || true
}

die() {
  echo "error: $*" >&2
  exit 1
}

check_sha() {
  [[ "${1:-}" =~ ^[0-9a-f]{40}$ ]] || die "the release id must be a 40-character lowercase git SHA"
}

# The release that `current` points at now, or nothing.
current_release() {
  [ -L "$CURRENT" ] && basename "$(readlink "$CURRENT")" || true
}

# Atomic: build the new link beside the old one, then rename it over `current`.
switch_to() {
  local sha="$1"
  rm -f "$ROOT/.current.new" # left over if an earlier run was cut off between these two lines
  ln -s "$RELEASES/$sha" "$ROOT/.current.new"
  mv -T "$ROOT/.current.new" "$CURRENT"
}

# Moves the staged environment file into place, keeping the old one as .env.prev.
install_env() {
  [ -f "$ENV_NEXT" ] || return 0
  if [ -f "$ENV_FILE" ] && [ ! -f "$ENV_PREV" ]; then
    # Through a temporary file, so a failed copy never leaves a truncated .env.prev behind.
    if ! { cp -p "$ENV_FILE" "$ENV_PREV.tmp" && mv -f "$ENV_PREV.tmp" "$ENV_PREV"; }; then
      rm -f "$ENV_PREV.tmp"
      return 1
    fi
  fi
  mv -f "$ENV_NEXT" "$ENV_FILE"
}

restart() {
  "${SYSTEMCTL_CMD[@]}" restart "$UNIT"
}

# Polls /ready until it answers 200 or READY_TIMEOUT seconds have passed. With an argument, the
# /health endpoint must also report that version (APP_VERSION is the commit sha), so a stray
# process holding the port, or a restart that did nothing, cannot pass for the new release.
wait_ready() {
  local want="${1:-}" deadline=$((SECONDS + READY_TIMEOUT)) body
  while true; do
    if curl -fsS --max-time 3 -o /dev/null "$READY_URL" 2>/dev/null; then
      if [ -z "$want" ]; then return 0; fi
      body="$(curl -fsS --max-time 3 "$HEALTH_URL" 2>/dev/null || true)"
      if [[ "$body" == *"\"version\":\"$want\""* ]]; then return 0; fi
    fi
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep "$READY_INTERVAL"
  done
}

# Deletes all but the newest $KEEP releases (by activation time). The release that is live and
# the one before it are never deleted.
prune() {
  local protect=("$@") keep_n=0 name p skip
  while read -r name; do
    skip=0
    for p in "${protect[@]}"; do [ "$name" = "$p" ] && skip=1; done
    keep_n=$((keep_n + 1))
    if [ "$keep_n" -gt "$KEEP" ] && [ "$skip" -eq 0 ]; then
      echo "removing old release ${name:0:12}"
      rm -rf -- "${RELEASES:?}/$name"
    fi
  done < <(find "$RELEASES" -mindepth 1 -maxdepth 1 -type d -regextype posix-extended -regex '.*/[0-9a-f]{40}' \
    -printf '%T@ %f\n' | sort -rn | cut -d' ' -f2)
}

# Temporary path cleaned up on exit. Global, because the EXIT trap runs after the function returns.
TMP_PATH=""
trap 'if [ -n "$TMP_PATH" ]; then rm -rf "$TMP_PATH"; fi' EXIT

cmd_receive() {
  local sha="${1:-}" tmp
  check_sha "$sha"
  mkdir -p "$RELEASES"
  find "$RELEASES" -mindepth 1 -maxdepth 1 -name '.tmp-*' -mmin +60 -exec rm -rf {} + 2>/dev/null || true
  tmp="$(mktemp -d "$RELEASES/.tmp-XXXXXX")"
  TMP_PATH="$tmp"
  tar -xzf - -C "$tmp" --no-same-owner
  [ "$(cat "$tmp/RELEASE" 2>/dev/null)" = "$sha" ] || die "the tarball's RELEASE file does not match $sha"
  [ -f "$tmp/dist/server.js" ] || die "the tarball has no dist/server.js"
  [ -d "$tmp/node_modules" ] || die "the tarball has no node_modules"
  chmod 755 "$tmp"
  # Re-sending the release that is live: its files are the same build, so leave them alone.
  # The same goes for the last confirmed release, which is the rollback target.
  if { [ "$(current_release)" = "$sha" ] || [ "$(cat "$LAST_GOOD" 2>/dev/null || true)" = "$sha" ]; } && [ -d "$RELEASES/$sha" ]; then
    echo "release ${sha:0:12} is already live or is the rollback target; keeping its files"
    return 0
  fi
  rm -rf -- "${RELEASES:?}/$sha"
  mv -T "$tmp" "$RELEASES/$sha"
  echo "unpacked release ${sha:0:12}"
}

cmd_write_env() {
  local sha="${1:-}" tmp
  check_sha "$sha"
  mkdir -p "$SHARED"
  umask 077
  tmp="$(mktemp "$SHARED/.env.XXXXXX")"
  TMP_PATH="$tmp"
  cat >"$tmp"
  grep -q '^DATABASE_URL=.' "$tmp" || die "the environment is missing DATABASE_URL"
  grep -q "^APP_VERSION=\"$sha\"\$" "$tmp" || die "the environment's APP_VERSION is not $sha"
  chmod 600 "$tmp"
  # Staged only: the live .env changes in activate, in the same step as the release.
  mv -f "$tmp" "$ENV_NEXT"
  echo "environment file staged (mode 600)"
}

# One activate or rollback at a time: they both move `current` and restart the service.
take_lock() {
  mkdir -p "$ROOT"
  exec 9>"$ROOT/.lock"
  flock -n 9 || die "another activate or rollback is running on this server"
}

cmd_activate() {
  local sha="${1:-}" prev
  check_sha "$sha"
  # If the SSH session drops or the run is cancelled while we wait, still finish: a dead
  # connection must not leave an unchecked release live without its rollback.
  trap '' HUP PIPE
  take_lock
  [ -f "$RELEASES/$sha/dist/server.js" ] || die "release ${sha:0:12} is not on the server"
  # The rollback target is the last release that answered /ready, not merely whatever `current`
  # points at: an earlier activate that was cut off, or a first deploy that failed, may have left
  # an unchecked release there. With no confirmed release there is nothing to go back to.
  prev="$(cat "$LAST_GOOD" 2>/dev/null || true)"
  if [[ ! "$prev" =~ ^[0-9a-f]{40}$ ]] || [ ! -d "$RELEASES/$prev" ]; then prev=""; fi

  # The new environment and the new release go live together. The old environment is kept in
  # .env.prev until the new release answers, so a rollback can put it back. A .env.prev that is
  # already there comes from an activate that was cut off; it is the last known-good one, so it
  # is not overwritten.
  env_staged=0
  had_env=0
  if [ -f "$ENV_NEXT" ]; then env_staged=1; fi
  if [ -f "$ENV_FILE" ]; then had_env=1; fi
  # A step that fails (an unusable folder, a sudo rule that does not match, a release that never
  # becomes ready) is rolled back the same way.
  # With a new environment the app reports this release's sha as its version, so require it.
  expect=""
  if [ "$env_staged" -eq 1 ]; then expect="$sha"; fi
  if install_env && switch_to "$sha" && restart && wait_ready "$expect"; then
    rm -f "$ENV_PREV"
    printf '%s' "$sha" >"$LAST_GOOD"
    log "release ${sha:0:12} is live: /ready answered"
    # Housekeeping must never change the result: the release is live either way.
    touch "$RELEASES/$sha" || log "warning: could not update the release's timestamp"
    prune "$sha" "$prev" || log "warning: cleaning up old releases failed; they stay until the next deploy"
    return 0
  fi

  log "release ${sha:0:12} did not install, restart and become ready within ${READY_TIMEOUT}s"
  if [ -z "$prev" ] || [ ! -d "$RELEASES/$prev" ]; then
    die "there is no previous release to go back to; $UNIT is left on ${sha:0:12}. Check: sudo systemctl --no-pager status $UNIT"
  fi
  switch_to "$prev" || die "could not switch back to ${prev:0:12}; $UNIT is still on ${sha:0:12}"
  # The old release ran with the old environment, so put that back too (through a temporary
  # file, so a half-written copy can never replace the live one).
  if [ "$env_staged" -eq 1 ]; then
    if [ -f "$ENV_PREV" ]; then
      if cp -p "$ENV_PREV" "$ENV_FILE.restore" && mv -f "$ENV_FILE.restore" "$ENV_FILE"; then
        rm -f "$ENV_PREV" # used up: a later hand edit of .env must not be overwritten by it
      else
        log "warning: could not restore the previous environment file"
      fi
    elif [ "$had_env" -eq 0 ]; then
      rm -f "$ENV_FILE"
    fi
  fi
  # The failed release is not a rollback target and must not take a slot from a good one.
  if [ "$sha" != "$prev" ]; then rm -rf -- "${RELEASES:?}/$sha"; fi
  if restart && wait_ready; then
    log "rolled back to ${prev:0:12}, which is ready"
  else
    log "rolled back to ${prev:0:12}, but /ready still does not answer. Check: sudo systemctl --no-pager status $UNIT"
  fi
  exit 1
}

# For the owner, by hand: go back to an older release that is still on the server.
cmd_rollback() {
  local sha="${1:-}"
  check_sha "$sha"
  [ -f "$RELEASES/$sha/dist/server.js" ] || die "release ${sha:0:12} is not on the server (only the newest $KEEP are kept)"
  take_lock
  switch_to "$sha"
  restart || die "could not restart $UNIT; current now points at ${sha:0:12} but it was not confirmed. Check: sudo systemctl --no-pager status $UNIT"
  wait_ready || die "switched to ${sha:0:12}, but /ready does not answer. Check: sudo systemctl --no-pager status $UNIT"
  printf '%s' "$sha" >"$LAST_GOOD"
  touch "$RELEASES/$sha"
  echo "release ${sha:0:12} is live: /ready answered. The environment file was not changed."
}

case "${1:-}" in
  receive) cmd_receive "${2:-}" ;;
  write-env) cmd_write_env "${2:-}" ;;
  activate) cmd_activate "${2:-}" ;;
  rollback) cmd_rollback "${2:-}" ;;
  *) die "usage: release.sh receive|write-env|activate|rollback <sha>" ;;
esac
