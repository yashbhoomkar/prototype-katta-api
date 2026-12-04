---
title: 'cut, sort and uniq -c: the top-N pattern'
summary: 'Take one column, sort it, count the duplicates, sort by count. Four commands answer most "which is the busiest" questions.'
is_free: true
published_at: 2026-12-04
---

"Which paths get the most traffic?" "Which IP is hammering us?" "Which error happens most?" These are all the same question, and one short pipeline answers all of them.

## The log

The examples use an nginx access log. One line looks like this:

```text
203.0.113.7 - - [04/Dec/2026:10:01:02 +0000] "GET /api/lessons HTTP/1.1" 200 512 "-" "curl/8.5"
```

Split on spaces, field 1 is the client IP, field 7 is the path and field 9 is the status code.

## cut: take one column

```bash
cut -d' ' -f1 access.log | head -3
```

`-d' '` says the fields are separated by spaces, and `-f1` takes the first one. For a CSV file, you'd use `-d,`.

## sort and uniq -c: count

`uniq -c` collapses repeated lines into one line with a count, but only when the repeats are next to each other. So you always `sort` first:

```bash
cut -d' ' -f1 access.log | sort | uniq -c
```

```text
     87 192.0.2.55
     12 198.51.100.4
   4310 203.0.113.7
```

## The full pattern

Sort by the count, biggest first, and keep the top:

```bash
cut -d' ' -f1 access.log | sort | uniq -c | sort -rn | head -10
```

`sort -rn` sorts numerically (`-n`) in reverse (`-r`). Swap `-f1` for `-f7` to get the busiest paths, or `-f9` for the most common status codes. It's the same four steps every time.

## Counting with wc

```bash
wc -l access.log
grep -c '" 404 ' access.log
```

`wc -l` counts lines. The `"` in the pattern ties the match to the status code, which comes right after the quoted request. A bare `' 404 '` would also match a 404-byte response size. Together with `grep -c`, that gives you rates: 404s out of all requests.

## Try it

```bash
cut -d' ' -f9 access.log | sort | uniq -c | sort -rn
cut -d' ' -f7 access.log | sort | uniq -c | sort -rn | head -5
cut -d: -f1 /etc/passwd | sort | head
```

If you have no access log, the last line shows the same `cut` idea on `/etc/passwd`, whose fields are separated by `:`.

> [!TIP]
> `cut | sort | uniq -c | sort -rn | head` is the top-N pattern. Change only the column to answer a new question.
