---
title: 'Memory: why "free" is nearly zero and that''s fine'
summary: 'Linux uses spare memory as disk cache. Read the available column, not free, and watch swap.'
is_free: true
published_at: 2026-12-04
---

You run `free` on a healthy server and see almost no free memory. That's not a leak. It's Linux doing its job.

## The command

```bash
free -h
```

```text
               total        used        free      shared  buff/cache   available
Mem:           3.8Gi       1.9Gi       180Mi        12Mi       1.7Gi       1.6Gi
Swap:          1.0Gi        20Mi       1.0Gi
```

## The columns that matter

- **used**: memory held by programs.
- **buff/cache**: file contents Linux has kept in memory, so the next read doesn't touch the disk. This memory is handed back the moment a program needs it.
- **free**: memory doing nothing at all. On a busy machine this is small, and that's good. Unused memory is wasted memory.
- **available**: the real answer to "how much more can my programs use?" It's free memory plus the cache that can be reclaimed.

So this server has 1.6 GB to spare, not 180 MB. Base alerts on **available**, never on **free**.

## Who is using it

```bash
ps aux --sort=-rss | head -6
```

The `RSS` column is each process's resident memory, in KB. It's the quickest way to find the process that keeps growing.

## Swap

Swap is disk space used as overflow memory. A little swap in use is normal: the kernel moves pages that are never touched out of the way. Swap that's busy, though, means trouble, because disk is thousands of times slower than memory. Watch it moving:

```bash
vmstat 2 5
```

The `si` and `so` columns are swap-in and swap-out per second. If they stay above zero, the machine is short of memory, and everything slows down.

## When memory runs out

If available memory and swap both reach zero, the kernel picks a process and kills it to free space. That's the out-of-memory killer, the last lesson in this module.

## Try it

```bash
free -h
grep -E 'MemTotal|MemAvailable|Cached' /proc/meminfo
ps aux --sort=-rss | awk 'NR <= 6 {print $6 / 1024 " MB", $11}'
vmstat 1 5
```

> [!TIP]
> Ignore "free"; read "available". Find the biggest users with `ps --sort=-rss`, and treat steady swap-in and swap-out as a warning.
