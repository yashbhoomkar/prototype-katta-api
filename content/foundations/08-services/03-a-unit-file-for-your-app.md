---
title: 'A unit file for your own app'
summary: 'Twelve lines turn your app into a service that starts at boot, runs as its own user, and restarts itself after a crash.'
is_free: true
published_at: 2026-12-04
---

Running your app with `nohup node server.js &` works until the first crash, or the first reboot. A systemd unit file fixes both, in about twelve lines.

## The file

Create `/etc/systemd/system/myapp.service`:

```ini
[Unit]
Description=My app API
After=network-online.target
Wants=network-online.target

[Service]
User=deploy
WorkingDirectory=/srv/app/current
EnvironmentFile=/etc/myapp/env
ExecStart=/usr/bin/node server.js
Restart=on-failure
RestartSec=2

[Install]
WantedBy=multi-user.target
```

## What each line does

- `After` and `Wants` start the app once the network is up.
- `User` runs it as `deploy`, not root.
- `WorkingDirectory` sets the folder it starts in, so relative paths work.
- `EnvironmentFile` loads settings like `PORT` and `DATABASE_URL` from a file that only root can read.
- `ExecStart` is the command. Use an absolute path, so it's clear exactly which binary runs.
- `Restart=on-failure` brings it back after a crash, waiting `RestartSec` seconds first.
- `WantedBy=multi-user.target` is what `enable` hooks into at boot.

## Loading it

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now myapp
systemctl status myapp
```

`daemon-reload` tells systemd to read the new or changed file. Forgetting it after an edit is the most common reason a change "didn't work".

## Output and logs

Anything your app prints to stdout or stderr is captured by systemd's journal automatically. You don't need log files or `nohup.out`. You read it with `journalctl`, in the next lesson.

## Try it

Make a throwaway service that writes the time every five seconds:

```bash
printf '[Service]\nExecStart=/bin/sh -c "while true; do date; sleep 5; done"\n' | sudo tee /etc/systemd/system/clock.service
sudo systemctl daemon-reload
sudo systemctl start clock
systemctl status clock
sudo systemctl stop clock
sudo rm /etc/systemd/system/clock.service && sudo systemctl daemon-reload
```

> [!TIP]
> A unit file gives you a user, a working folder, an env file, auto-restart and start-at-boot. Run `daemon-reload` after every edit.
