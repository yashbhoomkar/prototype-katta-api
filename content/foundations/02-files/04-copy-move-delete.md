---
title: 'Copy, move, delete: cp, mv and rm, safely'
summary: 'There is no recycle bin. How to copy and move without overwriting, and delete without regret.'
is_free: true
published_at: 2026-12-04
---

On a server, `rm` doesn't move anything to a trash folder. The file is gone. A small set of habits keeps you from finding that out the hard way.

## Copying: cp

```bash
cp nginx.conf nginx.conf.bak
cp -r releases/v41 releases/v42
cp -a /srv/app /srv/app-backup
```

`-r` copies a folder and everything in it. `-a` (archive) does the same and also keeps permissions, owners and times, which is usually what you want for a backup.

## Moving and renaming: mv

`mv` both moves and renames. On the same disk it's instant, because only the name changes:

```bash
mv app.log app.log.1
mv build/ /srv/app/releases/
```

Both `cp` and `mv` silently overwrite a file that already exists at the destination. Add `-i` to be asked first, or `-n` to never overwrite.

## Deleting: rm

```bash
rm old.log
rm -r releases/v12
```

`-r` deletes a folder and everything inside it. `-f` stops it from asking questions. Together, `rm -rf` does exactly what you typed, with no confirmation and no undo.

## Habits that save you

- **Run `ls` with the same arguments first.** If `ls releases/v1*` shows what you expect, then `rm -r releases/v1*` will remove only that.
- **Guard variables.** `rm -rf "$DIR"/*` with an empty `$DIR` becomes `rm -rf /*`, which deletes the whole system. In scripts, write `"${DIR:?}"/*`, which stops with an error if the variable is empty.
- **Copy before you edit** config files: `cp file file.bak`.

## Try it

```bash
mkdir -p /tmp/play && cd /tmp/play
touch a.txt b.txt
cp -i a.txt b.txt
mv a.txt c.txt && ls
ls *.txt
rm -i *.txt
```

`-i` asks before each overwrite and each delete. Answer `n` and see that nothing changed.

> [!TIP]
> There's no undo. List with `ls` before you `rm`, use `-i` when unsure, and never let an empty variable reach `rm -rf`.
