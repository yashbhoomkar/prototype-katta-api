---
title: 'strace: watch a process talk to the kernel'
summary: 'Every file open, network call and sleep is a system call. strace shows them live, so a hung or failing process explains itself.'
is_free: true
published_at: 2026-12-04
---

A process is stuck. It prints nothing, uses no CPU, and its logs say nothing. You can still see exactly what it's doing, by watching its **system calls**.

## System calls

A program can't open a file, send a packet or even sleep on its own. It asks the kernel, through a system call: `openat`, `read`, `write`, `connect`, `poll`. `strace` prints each of those calls, with its arguments and its result.

## Attaching to a running process

```bash
sudo strace -p 2301
```

```text
connect(23, {sa_family=AF_INET, sin_port=htons(5432), sin_addr=inet_addr("10.0.0.12")}, 16) = -1 EINPROGRESS
poll([{fd=23, events=POLLOUT}], 1, 30000
```

Here, the process is trying to connect to a database on port 5432 at 10.0.0.12, and it's waiting up to 30 seconds for an answer. The mystery is solved: the database is unreachable. Press `Ctrl+C` to detach. The process carries on, unharmed.

## Tracing a command from the start

```bash
strace -f -e trace=openat,connect -o trace.txt ./myapp
grep -E 'ENOENT|EACCES' trace.txt | tail
```

- `-f` follows child processes and threads too.
- `-e trace=` limits the output to the calls you care about. `openat` covers files, and `connect` covers network connections.
- `-o` writes to a file instead of the screen.

Failed calls end in `= -1` with an error name. `ENOENT` means the file wasn't found, and `EACCES` means permission was denied. That's how you find the config file a program **really** looks for, as opposed to the one the docs mention.

## A summary instead of a stream

```bash
sudo strace -c -f -p 2301
```

Press `Ctrl+C` after a few seconds, and you get a table of which calls were made most and took longest.

## Use it with care

`strace` slows the traced process down a lot. On a busy production service, attach briefly, filter with `-e`, and detach.

## Try it

```bash
strace -e trace=openat ls / 2>&1 | tail -5
strace -e trace=openat cat /nope 2>&1 | tail -3
strace -c ls / > /dev/null
```

The second command shows the failing `openat` that `cat` turns into its error message.

> [!TIP]
> When a process hangs or fails silently, `strace -p <pid>` shows what it's waiting for. Filter with `-e`, and look for `= -1` errors.
