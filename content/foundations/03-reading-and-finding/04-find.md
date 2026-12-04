---
title: 'find: locate files by name, age and size'
summary: 'find walks a folder tree and matches on name, type, age and size, then can act on every result.'
is_free: true
published_at: 2026-12-04
---

`grep` searches inside files. `find` searches for the files themselves: the config whose path you forgot, the logs older than a week, the one file that ate the disk.

## By name

```bash
find /etc -name 'nginx.conf'
find /var/log -iname '*.log'
```

The first argument is where to start, and everything after it is a test. `-iname` ignores case. Quote the pattern, so the shell doesn't expand it first.

## By type

```bash
find /srv/app -type d -name node_modules
find /srv/app -type f -name '*.sh'
```

`-type f` means files, `-type d` means directories, and `-type l` means symlinks.

## By age and size

```bash
find /var/log -name '*.gz' -mtime +7
find / -xdev -type f -size +500M 2>/dev/null
find /srv/app -mmin -10
```

- `-mtime +7` means modified more than 7 days ago. `-mtime -1` means within the last day.
- `-mmin -10` means modified in the last 10 minutes. That's great for "what did the deploy just change?"
- `-size +500M` finds files bigger than 500 MB.
- `-xdev` stays on one disk, so it doesn't wander into `/proc` or network mounts.

## Acting on the results

```bash
find /var/log/app -name '*.gz' -mtime +30 -delete
find /srv/app -name '*.sh' -exec chmod +x {} +
```

`-delete` removes each match. `-exec ... {} +` runs a command with the matches filled in where `{}` stands. Always run the same `find` **without** `-delete` first, and read the list.

## Try it

```bash
find ~ -maxdepth 2 -type f -mmin -60
find /etc -name '*.conf' -size -2k | head
find /var/log -type f -size +10M 2>/dev/null
```

`-maxdepth 2` stops `find` from going deeper than two levels, which keeps searches of big trees fast. `find` rounds sizes up to whole units, so `-size -2k` means "1 KB or less". `-size -1k` would match only empty files.

> [!TIP]
> `find <where> <tests>`: name, type, `-mtime`, `-size`. Preview the list before you add `-delete` or `-exec`.
