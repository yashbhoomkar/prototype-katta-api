#!/usr/bin/env bash
# Nightly backup, used by .github/workflows/backup-database.yml.
#
# 1. Dumps the app's schemas (public, plus drizzle's migration log) from SOURCE_DATABASE_URL
#    into the file named by $1.
# 2. Restores that file into RESTORE_DATABASE_URL, an empty scratch database, to prove the backup
#    can actually be restored.
# 3. Checks that every table came back, and prints table and row counts.
#
# Connection strings are never printed: errors show a short reason only.
set -euo pipefail

out="${1:?usage: backup-database.sh <output-file>}"
: "${SOURCE_DATABASE_URL:?SOURCE_DATABASE_URL is not set}"
: "${RESTORE_DATABASE_URL:?RESTORE_DATABASE_URL is not set}"

errlog="$(mktemp)"
trap 'rm -f "$errlog"' EXIT

# Explains a failed pg_dump/pg_restore/psql without echoing its output (which can name the host or user).
explain() {
  local step="$1"
  if grep -q 'server version' "$errlog"; then
    echo "::error::$step failed: the client is older than the server. Install a newer postgresql-client."
  elif grep -qi 'password authentication failed' "$errlog"; then
    echo "::error::$step failed: the password was rejected. Update the DATABASE_URL secret."
  elif grep -qiE 'timeout|could not connect|connection refused|could not translate host' "$errlog"; then
    echo "::error::$step failed: could not reach the database."
  else
    echo "::error::$step failed (details hidden so no part of a connection string is printed)."
  fi
  exit 1
}

# Counts tables in the app schemas (system schemas excluded).
table_count() {
  psql "$1" -v ON_ERROR_STOP=1 -tAc \
    "select count(*) from information_schema.tables where table_schema in ('public','drizzle') and table_type = 'BASE TABLE'"
}

echo "Dumping…"
pg_dump --dbname="$SOURCE_DATABASE_URL" --format=custom --compress=9 --no-owner --no-privileges \
  --schema=public --schema=drizzle --file="$out" 2>"$errlog" || explain "Dump"
# Tables in the dump itself (not a second query, which could see a migration that ran meanwhile).
source_tables="$(pg_restore --list "$out" | grep -cE ' TABLE (public|drizzle) ' || true)"

echo "Restoring into a scratch database to prove the backup works…"
pg_restore --dbname="$RESTORE_DATABASE_URL" --clean --if-exists --no-owner --no-privileges --exit-on-error "$out" 2>"$errlog" ||
  explain "Restore"
restored_tables="$(table_count "$RESTORE_DATABASE_URL" 2>"$errlog")" || explain "Counting restored tables"

if [ "$source_tables" != "$restored_tables" ]; then
  echo "::error::The restore is incomplete: $source_tables tables in the dump, $restored_tables restored."
  exit 1
fi

echo "Backup OK: $(du -h "$out" | cut -f1), $restored_tables tables restored."
# Row counts per table, from the restored copy.
psql "$RESTORE_DATABASE_URL" -v ON_ERROR_STOP=1 -tA -F ' ' 2>"$errlog" <<'SQL' || explain "Counting rows"
select format('  %s.%s: %s rows', table_schema, table_name,
  (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I.%I', table_schema, table_name), false, true, '')))[1]::text)
from information_schema.tables
where table_schema in ('public','drizzle') and table_type = 'BASE TABLE'
order by 1;
SQL
