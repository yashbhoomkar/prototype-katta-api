---
title: 'Zombies and orphans: when parents and children fall out'
summary: 'A zombie is a finished process whose parent never collected its exit code. An orphan is a running process whose parent died first.'
is_free: true
published_at: 2026-12-04
---

`top` says `3 zombie`, and it sounds alarming. Zombies are usually harmless, and they always point at a bug in the **parent** process, not in themselves.

## How a process ends

When a process exits, it doesn't vanish at once. The kernel keeps a tiny record of it, with its PID and exit code, until its parent asks for the result. That request is called **reaping**, done with the `wait` system call. Once the parent has the exit code, the record is removed.

## Zombies

A **zombie** is a process that has finished, but whose parent hasn't reaped it yet. It uses no CPU and no memory, only an entry in the process table. You'll see it with state `Z` and `<defunct>` after its name:

```bash
ps -eo pid,ppid,stat,cmd | awk '$3 ~ /Z/'
```

You can't kill a zombie: it's already dead. The fix is its parent. Restart the parent, or kill it, and the zombies are cleaned up. A handful is harmless. Thousands of them can fill the process table, and then no new process can start.

## Orphans

An **orphan** is the opposite: a running process whose parent exited first. The kernel gives it a new parent, normally PID 1, which reaps it when it eventually exits. That's how `nohup` jobs live on after your shell is gone.

## Why it matters in containers

In a Docker container, your app is often PID 1. If it starts child processes and never waits for them, nothing reaps them, and zombies pile up. That's why many images run a tiny init process first, such as `tini` or Docker's `--init` flag.

## Try it

```bash
bash -c 'sleep 1 & exec sleep 60' &
sleep 2
ps -o pid,ppid,stat,cmd --ppid $!
```

The outer process replaces itself with `sleep 60` and never reaps its child, so the finished `sleep 1` shows as `Z`. It disappears when the 60 seconds are up.

> [!TIP]
> A zombie is a finished child its parent never collected. Fix or restart the parent; you can't kill something that has already exited.
