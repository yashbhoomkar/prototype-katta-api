---
title: 'Installing software with apt'
summary: 'Search, install, upgrade and remove packages on Debian and Ubuntu servers, and find out which package owns a file.'
is_free: true
published_at: 2026-12-04
---

On a Debian or Ubuntu server, almost every tool you need is one command away. `apt` downloads it, installs it in the standard places, and keeps it updated with security fixes.

## The everyday commands

```bash
sudo apt update
sudo apt install nginx
sudo apt upgrade
sudo apt remove nginx
```

`apt update` refreshes the list of available packages. It doesn't install anything. Run it before installing, or `apt` may try to fetch versions that no longer exist. `apt upgrade` installs newer versions of everything you already have.

## Finding a package

```bash
apt search htop
apt show nginx
apt list --installed | grep -i postgres
```

`apt show` prints the version, size and description before you commit.

## What a package put on disk

Installing a package does more than copy one program. nginx brings a binary in `/usr/sbin`, config in `/etc/nginx`, logs in `/var/log/nginx`, and a systemd service that starts it. To see every file:

```bash
dpkg -L nginx | head -20
```

And the reverse, which package owns this file:

```bash
dpkg -S /usr/bin/curl
```

```text
curl: /usr/bin/curl
```

## Habits for servers

- **Use `-y` only in scripts.** At the prompt, read what's about to be installed or removed.
- **`remove` keeps config; `purge` deletes it too.** Use `purge` when you want a truly clean reinstall.
- **Security updates matter.** Most outdated servers are hacked through old packages. `unattended-upgrades` installs security fixes automatically.
- **Hold what your app depends on.** `apt install nginx=1.24.0-2` installs one version, and `sudo apt-mark hold nginx` stops upgrades from replacing it, until you `apt-mark unhold` it.

## Try it

```bash
apt show tree
sudo apt install tree
tree -L 1 /etc | head
dpkg -L tree
sudo apt remove tree
```

> [!TIP]
> `apt update` before `apt install`. `dpkg -L` shows what a package installed, and `dpkg -S` tells you which package a file came from.
