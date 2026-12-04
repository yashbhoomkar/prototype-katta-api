---
title: 'awk: columns, conditions and sums'
summary: 'awk splits each line into fields and lets you filter on them and add them up. One line replaces a small script.'
is_free: true
published_at: 2026-12-04
---

`cut` takes columns, and `grep` finds lines. When you need both at once, or you need to add numbers up, reach for `awk`.

## Fields

`awk` splits every line on whitespace. `$1` is the first field, `$2` the second, and `$NF` the last. `$0` is the whole line.

```bash
awk '{print $1, $9}' access.log | head -3
```

```text
203.0.113.7 200
198.51.100.4 404
203.0.113.7 200
```

Unlike `cut`, `awk` treats runs of spaces as one separator, so it copes with output from commands like `ps` and `df`, which pad their columns with extra spaces.

## Conditions

Put a condition before the braces, and `awk` acts only on lines where it's true:

```bash
awk '$9 >= 500' access.log
awk '$9 == 404 {print $7}' access.log | sort | uniq -c | sort -rn | head
```

The first prints every server error. Note that it compares the status as a **number**, which `grep` can't do. The second lists the paths that return 404 most often.

## Sums and averages

`awk` keeps variables between lines, and runs an `END` block after the last one:

```bash
awk '{bytes += $10} END {print bytes / 1024 / 1024 " MB"}' access.log
awk '$9 >= 500 {e++} END {print e / NR * 100 "% errors"}' access.log
```

`NR` is the number of lines read so far, so the second line computes the error rate in one pass.

## Other separators

`-F` sets a different field separator:

```bash
awk -F: '$3 >= 1000 && $3 < 65534 {print $1}' /etc/passwd
```

That lists ordinary user accounts, whose user IDs start at 1000 on most systems. The upper limit leaves out `nobody`, whose ID is 65534.

## Try it

```bash
df -h | awk 'NR > 1 {print $5, $6}'
ps aux | awk '{mem += $6} END {print mem / 1024 " MB resident"}'
awk -F: '{print $1, $7}' /etc/passwd | head -5
```

> [!TIP]
> Reach for `awk` when you need fields and conditions together, or a total. `$1` to `$NF`, a condition, and an `END` block.
