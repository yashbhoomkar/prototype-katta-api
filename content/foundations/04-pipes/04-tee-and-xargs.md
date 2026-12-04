---
title: 'tee and xargs: save output, and turn lines into arguments'
summary: 'tee writes to a file and passes output on. xargs turns a list of lines into arguments for another command.'
is_free: true
published_at: 2026-12-04
---

Two small commands fill the gaps that pipes leave. `tee` lets you watch output and save it at the same time. `xargs` feeds a list into a command that doesn't read stdin.

## tee: a T-junction

```bash
./deploy.sh 2>&1 | tee deploy.log
```

You see the deploy's output live on screen, and a full copy lands in `deploy.log`. Add `-a` to append instead of overwrite.

`tee` also solves a common `sudo` trap. This fails, because the redirection is done by **your** shell, which can't write to `/etc`:

```bash
sudo echo "127.0.0.1 api.local" >> /etc/hosts
```

This works, because `tee` runs as root:

```bash
echo "127.0.0.1 api.local" | sudo tee -a /etc/hosts
```

## xargs: lines into arguments

Some commands don't read stdin at all. `rm`, `chmod` and `kill` want their targets as arguments. `xargs` reads lines and passes them on as arguments. `-r` skips the command when there's nothing to pass, so `rm` doesn't complain about a missing operand:

```bash
find /tmp -name '*.tmp' -mtime +7 | xargs -r rm
pgrep -f old-worker | xargs -r kill
```

Add `-n 1` to run the command once per item, or `-P 4` to run four at a time in parallel:

```bash
cat hosts.txt | xargs -n 1 -P 4 ping -c 1
```

## The space problem

`xargs` splits on spaces, so a file called `my file.tmp` becomes two arguments. When names come from `find`, use null characters as separators instead:

```bash
find /tmp -name '*.tmp' -print0 | xargs -0 -r rm
```

## Try it

```bash
ls /etc | tee /tmp/etc-list.txt | wc -l
head -3 /tmp/etc-list.txt
echo "a b c" | xargs -n 1 echo item
seq 5 | xargs -P 5 -I {} sh -c 'sleep 1; echo done {}'
```

The last line takes about one second, not five, because the five jobs run at once.

> [!TIP]
> `tee` to see and save at once, `sudo tee` to write root-owned files, `xargs` when a command wants arguments, not stdin.
