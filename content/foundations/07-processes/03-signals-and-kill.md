---
title: 'Signals and kill: stop a process politely, then firmly'
summary: 'kill sends a signal, not a death sentence. TERM asks a process to clean up and exit; KILL stops it instantly, with no cleanup.'
is_free: true
published_at: 2026-12-04
---

Despite its name, `kill` doesn't kill anything by itself. It sends a **signal**, a small message from the kernel. What happens next depends on the signal and on the program.

## The signals you'll use

- **SIGTERM** (15) asks the process to finish up and exit. It's the default for `kill`. A well-written server stops taking new requests, finishes the ones in flight, closes its database connections and exits.
- **SIGINT** (2) is what `Ctrl+C` sends. It means "interrupt", and most programs treat it like TERM.
- **SIGKILL** (9) can't be caught or ignored. The kernel removes the process at once. There's no cleanup: half-written files stay half-written, and temporary files and locks stay behind.
- **SIGHUP** (1) originally meant the terminal hung up. Many daemons, like nginx, treat it as "reload your config".

## Sending them

```bash
kill 2301
kill -TERM 2301
kill -HUP $(pgrep -o nginx)
pkill -f 'node /srv/app/server.js'
```

`pkill -f` matches the full command line, so you don't have to look up the PID. Check what it matches first, with `pgrep -af` and the same pattern.

## The right order

1. Send TERM, and give the process a few seconds to clean up.
2. Check whether it has gone: `ps -p 2301`.
3. Only if it's still there, send KILL: `kill -9 2301`.

Going straight to `kill -9` is a habit worth breaking. It's how databases lose recent writes and how apps leave stale lock files that stop them starting again.

## When kill -9 doesn't work

A process in state `D` is waiting on the disk or a network mount inside the kernel. It won't respond even to KILL until that wait ends. The fix is the disk or mount, not more signals.

## Try it

```bash
sleep 300 &
kill -l | head -3
kill $!
jobs
bash -c 'trap "echo got TERM; exit" TERM; kill -TERM $$'
```

The last line starts a child shell that catches TERM, prints a message, and exits cleanly. Your own shell is untouched.

> [!TIP]
> TERM first, so the program can clean up. KILL only if it ignores you. A process stuck in state D needs its disk fixed, not a stronger signal.
