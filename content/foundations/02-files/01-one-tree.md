---
title: 'One tree: absolute and relative paths'
summary: 'Linux has a single tree starting at /. Every path either starts from the root or from where you are standing.'
is_free: true
published_at: 2026-12-04
---

Windows has drives: C:, D:, E:. Linux has none. Every file on the machine, every disk, even a USB stick, hangs off one tree that starts at `/`, called the root.

## Where am I?

Your shell always has a current folder, the **working directory**:

```bash
pwd
```

```text
/home/deploy
```

`cd` moves you. `cd` with nothing after it takes you home. `cd -` jumps back to the folder you were in before.

## Absolute paths

A path that starts with `/` is **absolute**. It's read from the root, so it means the same thing wherever you are:

```bash
cat /etc/hostname
cd /var/log
```

## Relative paths

A path without the leading `/` is **relative** to where you're standing. Two short names help:

- `.` is the current folder.
- `..` is the folder above it.

```bash
cd /var/log
ls ..
cat ./syslog
cd ../lib
pwd
```

```text
/var/lib
```

`~` is a shortcut for your home folder, so `~/app` usually means `/home/deploy/app`.

## Which one to use

At the prompt, relative paths save typing. In scripts, cron jobs and service files, prefer absolute paths. Those run from a working directory you didn't choose: cron starts jobs in the user's home folder, and systemd starts services in `/` unless told otherwise. So `./deploy.sh` may point somewhere you didn't expect.

## Try it

```bash
cd /var/log
pwd
cd ..
pwd
cd ~
pwd
cd -
```

Each `pwd` shows where the previous `cd` took you. The last line takes you back to `/var`.

> [!TIP]
> A path starting with `/` is read from the root; anything else is read from where you are. Scripts should use absolute paths.
