---
title: 'scp and rsync: copying files between machines'
summary: 'scp for a quick one-off copy, rsync for folders, resumable transfers and deploys that only send what changed.'
is_free: true
published_at: 2026-12-04
---

You need a log file from the server on your laptop, or a build folder from your laptop on the server. Both tools below copy over SSH, so if `ssh server` works, they work too.

## scp: quick copies

```bash
scp api:/var/log/app/app.log .
scp backup.sql api:/tmp/
scp -r dist/ api:/srv/app/releases/v42
```

The syntax is `scp <from> <to>`, and a remote path is `host:path`. `-r` copies folders. It's simple, but it always copies everything, from the beginning.

## rsync: only what changed

```bash
rsync -avz dist/ api:/srv/app/releases/v42/
```

`rsync` compares both sides first and sends only the files, and the parts of files, that differ. Run it twice, and the second run sends almost nothing.

The flags you'll use every time:

- `-a` (archive): recurse into folders, and keep permissions, times and links.
- `-v`: list what's being copied.
- `-z`: compress the data in transit.
- `-P`: show progress, and keep partial files so a dropped transfer can resume.
- `-n`: a dry run, which shows what **would** change.

## The trailing slash

`rsync -a dist/ server:app/` copies the **contents** of `dist` into `app`. Without the slash, `rsync -a dist server:app/` creates `app/dist`. It's the most common rsync surprise, so check with `-n` first.

## Mirroring with --delete

```bash
rsync -avn --delete dist/ api:/srv/app/current/
rsync -av --delete dist/ api:/srv/app/current/
```

`--delete` removes files on the destination that no longer exist in the source, so it becomes an exact copy. Always run it with `-n` first: pointed at the wrong folder, it deletes everything that isn't in the source.

## Try it

```bash
mkdir -p /tmp/src && seq 1000 > /tmp/src/a.txt
rsync -av /tmp/src/ /tmp/dst/
rsync -av /tmp/src/ /tmp/dst/
echo more >> /tmp/src/a.txt
rsync -avn /tmp/src/ /tmp/dst/
```

The second run copies nothing. After the change, the dry run shows only `a.txt`. `rsync` works the same between folders on one machine.

> [!TIP]
> `scp` for one-off copies, `rsync -avz` for folders and deploys. Mind the trailing slash, and run `-n` before any `--delete`.
