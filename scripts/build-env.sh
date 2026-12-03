#!/usr/bin/env bash
# Prints the API's production environment file (KEY="value" lines, the format systemd's
# EnvironmentFile reads) on stdout. deploy.yml redirects it into a private file and sends that to
# the server on stdin; it is never put on a command line.
#
# Usage: build-env.sh <sha>
# Values come from the environment variables of the same name. DATABASE_URL is required; the
# other optional ones are skipped when empty or unset. Nothing but the file is printed, and an
# error names the variable, never its value.
set -euo pipefail

sha="${1:-}"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "error: usage: build-env.sh <40-character git sha>" >&2; exit 1; }

# Inside double quotes systemd treats backslash and double quote specially and expands nothing else.
quote() {
  local v="$1"
  v="${v//\\/\\\\}"
  v="${v//\"/\\\"}"
  printf '"%s"' "$v"
}

emit() {
  printf '%s=%s\n' "$1" "$(quote "$2")"
}

out="NODE_ENV=\"production\"
PORT=\"5100\"
"
out+="$(emit APP_VERSION "$sha")
"

for name in DATABASE_URL CORS_ORIGINS GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET AUTH_COOKIE_SECRET FEEDBACK_SALT API_PUBLIC_URL; do
  value="${!name:-}"
  if [ -z "$value" ]; then
    if [ "$name" = DATABASE_URL ]; then
      echo "error: DATABASE_URL is missing (add the repository secret)" >&2
      exit 1
    fi
    continue
  fi
  # A trailing line break is a copy-paste slip in the secret, so drop it; one inside is refused.
  while [[ "$value" == *$'\n' || "$value" == *$'\r' ]]; do value="${value%?}"; done
  [ -n "$value" ] || continue
  # A line break would start a new line in the file, so it could inject another setting.
  case "$value" in
    *$'\n'* | *$'\r'*) echo "error: $name contains a line break" >&2; exit 1 ;;
  esac
  out+="$(emit "$name" "$value")
"
done

printf '%s' "$out"
