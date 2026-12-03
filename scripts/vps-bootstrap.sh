#!/usr/bin/env bash
# One-time setup of the VPS for the new API. The owner reads this, then runs it by hand as root:
#
#   sudo bash scripts/vps-bootstrap.sh
#
# Run it from a checkout (or a copy of the scripts/ and deploy/ folders). Safe to run again:
# it only rewrites a file when the content differs.
#
# It installs three files from deploy/ (systemd unit, sudoers rule, nginx site), creates the
# /opt/tk-api folders owned by the deploy user, and enables (does not start) the unit.
# It never touches the old API: the `tech-katta-api` unit and the tech-api.katta.cc site.
#
# TLS is left to you, because Cloudflare is in front and there are two good ways: a Cloudflare
# origin certificate, or certbot. The nginx site expects /etc/tech-katta/tls/origin.pem and
# origin.key. Until a certificate is in place `nginx -t` fails, and this script leaves the site
# disabled and tells you; add the certificate and run the script again.
set -euo pipefail

DEPLOY_USER="deploy"
ROOT="/opt/tk-api"
DEPLOY_DIR="${DEPLOY_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/deploy}"
SITE_AVAILABLE="/etc/nginx/sites-available/api-v2.katta.cc"
SITE_ENABLED="/etc/nginx/sites-enabled/api-v2.katta.cc"

say() { echo "==> $*"; }
die() { echo "error: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root: sudo bash scripts/vps-bootstrap.sh"
for f in tk-api.service sudoers-tk-api nginx-api-v2.conf; do
  [ -f "$DEPLOY_DIR/$f" ] || die "$DEPLOY_DIR/$f not found (set DEPLOY_DIR to the deploy/ folder)"
done
id "$DEPLOY_USER" >/dev/null 2>&1 || die "the $DEPLOY_USER user does not exist"
node_major=0
if [ -x /usr/bin/node ]; then node_major="$(/usr/bin/node --version | sed -E 's/^v([0-9]+).*/\1/')"; fi
[[ "$node_major" =~ ^[0-9]+$ ]] && [ "$node_major" -ge 22 ] || die "/usr/bin/node must be Node 22 or newer (the unit runs it); install Node 22 first"
for c in curl nginx visudo systemctl; do command -v "$c" >/dev/null || die "$c is not installed"; done
[ -x /usr/bin/systemctl ] || die "/usr/bin/systemctl not found (the sudoers rule names that path)"

# install_if_changed <source> <destination> <mode>
install_if_changed() {
  if [ -f "$2" ] && cmp -s "$1" "$2"; then
    echo "    $2 is up to date"
  else
    install -m "$3" -o root -g root "$1" "$2"
    echo "    wrote $2"
    CHANGED=1
  fi
}

say "Folders under $ROOT"
install -d -m 755 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$ROOT" "$ROOT/releases"
install -d -m 750 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$ROOT/shared"

say "sudo rule for $DEPLOY_USER (restart, status and is-active of tk-api only)"
visudo -cf "$DEPLOY_DIR/sudoers-tk-api" >/dev/null || die "deploy/sudoers-tk-api did not pass visudo"
install_if_changed "$DEPLOY_DIR/sudoers-tk-api" /etc/sudoers.d/tk-api 0440

say "systemd unit tk-api"
CHANGED=0
install_if_changed "$DEPLOY_DIR/tk-api.service" /etc/systemd/system/tk-api.service 0644
if [ "$CHANGED" -eq 1 ]; then systemctl daemon-reload; fi
systemctl enable tk-api >/dev/null || die "could not enable tk-api (check: systemd-analyze verify /etc/systemd/system/tk-api.service)"
echo "    enabled (it starts with the first deploy)"

say "nginx site api-v2.katta.cc"
# Keep the old site file so a configuration that fails nginx -t can be taken back out.
backup="$(mktemp)"
trap 'rm -f "$backup"' EXIT
had_file=0
if [ -f "$SITE_AVAILABLE" ]; then had_file=1; cp -p "$SITE_AVAILABLE" "$backup"; fi
had_link=0
link_target=""
if [ -L "$SITE_ENABLED" ]; then had_link=1; link_target="$(readlink "$SITE_ENABLED")"; elif [ -e "$SITE_ENABLED" ]; then die "$SITE_ENABLED exists and is not a link; move it away first"; fi
install_if_changed "$DEPLOY_DIR/nginx-api-v2.conf" "$SITE_AVAILABLE" 0644
ln -sfn "$SITE_AVAILABLE" "$SITE_ENABLED"
if nginx_out="$(nginx -t 2>&1)"; then
  if systemctl reload nginx; then
    echo "    nginx configuration is valid and reloaded"
  else
    echo "    the site is installed and valid, but nginx could not be reloaded (is it running? sudo systemctl status nginx)." >&2
    exit 3
  fi
else
  # Put nginx's files back exactly as they were, so nothing already running can break.
  if [ "$had_file" -eq 1 ]; then install -m 0644 -o root -g root "$backup" "$SITE_AVAILABLE"; else rm -f "$SITE_AVAILABLE"; fi
  if [ "$had_link" -eq 0 ]; then rm -f "$SITE_ENABLED"; else ln -sfn "$link_target" "$SITE_ENABLED"; fi
  echo "    nginx -t failed, so the site is NOT enabled (or is back as it was) and nginx was not reloaded." >&2
  echo "    nginx says:" >&2
  echo "      ${nginx_out//$'\n'/$'\n'      }" >&2
  echo "    A missing TLS certificate is the usual cause (docs/deploy.md). Fix it and run this script again." >&2
  exit 2
fi

say "Done. Next: run the Deploy workflow from GitHub Actions (docs/deploy.md)."
