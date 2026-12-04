---
title: 'Disk speed: when the disk is the bottleneck'
summary: 'High I/O wait, processes in state D and a busy disk in iostat. How to tell the server is slow because of storage, not CPU.'
is_free: true
published_at: 2026-12-04
---

The CPU is mostly idle, memory is fine, but everything is slow. Requests time out and even `ls` hesitates. The usual suspect is the disk.

## The first sign: I/O wait

In `top`, look at `wa` in the `%Cpu` line. It's the share of time the CPUs sat idle, waiting for disk reads or writes to finish. A few percent is normal. Twenty or more means processes are queuing for the disk.

`vmstat` shows the same thing over time:

```bash
vmstat 2 5
```

```text
procs -----------memory---------- ---swap-- -----io---- -system-- -------cpu-------
 r  b   swpd   free   buff  cache   si   so    bi    bo   in   cs us sy id wa st
 1  6      0 180432  21004 1712000    0    0   120 48200  910 1820  4  3 41 52  0
```

`b` is the number of processes blocked on I/O, and `wa` is the I/O wait. Here, six processes are blocked, and the CPU spends half its time waiting. `bo` (blocks written out) is high, so something is writing heavily.

## Which disk, how busy?

`iostat` comes in the `sysstat` package:

```bash
iostat -xz 2
```

For each disk, read `%util` (how busy it is, where near 100% means saturated), `await` (milliseconds each request takes, including queuing), and `r/s` and `w/s` (reads and writes per second). A rising `await` on one disk points straight at it.

## Which process?

```bash
sudo iotop -o
ps -eo pid,stat,cmd | awk '$2 ~ /D/'
```

`iotop` lists the processes doing the most I/O right now. The second line lists processes in state `D`, waiting on the disk inside the kernel. Those are the ones stuck.

## Common causes

- a backup or `tar` job running during peak hours
- a database doing a full table scan, or a missing index
- heavy swapping, when memory runs short
- a cloud disk that has used up its burst credits, so it falls back to a much slower base speed

## Try it

```bash
vmstat 1 5
dd if=/dev/zero of=/var/tmp/big bs=1M count=64 conv=fdatasync &
vmstat 1 5
wait; rm /var/tmp/big
```

While `dd` writes 64 MB and flushes it to disk, watch `bo` and `wa` climb in the second `vmstat`.

> [!TIP]
> Idle CPU with high `wa` means the disk is the bottleneck. `iostat -x` names the disk, `iotop` names the process.
