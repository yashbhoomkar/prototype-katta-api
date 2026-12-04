---
title: "chown: fixing a folder your app can't write to"
summary: "Change who owns files with chown, and fix the classic deploy error where the app user can't write its own folder."
is_free: true
published_at: 2026-12-04
---

A new release goes out, and the app crashes with `EACCES: permission denied, open '/srv/app/uploads/a.png'`. The files are fine. They just belong to the wrong user.

## How it happens

You copied the release as root, or with `sudo`, so everything is owned by root. The app runs as `deploy`, and `deploy` can't write to a folder owned by root:

```bash
ls -ld /srv/app/uploads
```

```text
drwxr-xr-x 2 root root 4096 Dec  4 09:12 /srv/app/uploads
```

The owner is root, and others only have `r-x`. So `deploy` can enter the folder and list it, but can't create files.

## chown: change the owner

```bash
sudo chown deploy /srv/app/uploads
sudo chown deploy:www-data /srv/app/uploads
sudo chown -R deploy:deploy /srv/app
```

`user:group` sets both at once. `-R` applies it to everything inside. Changing a file's owner needs root, which is why it's always `sudo chown`.

## The right fix, not the quick one

The tempting fix is `chmod -R 777 /srv/app`. It works, and it lets every user and every compromised process on the machine change your code. The right fix is to make the app's user the owner, and keep the permissions tight:

```bash
sudo chown -R deploy:deploy /srv/app
find /srv/app -type d -exec chmod 755 {} +
```

If nginx, running as `www-data`, must read static files, give that group read access instead of opening the files to everyone:

```bash
sudo chown -R deploy:www-data /srv/app/public
sudo chmod -R g+rX /srv/app/public
```

Capital `X` adds `x` only to folders, and to files that are already executable.

## Stop it happening again

Copy releases as the app user (`sudo -u deploy rsync ...`), or end the deploy script with a `chown`. Then ownership is right after every deploy, not just after the last incident.

## Try it

```bash
sudo mkdir -p /tmp/own && ls -ld /tmp/own
touch /tmp/own/a
sudo chown "$USER" /tmp/own && touch /tmp/own/a && ls -l /tmp/own
```

The first `touch` fails, because root owns the folder. After the `chown`, it works.

> [!TIP]
> When an app can't write its own files, check the owner with `ls -ld`, then `chown` to the app's user. Never "fix" it with 777.
