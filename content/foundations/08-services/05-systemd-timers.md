---
title: 'Scheduled jobs: cron and systemd timers'
summary: 'Run a backup every night. cron is the classic one-line way; systemd timers add logs, retries and missed-run catch-up.'
is_free: true
published_at: 2026-12-04
---

Backups at 2 a.m., a cleanup every hour, a report every Monday. Linux has two ways to schedule them, and you'll meet both.

## cron: one line per job

```bash
crontab -e
```

```text
30 2 * * * /opt/scripts/backup.sh >> /var/log/backup.log 2>&1
```

The five fields are minute, hour, day of the month, month and day of the week. So this runs at 02:30 every day. `*/15 * * * *` means every 15 minutes.

The traps: cron starts jobs with a tiny `PATH` and none of your environment, so use absolute paths. And its output goes nowhere unless you redirect it. A failing cron job is often silent for months.

## systemd timers: two small files

A timer starts a service on a schedule. First, the job, in `/etc/systemd/system/backup.service`:

```ini
[Service]
Type=oneshot
User=deploy
ExecStart=/opt/scripts/backup.sh
```

Then the schedule, in `/etc/systemd/system/backup.timer`:

```ini
[Timer]
OnCalendar=*-*-* 02:30:00
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now backup.timer
```

## Why timers are worth the extra file

- **Logs for free**: `journalctl -u backup` shows every run, with its output and its exit code.
- **Missed runs**: `Persistent=true` runs the job at boot if the server was off at 02:30.
- **One at a time**: a run doesn't start while the previous one is still going.
- **Easy testing**: `sudo systemctl start backup` runs the job now, exactly as the timer would.

## Checking schedules

```bash
systemctl list-timers
systemd-analyze calendar "Mon *-*-* 09:00"
```

The second command translates a schedule into its next run times, so you can check it before you rely on it.

## Try it

```bash
systemctl list-timers --all | head
crontab -l
systemd-analyze calendar "*-*-* 02:30:00"
```

> [!TIP]
> cron for a quick one-liner; systemd timers when you want logs, catch-up after downtime and easy testing. Use absolute paths in both.
