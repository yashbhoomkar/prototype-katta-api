---
title: 'The OOM killer: why your app vanished'
summary: 'When memory runs out, the kernel kills a process to save the machine. dmesg and the journal show who was killed, and why.'
is_free: true
published_at: 2026-12-04
---

Your app restarted at 03:12. There's no error in its log, no stack trace, nothing. It was simply gone. That's the signature of the **out-of-memory killer**.

## What it is

When the machine runs out of memory, and swap is full or missing, the kernel has two choices: freeze, or free memory by force. It picks a process, usually the one using the most memory, and kills it with SIGKILL. That process gets no chance to log anything, which is why the app's own log is silent.

## Finding the evidence

The kernel logs every OOM kill:

```bash
sudo dmesg -T | grep -i -E 'out of memory|oom-kill|killed process'
journalctl -k -b | grep -i oom
```

```text
[Fri Dec  4 03:12:44 2026] Out of memory: Killed process 2301 (node) total-vm:4210000kB, anon-rss:3100000kB
```

It tells you which process died, at what time, and how much memory it held. `-T` turns the kernel's timestamps into normal dates.

For systemd services, `systemctl status myapp` may also show `status=9/KILL` and `oom-kill` in its recent history.

## Why it happened

- **A leak**: the app grows slowly until it hits the limit. Graph its RSS over a day and you'll see a staircase.
- **A spike**: one request loads a huge file or query result into memory.
- **Too much on one box**: the app, the database and a cache, each sized as if it were alone.
- **A runtime limit**: Node.js, the JVM and others have their own heap limits, which must fit inside the machine's memory.

## Containing it

You can cap a service's memory, so the kernel kills it before it takes the whole machine down. Add this to the `[Service]` section of its unit file:

```ini
MemoryMax=1G
```

Together with `Restart=on-failure`, a leaking service is killed and restarted on its own, instead of starving SSH and the database.

## Try it

```bash
sudo dmesg -T | grep -i oom | tail
journalctl -k --since "7 days ago" | grep -ci "killed process"
cat /proc/$(pgrep -o sshd)/oom_score
```

Each process has an `oom_score`. The higher it is, the more likely it is to be chosen.

> [!TIP]
> An app that vanished without a log line was probably OOM-killed. Check `dmesg -T | grep -i oom`, then fix the leak or cap it with `MemoryMax`.
