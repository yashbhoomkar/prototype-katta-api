---
title: "journalctl: reading a service's logs"
summary: 'Everything a systemd service prints lands in the journal. Filter it by service, time and priority, or follow it live.'
is_free: true
published_at: 2026-12-04
---

Your service failed to start, and `systemctl status` shows only the last few lines. The full story is in the journal, systemd's central log, and `journalctl` reads it.

## One service

```bash
journalctl -u myapp
journalctl -u myapp -n 50
journalctl -u myapp -f
```

`-u` filters to one unit. `-n 50` shows the last 50 lines. `-f` follows the log live, like `tail -f`.

## By time

```bash
journalctl -u myapp --since "10 min ago"
journalctl -u myapp --since "2026-12-04 09:00" --until "2026-12-04 09:30"
journalctl -u myapp -b
```

`-b` shows entries since the last boot, and `-b -1` the boot before that. That's how you find out why a server rebooted.

## By priority

```bash
journalctl -p err -b
```

Only errors and worse, from every service, since boot. It's a fast way to see what's unhappy on a machine you don't know.

## Startup failures

When `systemctl start` fails, the reason is almost always in the lines just before the failure:

```bash
journalctl -u myapp -n 30 --no-pager
```

```text
myapp[4120]: Error: listen EADDRINUSE: address already in use :::3000
systemd[1]: myapp.service: Main process exited, code=exited, status=1/FAILURE
```

Here, something else already holds port 3000. The networking module shows how to find out what.

## Disk use

The journal is stored on disk and can grow. Check and trim it:

```bash
journalctl --disk-usage
sudo journalctl --vacuum-time=14d
```

## Try it

```bash
journalctl -u ssh -n 20
journalctl -p warning --since today | tail
journalctl -u ssh -f
```

Log in over SSH from another terminal while the last command runs, and watch the login appear.

> [!TIP]
> `journalctl -u <service>` with `-n`, `-f`, `--since` or `-b`. When a start fails, read the lines just before the failure.
