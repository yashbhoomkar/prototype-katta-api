---
title: 'What a process is: PIDs, parents and ps'
summary: 'A process is a running program with an ID, a parent, a user and its own memory. ps shows you all of them.'
is_free: true
published_at: 2026-12-04
---

A program is a file on disk. A **process** is that program running: loaded into memory, with an ID, an owner and a parent. Your web server, your shell and the `ls` you just ran are all processes.

## Every process has

- a **PID**, its process ID, a number unique while it runs
- a **PPID**, the ID of the parent process that started it
- a **user** it runs as, which decides what it may touch
- its own memory, open files, environment and working directory

Processes form a tree. PID 1, usually `systemd`, starts the services. The SSH server starts your shell, and your shell starts each command you type.

## ps: a snapshot

```bash
ps aux | head -5
```

```text
USER   PID %CPU %MEM    VSZ   RSS TTY  STAT START   TIME COMMAND
root     1  0.0  0.3 167744 12904 ?    Ss   Nov30   0:09 /sbin/init
root   812  0.0  0.2  15432  9012 ?    Ss   Nov30   0:00 sshd: /usr/sbin/sshd
deploy 2301 12.4 8.1 1203400 331200 ? Ssl  09:12  4:31 node /srv/app/server.js
```

`RSS` is the memory the process actually uses, in KB. `STAT` is its state: `S` means sleeping, `R` running, `D` waiting on disk, and `Z` a zombie.

## Finding a specific process

```bash
pgrep -a node
ps -ef --forest | less
ps -o pid,ppid,user,%cpu,%mem,cmd -p 2301
```

`pgrep -a` finds processes by name and prints their full command. `--forest` draws the parent and child tree, which shows you which master process started which worker.

## Sorting by what matters

```bash
ps aux --sort=-%mem | head -5
ps aux --sort=-%cpu | head -5
```

That's the top five by memory, then the top five by CPU. Often that's all you need.

## Try it

```bash
echo $$
ps -o pid,ppid,cmd -p $$
sleep 100 &
ps -o pid,ppid,cmd --ppid $$
```

The `sleep` shows your shell's PID as its parent.

> [!TIP]
> A process is a running program with a PID, a parent and a user. `ps aux --sort=-%cpu` and `pgrep -a` find the one you need.
