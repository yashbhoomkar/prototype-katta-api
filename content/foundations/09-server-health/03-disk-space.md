---
title: 'Disk space: df finds the full disk, du finds what filled it'
summary: 'A full disk stops databases, logs and deploys. df shows which disk is full; du walks down to the folder responsible.'
is_free: true
published_at: 2026-12-04
---

A full disk breaks things in strange ways: the database refuses writes, logs stop, deploys fail halfway, and SSH logins hang. Two commands find the cause.

## df: which disk is full?

```bash
df -h
```

```text
Filesystem      Size  Used Avail Use% Mounted on
/dev/vda1        40G   38G  1.9G  96% /
/dev/vdb1       100G   12G   83G  13% /data
```

`-h` prints sizes as G and M. Read the `Use%` and `Mounted on` columns. Here, the root disk `/` is 96% full.

## du: what filled it?

`du` adds up the size of folders. Start at the top of the full disk and walk down:

```bash
sudo du -xh --max-depth=1 / 2>/dev/null | sort -h | tail
sudo du -xh --max-depth=1 /var 2>/dev/null | sort -h | tail
sudo du -xh --max-depth=1 /var/log 2>/dev/null | sort -h | tail
```

`-x` stays on one disk, so a mounted `/data` doesn't confuse the totals. `sort -h` understands sizes like `2.1G`, so the biggest folder ends up at the bottom. Repeat one level deeper each time, until you reach the culprit.

## The usual suspects

- `/var/log`: logs that are never rotated, or a debug log left on.
- `/var/lib/docker`: old images and stopped containers. `docker system df` shows the breakdown.
- The journal: `journalctl --disk-usage`.
- Old releases or backups that are never cleaned up.
- Core dumps and forgotten `.tar.gz` files in home folders.

## Free the space safely

Don't `rm` a log file that a service is writing to. The space isn't freed while the file is still open. That's the subject of a later lesson. Empty it instead, so the service keeps its handle:

```bash
sudo truncate -s 0 /var/log/app/debug.log
```

## Out of inodes

Sometimes `df -h` shows free space, yet writes still fail with "No space left on device". The disk has run out of **inodes**, the slots that each file needs, usually because of millions of tiny files:

```bash
df -i
```

## Try it

```bash
df -h
df -i /
sudo du -xh --max-depth=1 /var 2>/dev/null | sort -h | tail -5
```

> [!TIP]
> `df -h` to find the full disk, `du -xh --max-depth=1 | sort -h` to walk down to the cause. Check `df -i` when space looks free but writes fail.
