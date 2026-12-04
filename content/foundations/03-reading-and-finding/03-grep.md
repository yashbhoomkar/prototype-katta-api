---
title: 'grep: find the lines that matter'
summary: 'Search inside files for a word or a pattern, ignore case, show context, count matches and search whole folders.'
is_free: true
published_at: 2026-12-04
---

A log has two million lines, and you need the twelve with `timeout` in them. That's what `grep` is for: it prints every line that matches a pattern.

## The basics

```bash
grep timeout app.log
grep -i error app.log
grep -n "connection refused" app.log
```

`-i` ignores case, so it finds `Error`, `ERROR` and `error`. `-n` adds line numbers, so you can open the file at that spot.

## The flags you'll use most

- `-v` inverts the match and shows lines that **don't** match. `grep -v healthcheck access.log` hides the noise.
- `-c` counts matching lines instead of printing them.
- `-C 3` shows 3 lines of context around each match. `-B` and `-A` show lines before and after only. Stack traces live in that context.
- `-r` searches every file in a folder, recursively.
- `-l` lists only the names of files that match.
- `-w` matches whole words, so `id` doesn't match `valid`.

## Patterns

`grep` understands regular expressions. Add `-E` for the modern syntax:

```bash
grep -E '" (500|502|503) ' access.log
grep -E '^2026-12-04T1[0-2]' app.log
```

The first finds server errors: in an access log, the status code comes right after the quoted request, hence the `"`. The second finds lines from 10:00 to 12:59 on one day, because `^` means "at the start of the line". Put patterns in single quotes so the shell doesn't touch them.

## Searching a codebase or config tree

```bash
grep -rn "DATABASE_URL" /etc /opt/app --include='*.env'
```

## Try it

```bash
grep -c sshd /var/log/auth.log
grep -i "failed password" /var/log/auth.log | tail -5
grep -rl "listen 443" /etc/nginx
```

On a public server, the second line usually shows strangers trying to guess passwords.

> [!TIP]
> `grep -i` to search, `-v` to remove noise, `-C` for context, `-c` to count, `-r` for folders. Quote the pattern.
