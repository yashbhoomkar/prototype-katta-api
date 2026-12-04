---
title: 'Putting it together: a backup script'
summary: 'Dump a database, pack the uploads with tar, keep a week of backups and copy them off the server, in one safe script.'
is_free: true
published_at: 2026-12-04
---

This lesson combines the whole course into one real script: a nightly backup that dumps the database, packs the uploads, keeps seven days of copies, and sends them to a second machine.

## The script

`/opt/scripts/backup.sh`:

```bash
#!/usr/bin/env bash
set -Eeuo pipefail
trap 'echo "backup failed at line $LINENO" >&2' ERR

BACKUP_DIR=/var/backups/app
KEEP_DAYS=7
REMOTE_HOST=backup
REMOTE_DIR=/srv/backups/app
stamp=$(date +%Y-%m-%d_%H%M)

log() { echo "$(date '+%F %T') $*"; }

main() {
  mkdir -p "$BACKUP_DIR"

  log "dumping database"
  pg_dump --format=custom app > "$BACKUP_DIR/db_$stamp.dump.part"
  mv "$BACKUP_DIR/db_$stamp.dump.part" "$BACKUP_DIR/db_$stamp.dump"

  log "packing uploads"
  tar -czf "$BACKUP_DIR/uploads_$stamp.tar.gz.part" -C /srv/app shared/uploads
  mv "$BACKUP_DIR/uploads_$stamp.tar.gz.part" "$BACKUP_DIR/uploads_$stamp.tar.gz"

  log "removing backups older than $KEEP_DAYS days"
  find "$BACKUP_DIR" -type f -mtime +"$KEEP_DAYS" -delete

  log "copying off the server"
  rsync -az --exclude '*.part' "$BACKUP_DIR"/ "$REMOTE_HOST:$REMOTE_DIR/"
  ssh "$REMOTE_HOST" "find $REMOTE_DIR -type f -mtime +$KEEP_DAYS -delete"

  log "done: $(du -sh "$BACKUP_DIR" | cut -f1) on disk"
}

main "$@"
```

## The pieces, and where you learned them

- `set -Eeuo pipefail` and the `ERR` trap: any failed step stops the script, and says where it failed. The extra `-E` makes the trap fire inside functions too, and every step here runs inside `main`.
- Each file is written under a `.part` name and renamed only when it's complete, so a dump that fails halfway never looks like a good backup, and `rsync` skips any `.part` file left behind. `mv` on the same disk is instant, so the rename can't be interrupted halfway.
- `tar -czf` creates (`c`) a gzipped (`z`) archive file (`f`). `-C /srv/app` changes folder first, so the archive holds `shared/uploads`, not the full path. Unpack with `tar -xzf file -C /restore/here`, and list the contents without unpacking using `tar -tzf`.
- `find -mtime +7 -delete` rotates old backups, here and on the second machine. `find` counts whole days, so `+7` removes files more than seven full days old, which keeps about eight nights of copies. Run it without `-delete` the first time.
- `rsync -az` sends only new files to the second machine, over SSH, using a `backup` host from `~/.ssh/config`. It doesn't use `--delete`: if the local folder were ever emptied by mistake, the remote copies would survive. A backup that lives only on the same server is lost with the server.
- `log` and `main` are functions, so each step reads as one line.

## Running it every night

The script runs as `deploy`, so create its folder once, owned by that user, and make sure `deploy` has a database role that `pg_dump` can use:

```bash
sudo install -d -o deploy -g deploy /var/backups/app
```

Then use the timer from the services module: a `backup.service` with `ExecStart=/opt/scripts/backup.sh`, and a `backup.timer` with `OnCalendar=*-*-* 02:30:00`. `journalctl -u backup` then shows every run, with its log lines.

## The step most people skip

A backup you've never restored is a hope, not a backup. Once a month, restore the newest dump into a scratch database, and check that the data is there.

## Try it

```bash
mkdir -p /tmp/site/shared/uploads && echo img > /tmp/site/shared/uploads/a.png
tar -czf /tmp/up.tar.gz -C /tmp/site shared/uploads
tar -tzf /tmp/up.tar.gz
mkdir -p /tmp/restore && tar -xzf /tmp/up.tar.gz -C /tmp/restore && ls -R /tmp/restore
```

> [!TIP]
> Strict mode, one function per step, rotation with `find`, an off-server copy with `rsync`, a timer to run it, and a restore test to trust it.
