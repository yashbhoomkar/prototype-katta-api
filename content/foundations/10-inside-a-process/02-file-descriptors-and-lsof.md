---
title: 'Open files and lsof: what a process is holding'
summary: 'Files, sockets and pipes are all open file descriptors. lsof and /proc/<pid>/fd show them, and explain "too many open files".'
is_free: true
published_at: 2026-12-04
---

To Linux, nearly everything a process uses is a file: log files, network connections, pipes, even the terminal. Each one it has open is a **file descriptor**, a small number like 0, 1, 2 or 37. Listing them shows what a process is really doing.

## Straight from /proc

```bash
sudo ls -l /proc/2301/fd
```

```text
lr-x------ 1 deploy deploy 64 Dec  4 10:01 0 -> /dev/null
l-wx------ 1 deploy deploy 64 Dec  4 10:01 1 -> socket:[48211]
lrwx------ 1 deploy deploy 64 Dec  4 10:01 21 -> /srv/app/data/uploads.db
lrwx------ 1 deploy deploy 64 Dec  4 10:01 37 -> socket:[50113]
```

Each entry is one descriptor, and the link shows what it points to.

## lsof: the friendly view

```bash
sudo lsof -p 2301
sudo lsof /var/log/app/app.log
sudo lsof -i :5432
```

- `-p` lists everything one process has open, with types and paths.
- Given a file, `lsof` shows **who** has it open. That's useful before you delete or move it.
- `-i :5432` shows the processes using port 5432, here PostgreSQL connections.

## "Too many open files"

Every process has a limit on open descriptors, often 1024 by default. A server that opens a connection or file for each request, and forgets to close it, leaks descriptors until it hits the limit. Then new connections fail with `EMFILE: too many open files`.

Compare the count with the limit:

```bash
sudo ls /proc/2301/fd | wc -l
grep 'open files' /proc/2301/limits
```

If the count climbs steadily and never falls, it's a leak, so fix the code. If the app genuinely needs more, raise the limit in its unit file:

```ini
LimitNOFILE=65536
```

## Try it

```bash
ls -l /proc/$$/fd
exec 5> /tmp/held.txt
ls -l /proc/$$/fd
lsof /tmp/held.txt
exec 5>&-
```

Your shell opens descriptor 5 on a file, `lsof` shows it held, and the last line closes it.

> [!TIP]
> Open files, sockets and pipes are file descriptors. `lsof -p` lists them, `lsof <file>` shows who holds a file, and a steadily rising count means a leak.
