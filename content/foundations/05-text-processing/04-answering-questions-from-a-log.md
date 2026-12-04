---
title: 'Five questions to ask any access log'
summary: 'Traffic, error rate, worst paths, noisiest clients and the minute it broke. Five one-liners for the first ten minutes of an incident.'
is_free: true
published_at: 2026-12-04
---

An alert fires: errors are up. Before you open a dashboard, the access log on the server can already tell you what's wrong. These five questions, each a one-liner, cover the first ten minutes.

The examples assume nginx's default log format, where field 4 is the time, 7 the path and 9 the status.

## 1. How much traffic, and when?

```bash
awk '{print substr($4, 2, 17)}' access.log | uniq -c | tail -15
```

That gives requests per minute for the last fifteen minutes. A sudden jump or drop is your first clue.

## 2. What's the error rate?

```bash
awk '{n++} $9 >= 500 {e++} END {printf "%d of %d (%.1f%%)\n", e, n, e / n * 100}' access.log
```

## 3. Which paths are failing?

```bash
awk '$9 >= 500 {print $9, $7}' access.log | sort | uniq -c | sort -rn | head
```

If one endpoint dominates, you know where to look. If errors are spread across everything, suspect something shared, like the database or a dependency.

## 4. Who is sending the traffic?

```bash
awk '{print $1}' access.log | sort | uniq -c | sort -rn | head
```

One IP with ten times the requests of everyone else is a bot, a retry loop, or a customer's broken script.

## 5. When did it start?

```bash
grep -n '" 50[0-9] ' access.log | head -1
awk '$9 >= 500 {print substr($4, 2, 17)}' access.log | uniq -c | head
```

The first error's timestamp usually lines up with something: a deploy, a cron job, a config change. Check what happened at that minute.

## Narrow to the current hour

Run the same questions on this hour's lines only, by matching the timestamp:

```bash
grep "$(LC_ALL=C date +%d/%b/%Y:%H)" access.log > /tmp/hour.log
```

`LC_ALL=C` keeps the month in English (`Dec`), as nginx writes it.

## Try it

Run all five against any web server's log, or a sample from `/var/log/nginx/access.log`. Save the ones you like as shell aliases in `~/.bashrc`, so they're ready for the next alert.

> [!TIP]
> Traffic, error rate, failing paths, top clients, start time. Five one-liners answer them before any dashboard loads.
