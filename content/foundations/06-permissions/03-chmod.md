---
title: 'chmod: changing permissions, in octal and in letters'
summary: "Why 644, 755 and 600 are the numbers you'll type most, and how to add a single permission without touching the rest."
is_free: true
published_at: 2026-12-04
---

You just wrote a deploy script, and running it gives "Permission denied". Or you're told to make a secret readable only by its owner. Both are a single `chmod`.

## Letters: change one thing

```bash
chmod +x deploy.sh
chmod g+w shared.log
chmod o-r .env
```

Pick who (`u` for the owner, `g` for the group, `o` for others, `a` for all), then `+` to add or `-` to remove, then the letters. Everything you don't mention stays as it was.

## Numbers: set everything at once

Each letter has a value: `r` is 4, `w` is 2 and `x` is 1. Add them up for each of the three groups:

- `7` is `rwx` (4+2+1).
- `6` is `rw-` (4+2).
- `5` is `r-x` (4+1).
- `4` is `r--`.
- `0` is `---`.

So three digits describe the whole file:

```bash
chmod 644 index.html
chmod 755 deploy.sh
chmod 600 ~/.ssh/id_ed25519
chmod 640 .env
```

## The numbers worth knowing

- `644` for normal files: everyone can read, the owner can write.
- `755` for scripts and folders: everyone can run or enter, the owner can write.
- `600` for secrets and private keys: the owner only. SSH refuses to use a private key that others can read.
- `640` for app config with secrets, where a service's group needs to read it.

Be wary of `777`. It lets every user on the machine change the file, and it's almost never the right fix.

## Folders, recursively

`chmod -R 755` sets folders and files the same, which leaves every file executable. Set them separately instead:

```bash
find /srv/app -type d -exec chmod 755 {} +
find /srv/app -type f -exec chmod 644 {} +
```

## Why new files get 644

New files start from a default set by `umask`. For root and most services it's `022`, which removes write access for the group and others, so a new file is `644` and a new folder `755`. On Ubuntu and Debian, normal users often have `002` instead, because each user has a private group of their own, so their new files come out `664`.

## Try it

```bash
echo 'echo hi' > /tmp/t.sh
/tmp/t.sh
chmod +x /tmp/t.sh && /tmp/t.sh
chmod 600 /tmp/t.sh && ls -l /tmp/t.sh
umask
```

> [!TIP]
> 644 for files, 755 for scripts and folders, 600 for secrets. Use letters like `+x` to change one thing; never reach for 777.
