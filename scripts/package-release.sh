#!/usr/bin/env bash
# Builds the release tarball on the runner (used by deploy.yml; run `npm run build` first).
#
# Usage: package-release.sh <sha> <output.tgz>
# The tarball holds dist/, node_modules/ (production dependencies only, installed into a clean
# folder), package.json, migrations/ (for reference only) and a RELEASE file with the SHA.
set -euo pipefail

sha="${1:-}"
out="${2:-}"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "error: usage: package-release.sh <40-character git sha> <output.tgz>" >&2; exit 1; }
[ -n "$out" ] || { echo "error: usage: package-release.sh <40-character git sha> <output.tgz>" >&2; exit 1; }
[ -f dist/server.js ] || { echo "error: dist/server.js is missing; run npm run build first" >&2; exit 1; }

out="$(realpath -m "$out")"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT

cp -r dist migrations package.json package-lock.json "$stage/"
# Production dependencies only, in the clean folder, so nothing from the dev install leaks in.
# --ignore-scripts: the API has no install-time build steps, so none are run on the way out.
(cd "$stage" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error)
rm -f "$stage/package-lock.json"
# --ignore-scripts is only safe while no production dependency needs a build step.
node -e '
  const fs = require("fs"), path = require("path");
  const bad = [];
  const walk = (dir) => {
    for (const n of fs.readdirSync(dir)) {
      if (n.startsWith(".")) continue;
      const d = path.join(dir, n);
      if (n.startsWith("@")) { walk(d); continue; }
      const f = path.join(d, "package.json");
      if (!fs.existsSync(f)) continue;
      if (fs.existsSync(path.join(d, "node_modules"))) walk(path.join(d, "node_modules"));
      const s = JSON.parse(fs.readFileSync(f, "utf8")).scripts || {};
      if (s.install || s.preinstall || s.postinstall || fs.existsSync(path.join(d, "binding.gyp"))) bad.push(path.relative(process.argv[1] + "/node_modules", d));
    }
  };
  walk(process.argv[1] + "/node_modules");
  if (bad.length) { console.error("error: these production dependencies need an install step, which the release skips: " + bad.join(", ")); process.exit(1); }
' "$stage"
printf '%s' "$sha" >"$stage/RELEASE"

tar -czf "$out" -C "$stage" dist node_modules package.json migrations RELEASE
echo "built $(basename "$out"): $(du -h "$out" | cut -f1)"
