---
title: 'SSH keys and ~/.ssh/config'
summary: 'Log in with a key instead of a password, keep the private key private, and turn long ssh commands into short names.'
is_free: true
published_at: 2026-12-04
---

Passwords on SSH get guessed. Public servers see thousands of attempts a day. Keys are both safer and more convenient, and a small config file makes logging in a two-word command.

## The key pair

```bash
ssh-keygen -t ed25519 -C "you@laptop"
```

This creates two files:

- `~/.ssh/id_ed25519`: the **private** key. It never leaves your machine. Protect it with a passphrase.
- `~/.ssh/id_ed25519.pub`: the **public** key. You can share it freely.

The server keeps your public key in a list of keys allowed to log in, `~/.ssh/authorized_keys`. When you connect, it checks that you hold the matching private key, without the key ever crossing the network.

## Installing your key on a server

```bash
ssh-copy-id deploy@203.0.113.20
ssh deploy@203.0.113.20
```

`ssh-copy-id` appends your public key to the server's `authorized_keys`. The next login doesn't ask for the server password.

## Permissions SSH insists on

SSH refuses keys that other users could read or change:

```bash
chmod 700 ~/.ssh && chmod 600 ~/.ssh/id_ed25519
chmod 700 ~/.ssh && chmod 600 ~/.ssh/authorized_keys
```

The first line is for your laptop, where the private key lives. The second is for the server, where `authorized_keys` lives.

If key login silently falls back to a password, check these first.

## ~/.ssh/config: short names

```text
Host api
    HostName 203.0.113.20
    User deploy
    IdentityFile ~/.ssh/id_ed25519

Host db
    HostName 10.0.0.12
    User deploy
    ProxyJump api
```

Now `ssh api` is enough. And `ssh db` reaches a database server on a private network by hopping through `api`, because `ProxyJump` connects through the first server. `scp`, `rsync` and Git all read this file too.

## Once keys work

Turn off password logins on the server. Modern sshd reads drop-in files from `/etc/ssh/sshd_config.d/` first, and the first value it reads wins, so put the setting in a drop-in of your own whose name sorts first:

```bash
echo 'PasswordAuthentication no' | sudo tee /etc/ssh/sshd_config.d/00-no-passwords.conf
sudo sshd -T | grep -i passwordauthentication
sudo systemctl reload ssh
```

`sshd -T` prints the settings sshd will really use, so you can check that no other file turned passwords back on. Keep a second session open while you do it, so a mistake doesn't lock you out.

## Try it

```bash
ls -l ~/.ssh
ssh -v api true 2>&1 | grep -E 'Offering|Authenticated'
ssh -G api | grep -E '^(hostname|user|identityfile) '
```

`ssh -G` prints the settings SSH would use for a host, after reading your config.

> [!TIP]
> The private key stays private, with mode 600; the public key goes in the server's authorized_keys. Use `~/.ssh/config` for names and `ProxyJump` for hops.
