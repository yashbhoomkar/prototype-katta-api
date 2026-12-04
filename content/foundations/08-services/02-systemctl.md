---
title: 'systemctl: start, stop, restart and enable a service'
summary: 'systemd runs your services. systemctl starts and stops them now; enable makes them start at boot.'
is_free: true
published_at: 2026-12-04
---

On almost every modern Linux server, a program called **systemd** starts at boot as PID 1, and starts and supervises every service after it: nginx, the database, SSH, and your app. You talk to it with `systemctl`.

## Now: start, stop, restart, reload

```bash
sudo systemctl start nginx
sudo systemctl stop nginx
sudo systemctl restart nginx
sudo systemctl reload nginx
```

`restart` stops the service and starts it again, so connections in flight are dropped. `reload` asks it to re-read its config without stopping, if the service supports that. For nginx, prefer `reload`, after `nginx -t` has checked the new config.

## At boot: enable and disable

Starting a service doesn't mean it will come back after a reboot. That's a separate switch:

```bash
sudo systemctl enable nginx
sudo systemctl enable --now myapp
sudo systemctl disable apache2
```

`enable --now` does both: starts it now, and at every boot. Forgetting `enable` is the classic reason an app is "down after the reboot".

## Is it running?

```bash
systemctl status nginx
```

```text
● nginx.service - A high performance web server
     Loaded: loaded (/lib/systemd/system/nginx.service; enabled)
     Active: active (running) since Fri 2026-12-04 09:12:01 UTC; 2h ago
   Main PID: 812 (nginx)
     Memory: 9.4M
```

Read three things. **Loaded** shows where the unit file is and whether it's enabled at boot. **Active** shows whether it's running, and since when. The last lines show the newest log entries, which often contain the reason a service failed.

## Everything that's broken

```bash
systemctl --failed
systemctl list-units --type=service --state=running
```

`--failed` is the quickest health check on an unfamiliar machine.

## Try it

```bash
systemctl status ssh
systemctl is-enabled ssh
systemctl is-active ssh
systemctl --failed
```

`is-enabled` and `is-active` print one word and return an exit code, which makes them handy in scripts.

> [!TIP]
> `start` and `restart` act now; `enable` acts at boot. After any change, check `systemctl status` and `systemctl --failed`.
