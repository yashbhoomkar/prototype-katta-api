---
title: 'Exit codes: how a command says it worked'
summary: 'Every command ends with a number. Zero means success, anything else means failure, and scripts and pipelines are built on it.'
is_free: true
published_at: 2026-12-04
---

A command can print a lot of text, or nothing at all. Neither tells you for sure whether it worked. The real answer is a number it returns when it finishes.

## Zero means success

Every program ends with an **exit code** from 0 to 255. Zero means it succeeded. Anything else means it failed, and the number often says how. The shell keeps the last one in `$?`:

```bash
ls /etc > /dev/null
echo $?
ls /nope
echo $?
```

```text
0
ls: cannot access '/nope': No such file or directory
2
```

Read `$?` immediately. The next command overwrites it, even `echo`.

## Chaining on success or failure

Two operators use the exit code directly:

```bash
mkdir -p /srv/app && cd /srv/app
grep -q ERROR app.log || echo "no errors"
```

`&&` runs the second command only if the first one succeeded. `||` runs it only if the first one failed. That's how one-liners avoid running a deploy step after the build broke.

## Commands that answer yes or no

Some commands exist mainly for their exit code. `grep -q` prints nothing, and its exit code says whether it found a match. `test`, written as `[ ... ]`, checks a condition:

```bash
[ -f /etc/nginx/nginx.conf ] && echo "nginx is configured"
```

Monitoring checks, CI steps and systemd all work the same way. They don't read the output. They look at the exit code.

## Try it

```bash
true;  echo $?
false; echo $?
grep -q root /etc/passwd && echo found
curl -sf https://example.com/nope > /dev/null || echo "request failed: $?"
```

> [!TIP]
> Output is for people; the exit code is for programs. Zero is success, everything else is a failure worth checking.
