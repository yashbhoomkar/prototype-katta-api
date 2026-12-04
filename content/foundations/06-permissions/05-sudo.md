---
title: 'sudo: borrow root for one command'
summary: "Run a single command as root, see what you're allowed to do, and avoid the habit of working in a root shell."
is_free: true
published_at: 2026-12-04
---

Some jobs need root: installing packages, editing files in `/etc`, restarting services. `sudo` lets you do them one command at a time, as yourself, with a record of what you ran.

## Running one command as root

```bash
sudo systemctl restart nginx
sudo nano /etc/nginx/sites-available/app
```

`sudo` asks for **your** password, not root's, then runs the command as root. For a few minutes afterwards, it won't ask again.

## What am I allowed to do?

```bash
sudo -l
```

This lists the commands you may run with `sudo`. The rules live in `/etc/sudoers` and in files under `/etc/sudoers.d/`. On Ubuntu, members of the `sudo` group may run anything. A deploy user can be limited to exactly what the deploy needs:

```text
deploy ALL=(root) NOPASSWD: /bin/systemctl restart myapp
```

Always edit these files with `sudo visudo`, which checks the syntax before saving. A broken sudoers file can lock everyone out of root.

## Running as another user

`-u` runs a command as any user, not just root. It's the easiest way to test what a service user can actually see:

```bash
sudo -u www-data cat /srv/app/.env
sudo -u postgres psql
```

If the first line fails, nginx would fail in exactly the same way.

## Why not just stay root?

`sudo -i` gives you a full root shell. It's convenient, and that's the problem. Every typo then runs with full power, files you create belong to root and break your app later, and the logs show only "root" did it. One `sudo` per command keeps the power deliberate, and `/var/log/auth.log` records who ran what.

## Try it

```bash
sudo -l
sudo whoami
sudo -u nobody whoami
sudo grep sudo /var/log/auth.log | tail -3
```

> [!TIP]
> Use `sudo` per command, not a root shell. Test a service's view of a file with `sudo -u <user>`, and edit sudoers only with `visudo`.
