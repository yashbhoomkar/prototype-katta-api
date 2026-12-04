---
title: 'Reading rwx: the nine permission letters'
summary: 'Three letters for the owner, three for the group, three for everyone else. Read them right and most permission errors explain themselves.'
is_free: true
published_at: 2026-12-04
---

`-rw-r-----` looks like noise. It's actually three small sentences: what the owner can do, what the group can do, and what everyone else can do.

## The layout

```bash
ls -l /srv/app/.env
```

```text
-rw-r----- 1 deploy www-data 220 Dec  4 09:12 .env
```

Skip the first character, which is the file type. The next nine split into three groups of three:

- `rw-`: the **owner**, `deploy`, can read and write.
- `r--`: the **group**, `www-data`, can read.
- `---`: **others**, everyone else, can do nothing.

## What r, w and x mean

On a file:

- `r` means you can read its contents.
- `w` means you can change its contents.
- `x` means you can run it as a program.

On a directory, the meanings shift:

- `r` means you can list the names inside.
- `w` means you can create, delete and rename entries inside. Deleting a file depends on `w` on its **folder**, not on the file.
- `x` means you can enter it and reach anything inside it.

## How the kernel decides

The kernel checks one set of letters only. If you're the owner, it uses the owner's letters. If not, but you're in the file's group, it uses the group's letters. Otherwise it uses the last three. It doesn't fall through: an owner with `---` is refused, even if "others" have `rwx`.

## The hidden trap: every folder on the path

To read `/srv/app/.env`, you need `x` on `/`, on `/srv`, and on `/srv/app`, plus `r` on the file itself. A missing `x` on any parent folder gives "Permission denied", even when the file looks fine. `namei` shows the whole chain:

```bash
namei -l /srv/app/.env
```

## Try it

```bash
ls -l /etc/passwd /etc/shadow
ls -ld /tmp /root
namei -l /var/log/syslog
```

`/tmp` ends in `t`, the sticky bit: anyone may create files there, but only the owner may delete them.

> [!TIP]
> Owner, group, others: the kernel picks one set and checks it. For "Permission denied", check every folder on the path, not just the file.
