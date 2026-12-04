---
title: "The disk is full, but du can't find why"
summary: 'A file deleted while a process still has it open keeps using space. lsof finds it, and a restart or truncate frees it.'
is_free: true
published_at: 2026-12-04
---

`df` says the disk is 100% full. You run `du` across the whole disk, and the folders add up to half that. The missing space isn't a measuring error. It's held by a file that no longer has a name.

## How it happens

You learned that a file's data is freed only when its last name is gone **and** no process has it open. So when someone deletes a 20 GB log with `rm` while the app is still writing to it, the name disappears, but the data stays on disk for as long as the app keeps the file open.

`du` adds up names it can see in folders, so it can't count the file. `df` asks the file system how many blocks are used, so it can.

## Finding it

```bash
sudo lsof +L1
```

```text
COMMAND  PID   USER   FD   TYPE SIZE/OFF     NLINK NODE NAME
node    2301 deploy    1w   REG 21474836480      0 1311 /var/log/app/app.log (deleted)
```

`+L1` lists open files with fewer than one name, meaning deleted ones. Here, the app's descriptor 1 still points at a deleted 20 GB log.

## Freeing the space

There are two ways:

- **Restart the process.** When it exits, the descriptor closes and the kernel frees the data. `sudo systemctl restart myapp`.
- **Truncate it through `/proc`**, if you can't restart now. That empties the file while the process keeps writing:

```bash
sudo truncate -s 0 /proc/2301/fd/1
```

## Not doing it again

Never `rm` a log that a service is still writing. Empty it with `truncate -s 0`, or rotate logs properly with `logrotate`. It either renames the file and signals the service to reopen its log, or, with `copytruncate`, copies the file and empties the original for apps that can't reopen it.

## Try it

```bash
(while true; do echo "log line"; sleep 0.1; done) > /tmp/grow.log &
sleep 2; ls -l /tmp/grow.log
rm /tmp/grow.log
sudo lsof +L1 | grep grow
kill $!
```

After the `rm`, the file has no name, yet `lsof` still shows it held, and still being written. Killing the job frees the space.

> [!TIP]
> When `df` and `du` disagree, run `lsof +L1`. Deleted files stay on disk until the process holding them closes them or restarts.
