---
title: 'Where things live: /etc, /var, /opt, /home and /tmp'
summary: 'The top-level folders follow a plan. Config is in /etc, logs and data in /var, and your app usually goes in /opt or /srv.'
is_free: true
published_at: 2026-12-04
---

The first time you run `ls /` on a server, you see a wall of short, cryptic names. They aren't random. Most Linux systems follow the same plan, so once you know it, every server feels familiar.

## The folders you'll use every day

```bash
ls /
```

- `/etc` holds configuration: `nginx/`, `ssh/sshd_config`, `hosts`. These are plain text files.
- `/var` holds data that changes: `/var/log` for logs, `/var/lib` for databases and package state, `/var/www` for websites.
- `/home` holds one folder per user. The root user's home is `/root`.
- `/opt` and `/srv` are for software and services you install yourself, like `/opt/myapp`.
- `/tmp` is scratch space that may be wiped on reboot.
- `/usr/bin` and `/usr/local/bin` hold programs. `/usr/local` is for things you installed by hand, outside the package manager.

## Folders that aren't really on disk

- `/proc` describes the running processes and the kernel. It's generated as you read it.
- `/dev` holds devices: disks like `/dev/sda`, and `/dev/null`, which throws away anything written to it.

## Why it's worth knowing

When something breaks, this plan tells you where to look. A config change goes in `/etc`. A full disk is almost always under `/var`, usually logs. A deployed app sits in `/opt/<app>` or `/srv/<app>`, with its logs in `/var/log/<app>`. Following the same plan for your own apps means the next engineer doesn't have to guess.

## Try it

```bash
ls /etc | head
ls /var/log
cat /etc/os-release
du -sh /var/* 2>/dev/null | sort -h | tail -5
```

The last line shows which parts of `/var` hold the most data.

> [!TIP]
> Configuration in /etc, changing data and logs in /var, your own apps in /opt or /srv. Look there first.
