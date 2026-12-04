---
title: 'Reading ls -la, column by column'
summary: "One line of ls -la tells you a file's type, permissions, owner, size and age. Here's how to read it at a glance."
is_free: true
published_at: 2026-12-04
---

`ls` lists names. `ls -la` lists everything you need to debug a file problem, if you know how to read it.

## The command

```bash
ls -la /srv/app
```

```text
total 20
drwxr-xr-x 3 deploy deploy   4096 Dec  4 09:12 .
drwxr-xr-x 3 root   root     4096 Nov 30 18:40 ..
-rw-r--r-- 1 deploy deploy    220 Dec  4 09:12 .env
lrwxrwxrwx 1 deploy deploy     19 Dec  4 09:12 current -> releases/2026-12-04
-rwxr-xr-x 1 deploy deploy   1832 Dec  3 21:05 deploy.sh
drwxr-xr-x 3 deploy www-data 4096 Dec  4 09:10 releases
```

`-l` gives the long format. `-a` shows hidden files, which are files whose names start with a dot, like `.env`. Add `-h` to see sizes as `4.0K` instead of `4096`.

## Left to right

1. **Type and permissions**, like `-rwxr-xr-x`. The first character is the type: `-` for a file, `d` for a directory, `l` for a link. The other nine are permissions, covered in the permissions module.
2. **Link count**: how many names point to this file.
3. **Owner**: the user who owns it.
4. **Group**: the group that owns it.
5. **Size** in bytes. For a directory, this is the size of the listing, not of its contents.
6. **Last modified**: date and time.
7. **Name**. For a link, `->` shows where it points.

## Reading it like an engineer

`deploy.sh` is executable, because it has an `x`. `.env` is readable by everyone, because the last three characters include an `r`, which is a problem if it holds secrets. `current` is a link to a release folder. That's a common way to switch releases in one step.

## Try it

```bash
ls -la ~
ls -lah /var/log
ls -lt /var/log | head -5
```

`-t` sorts by time, newest first. It's the quickest way to see which log is being written right now.

> [!TIP]
> In `ls -la`, read the first character for the type, then owner and group, then size and time. Most "why can't it read this file" answers are on that one line.
