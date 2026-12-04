---
title: 'Users and groups: who you are on a server'
summary: 'Every process runs as a user, and every user belongs to groups. That decides what it can touch.'
is_free: true
published_at: 2026-12-04
---

Every command you run, and every process on the server, runs **as** some user. That user, and the groups it belongs to, decide what it can read, write and run. Permission problems always start with one question: who is this process running as?

## Who am I?

```bash
whoami
id
```

```text
deploy
uid=1001(deploy) gid=1001(deploy) groups=1001(deploy),27(sudo),33(www-data)
```

`uid` is your user ID. `gid` is your main group. `groups` lists every group you're in. The kernel only cares about the numbers. The names are there for people.

## Where users are defined

```bash
grep deploy /etc/passwd
```

```text
deploy:x:1001:1001::/home/deploy:/bin/bash
```

Each line holds a name, the user ID, the group ID, the home folder and the login shell. Passwords aren't here: they're stored as hashes in `/etc/shadow`, which only root can read.

## Service users

Not every user is a person. Packages create accounts like `www-data` for nginx and `postgres` for the database. They usually have a shell of `/usr/sbin/nologin`, so nobody can log in as them. Running each service as its own user limits the damage if it's ever compromised: it can only touch its own files.

## Who is a process running as?

```bash
ps -eo user,pid,cmd | grep -E 'nginx|postgres' | grep -v grep
```

nginx usually runs a master process as root, so it can open port 80, and worker processes as `www-data`. So `www-data` must be able to read your site's files, not you.

## Adding yourself to a group

```bash
sudo usermod -aG www-data deploy
```

`-aG` means "append to this group". Without the `-a`, you'd be removed from every other group. The change applies at your next login.

## Try it

```bash
id
getent group sudo
ps -eo user,cmd --sort=user | awk '{print $1}' | uniq -c
```

The last line counts processes per user. You'll see root, your own user and a few service accounts.

> [!TIP]
> Before fixing any permission error, find out which user the failing process runs as. `id` for you, `ps -eo user,cmd` for services.
