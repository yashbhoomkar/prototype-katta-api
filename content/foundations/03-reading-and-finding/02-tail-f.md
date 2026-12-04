---
title: "tail -f: watch a log as it's written"
summary: 'Follow a log live while you reproduce a bug, and keep following it through log rotation with tail -F.'
is_free: true
published_at: 2026-12-04
---

You click the broken button in the browser, and you want to see the error the moment it happens. `tail -f` keeps a log open and prints each new line as it's written.

## Following a file

```bash
tail -f /var/log/nginx/error.log
```

It prints the last 10 lines, then waits. Every new line appears as soon as the server writes it. Press `Ctrl+C` to stop.

This is the classic debugging loop: one terminal following the log, another where you make the request.

## Following only what matters

A busy log scrolls too fast to read. Pipe it through `grep`, and add `--line-buffered`, so `grep` passes each line on immediately instead of collecting a batch first:

```bash
tail -f access.log | grep --line-buffered '" 50[0-9] '
```

Now you only see server errors. The `"` ties the match to the status code, right after the quoted request, so a response size of 500 bytes doesn't match.

## -F survives log rotation

Logs get rotated. The old file is renamed `app.log.1`, and a fresh `app.log` is created. Plain `tail -f` keeps following the old, renamed file and goes quiet. Capital `-F` notices the change and reopens the new file:

```bash
tail -F /var/log/app/app.log
```

On servers, use `-F` by habit.

## Several files at once

```bash
tail -F /var/log/nginx/access.log /var/log/nginx/error.log
```

Each block of output is labelled with the file it came from. For services run by systemd, `journalctl -u myapp -f` does the same job, which is covered in the services module.

## Try it

```bash
touch /tmp/demo.log
tail -F /tmp/demo.log
```

In a second terminal, run `echo "request failed" >> /tmp/demo.log` a few times, then `mv /tmp/demo.log /tmp/demo.log.1 && echo "new file" > /tmp/demo.log`. The first terminal keeps up, even after the rename.

> [!TIP]
> Reproduce with one terminal while `tail -F` watches in another. Filter with `grep --line-buffered` when the log is noisy.
