---
title: 'Loops: doing it for every file, server or line'
summary: 'for over lists and files, while read over lines, and the one detail that keeps file names with spaces intact.'
is_free: true
published_at: 2026-12-04
---

Restart five services. Check twenty servers. Compress every log older than a week. Each one is the same command, repeated over a list, which is exactly what loops are for.

## for over a list

```bash
for svc in nginx myapp worker; do
  sudo systemctl restart "$svc"
  echo "restarted $svc"
done
```

## for over files

```bash
for f in /var/log/app/*.log; do
  echo "$f: $(wc -l < "$f") lines"
done
```

The shell expands the wildcard into file names, as in the wildcards lesson. Quote `"$f"` inside the loop, so names with spaces stay whole.

## for over numbers

```bash
for i in {1..5}; do
  curl -s -o /dev/null -w "%{http_code}\n" https://example.com
done
```

## while read: line by line

To process a file or a command's output one line at a time, use `while read`:

```bash
while read -r host; do
  echo "== $host"
  ssh -n "$host" uptime
done < hosts.txt
```

`-r` keeps backslashes as they are. `ssh -n` matters here: without it, `ssh` reads the rest of `hosts.txt` from the loop's input, and only the first host is checked. Combined with `find`, use null separators, so any file name is safe:

```bash
find /var/log/app -name '*.log' -mtime +7 -print0 |
  while IFS= read -r -d '' f; do
    gzip "$f"
  done
```

## Waiting for something

```bash
until curl -sf http://localhost:3000/health > /dev/null; do
  echo "waiting for the app..."
  sleep 2
done
```

`until` loops while the command **fails**. It's perfect for "wait until the app is up" after a deploy. In real scripts, add a counter, so it gives up eventually.

## Try it

```bash
for f in /etc/*.conf; do echo "$(wc -l < "$f") $f"; done | sort -rn | head -3
printf 'one\ntwo words\nthree\n' | while read -r line; do echo "[$line]"; done
```

> [!TIP]
> `for` over lists and wildcards, `while read -r` over lines, `until` to wait. Quote the loop variable, and give `ssh -n` inside read loops.
