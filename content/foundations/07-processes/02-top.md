---
title: 'top: a live view of the whole machine'
summary: "Read top's header for the machine's health, and its list to find the process using the CPU or memory right now."
is_free: true
published_at: 2026-12-04
---

`ps` is a photo. `top` is a live video. When a server feels slow, it's the first screen worth opening.

## The header: the machine

```bash
top
```

```text
top - 10:42:01 up 4 days,  2 users,  load average: 3.91, 2.10, 1.05
Tasks: 142 total,   2 running, 140 sleeping,   0 stopped,   0 zombie
%Cpu(s): 92.1 us,  3.0 sy,  0.0 ni,  4.2 id,  0.6 wa,  0.0 hi,  0.1 si
MiB Mem :   3911.6 total,    212.4 free,   2804.8 used,    894.4 buff/cache
MiB Swap:      0.0 total,      0.0 free,      0.0 used.    866.1 avail Mem
```

- **load average**: the average number of processes running or waiting, over the last 1, 5 and 15 minutes. On a 2-CPU machine, a load near 4 means work is queuing up. Here it's rising fast.
- **%Cpu**: `us` is your programs, `sy` is the kernel, `id` is idle, and `wa` is time spent waiting for the disk. High `wa` means the disk is the bottleneck, not the CPU.
- **avail Mem**: how much memory is really available. Ignore "free". Linux uses spare memory as cache and gives it back when asked.

## The list: the processes

The list is sorted by CPU by default. Keys that help:

- `P` sorts by CPU, `M` sorts by memory.
- `1` shows each CPU core separately.
- `c` shows full command lines.
- `k` kills a process, after asking for its PID.
- `q` quits.

A process at 100% is using one full core. On a 4-core machine, the total can reach 400%.

## htop

If `htop` is installed, it shows the same information with colours, scrolling and a process tree (`F5`). Many teams install it on every server.

## Try it

```bash
top -b -n 1 | head -15
nproc
yes > /dev/null &
top
```

`nproc` tells you how many CPU cores you have. In `top`, find `yes` at the top, burning a full core. Press `q`, then stop it with `kill $!`, which means the last process you started in the background.

> [!TIP]
> Read top's header first: load against the number of cores, `wa` for disk waits, and available memory. Then press P or M to find the culprit.
