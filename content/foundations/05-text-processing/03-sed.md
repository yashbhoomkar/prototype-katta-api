---
title: 'sed: find and replace without opening an editor'
summary: 'sed edits text as it streams past: replace words, delete lines, or change a config file in place, safely.'
is_free: true
published_at: 2026-12-04
---

You need to change one value in a config file on twenty servers, or strip noise from a log before you read it. `sed`, the stream editor, does that from the command line, without opening a file in an editor.

## Replace

```bash
echo "env=staging" | sed 's/staging/production/'
```

```text
env=production
```

`s/old/new/` replaces the first match on each line. Add `g` to replace every match: `s/old/new/g`. The pattern is a regular expression, so `s/[0-9]\+/N/g` replaces every number with `N`.

## Delete lines and print ranges

```bash
sed '/healthcheck/d' access.log
sed -n '100,120p' app.log
```

The first prints the log with health-check lines removed. The second prints only lines 100 to 120. `-n` turns off the normal printing, and `p` prints just the lines you asked for.

## Editing a file in place

By default, `sed` writes to the screen and leaves the file alone. `-i` changes the file itself:

```bash
sed -i.bak 's/^worker_processes .*/worker_processes 4;/' /etc/nginx/nginx.conf
```

The `.bak` keeps the original as `nginx.conf.bak`. That's your undo, so keep it, at least until the change is proven. Run the command without `-i` first and read the output, then add `-i` when it's right.

## Paths in patterns

When the text contains slashes, pick a different separator so you don't have to escape them:

```bash
sed 's|/var/www/old|/srv/app/current|g' site.conf
```

## Try it

```bash
printf 'host=a\nport=80\nport=81\n' > /tmp/c.conf
sed 's/port=80/port=8080/' /tmp/c.conf
sed -i.bak 's/^port=.*/port=9000/' /tmp/c.conf
cat /tmp/c.conf /tmp/c.conf.bak
```

The first `sed` only prints. The second changes the file and keeps a backup.

> [!TIP]
> `s/old/new/g` to replace, `/pattern/d` to delete. Preview without `-i`, then edit in place with `-i.bak`.
