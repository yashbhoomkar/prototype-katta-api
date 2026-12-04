---
title: 'ss: which process is listening on which port'
summary: 'Find what holds port 3000, check whether your app listens on the right address, and count open connections.'
is_free: true
published_at: 2026-12-04
---

Your app won't start: `EADDRINUSE: address already in use :::3000`. Or it starts fine, but nobody can reach it. Both questions start with the same command.

## What's listening?

```bash
sudo ss -tlnp
```

```text
State   Recv-Q  Send-Q  Local Address:Port  Peer Address:Port  Process
LISTEN  0       511     0.0.0.0:80          0.0.0.0:*          users:(("nginx",pid=812,fd=6))
LISTEN  0       511     127.0.0.1:3000      0.0.0.0:*          users:(("node",pid=2301,fd=19))
LISTEN  0       244     127.0.0.1:5432      0.0.0.0:*          users:(("postgres",pid=640,fd=7))
```

The flags: `-t` for TCP, `-l` for listening sockets only, `-n` for numbers instead of names, and `-p` for the owning process, which needs `sudo`.

## Reading the address

The local address says **who** can connect:

- `0.0.0.0:80` (or `*:80`, or `[::]:80`) listens on every address. Anyone who can reach the machine can connect.
- `127.0.0.1:3000` listens on loopback only. Only this machine can connect. That's right for an app behind nginx, and wrong if another server must call it directly.
- `10.0.0.5:5432` listens on the private network only.

Here, port 3000 is held by node, PID 2301. That explains the `EADDRINUSE`: an old copy of the app is still running.

## Connections, not just listeners

```bash
ss -Htn state established '( dport = :5432 )' | wc -l
ss -s
```

The first counts open connections to PostgreSQL (`-H` drops the header line, so it isn't counted), a quick check for a connection-pool leak. `ss -s` gives a summary of all sockets.

## Is the port reachable from outside?

From another machine:

```bash
nc -zv 10.0.0.5 5432
```

`succeeded` means it's open. `Connection refused` means nothing is listening on that address. A timeout usually means a firewall is dropping the packets.

## Try it

```bash
sudo ss -tlnp
python3 -m http.server 8000 --bind 127.0.0.1 &
sleep 1; ss -tln | grep 8000
kill $!
```

> [!TIP]
> `sudo ss -tlnp` shows every listener and its process. 0.0.0.0 means reachable from anywhere; 127.0.0.1 means this machine only.
