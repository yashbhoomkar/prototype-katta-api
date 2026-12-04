---
title: 'Redirection: >, >>, 2>, 2>&1 and /dev/null'
summary: 'Send output to files, append instead of overwrite, capture errors, merge both streams, or throw output away.'
is_free: true
published_at: 2026-12-04
---

Redirection decides where a command's streams go before it starts. A handful of symbols covers almost every real use.

## Output to a file

```bash
date > deploy.log
echo "build ok" >> deploy.log
```

`>` writes stdout to a file and **replaces** what was there. `>>` **appends** to the end. Mixing them up is the classic way to wipe a log you meant to add to.

## Errors to a file

```bash
make build 2> build-errors.txt
```

`2>` redirects stream 2, stderr. Normal output still reaches the screen.

## Both streams together

```bash
./deploy.sh > deploy.log 2>&1
```

Read it left to right. First, stdout goes to `deploy.log`. Then `2>&1` says "send stream 2 wherever stream 1 is going now". So both end up in the file. The order matters: `2>&1 > deploy.log` sends errors to the screen, because at that moment stream 1 still pointed there. Bash also has a shortcut for the correct form: `&> deploy.log`.

## Throwing output away

`/dev/null` is a special file that discards everything written to it:

```bash
curl -s https://example.com > /dev/null
find / -name '*.pem' 2>/dev/null
```

The second line hides the flood of "Permission denied" messages, so only the results remain. Be careful hiding errors in scripts, though: you might hide the one that mattered.

## Input from a file

```bash
mysql app < schema.sql
```

`<` feeds a file into stdin, as if you'd typed it.

## Try it

```bash
echo first > /tmp/r.txt
echo second >> /tmp/r.txt
ls /nope /tmp/r.txt > /tmp/both.txt 2>&1
cat /tmp/r.txt /tmp/both.txt
```

Then try `ls /nope /tmp/r.txt 2>&1 > /tmp/both.txt` and see the error land on screen instead.

> [!TIP]
> `>` replaces, `>>` appends, `2>` captures errors, and `> file 2>&1` captures everything. Order matters.
