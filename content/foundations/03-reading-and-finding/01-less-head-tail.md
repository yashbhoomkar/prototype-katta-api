---
title: 'Reading a file: cat, less, head and tail'
summary: 'cat for short files, less for long ones, head and tail for the ends. Never open a 2 GB log in an editor again.'
is_free: true
published_at: 2026-12-04
---

A log file on a busy server can be several gigabytes. Open it in an editor and you may freeze your session. Four small commands let you read any file, of any size, safely.

## cat: print it all

```bash
cat /etc/hostname
```

`cat` dumps the whole file to the screen. That's perfect for short config files and useless for long logs, which just scroll past.

## less: page through it

```bash
less /var/log/syslog
```

`less` shows one screen at a time and reads only what it needs, so it opens huge files instantly. The keys worth knowing:

- `Space` and `b` move a page forward and back.
- `g` jumps to the start, `G` to the end.
- `/timeout` searches forward for "timeout", and `n` finds the next match.
- `q` quits.

Add `-S` to stop long lines wrapping, which makes wide logs much easier to read.

## head and tail: just the ends

```bash
head -n 20 access.log
tail -n 50 error.log
```

`head` shows the first lines (10 by default), and `tail` shows the last. In a log, the newest lines are at the bottom, so `tail` is what you'll reach for first.

## Compressed old logs

Rotated logs are often gzipped: `syslog.2.gz`. Read them without unpacking:

```bash
zless /var/log/syslog.2.gz
zcat /var/log/syslog.2.gz | tail -n 20
```

## Try it

```bash
wc -l /var/log/syslog
head -n 3 /var/log/syslog
tail -n 3 /var/log/syslog
less +G /var/log/syslog
```

`less +G` opens the file already at the end. Press `?` and type a word to search backwards from there.

> [!TIP]
> `less` for reading, `tail` for the latest lines, `head` for the start. Keep editors for files you mean to change.
