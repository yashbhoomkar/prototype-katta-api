---
title: 'Load average: is the machine keeping up?'
summary: 'Three numbers from uptime tell you whether work is queuing. Read them against the number of CPU cores.'
is_free: true
published_at: 2026-12-04
---

"The server is slow." The first number worth checking takes one command and one second.

## The command

```bash
uptime
```

```text
 10:42:01 up 4 days,  3:10,  2 users,  load average: 3.91, 2.10, 1.05
```

The three numbers are averages over the last 1, 5 and 15 minutes. You'll also find them at the top of `top`, and in `/proc/loadavg`.

## What load means

Load counts the processes that are **running** on a CPU or **waiting** for one. On Linux, it also counts processes waiting on the disk. A load of 2.0 means that, on average, two processes wanted to run.

So the number only makes sense next to your core count:

```bash
nproc
```

On a 4-core machine, a load of 4 means every core is busy and nothing is waiting. A load of 8 means work is queuing, and every request takes longer. A load of 0.5 means the machine is mostly idle.

## Reading the trend

The three numbers together tell a story:

- `3.91, 2.10, 1.05`: the 1-minute value is highest, so load is **rising**. Something just started.
- `0.80, 2.50, 3.90`: it's **falling**. The spike is over.
- `4.0, 4.0, 4.0`: steady, and that's simply how busy this machine is.

## High load, but the CPU is idle?

Because Linux counts disk waits as load, a machine can show a load of 10 with idle CPUs. If `top` shows a high `wa` (I/O wait), the disk is the bottleneck, not the processor. The disk lesson in this module covers that case.

## Try it

```bash
uptime
nproc
cat /proc/loadavg
yes > /dev/null & a=$!; yes > /dev/null & b=$!; sleep 60; uptime; kill $a $b
```

The last line runs two busy loops for a minute, and you'll see the 1-minute average climb towards 2.

> [!TIP]
> Compare load with `nproc`. Above the core count means work is queuing. The 1, 5 and 15-minute values show which way it's going.
