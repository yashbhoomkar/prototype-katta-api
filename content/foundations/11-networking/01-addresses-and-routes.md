---
title: "ip: the server's addresses and routes"
summary: "Find which addresses a server has, which one faces the internet, and where it sends traffic it doesn't know how to reach."
is_free: true
published_at: 2026-12-04
---

Before you can debug "the API can't reach the database", you need to know the basics about this machine: what are its addresses, and how does it send traffic out? One command answers both.

## Addresses

```bash
ip -br addr
```

```text
lo        UNKNOWN  127.0.0.1/8 ::1/128
eth0      UP       203.0.113.20/24 2001:db8::20/64
eth1      UP       10.0.0.5/24
```

`-br` gives the brief view: one line per network interface.

- `lo` is loopback. `127.0.0.1` always means "this machine".
- `eth0` has a public address, the one the internet reaches.
- `eth1` has a private address, `10.0.0.5`, on an internal network shared with other servers.

The `/24` is the size of the local network: the first three numbers are shared, so anything from `10.0.0.1` to `10.0.0.254` is directly reachable through `eth1`.

## Routes

```bash
ip route
```

```text
default via 203.0.113.1 dev eth0
10.0.0.0/24 dev eth1 proto kernel scope link src 10.0.0.5
203.0.113.0/24 dev eth0 proto kernel scope link src 203.0.113.20
```

The routing table says where packets go. Anything for `10.0.0.x` goes straight out of `eth1`, and anything for `203.0.113.x` goes straight out of `eth0`: the kernel adds these routes for each address's own network. Everything else follows the **default** route, to the gateway at `203.0.113.1`, through `eth0`.

To ask which way one specific address would go:

```bash
ip route get 10.0.0.12
```

## Why it matters

A service bound to `127.0.0.1` can only be reached from the same machine. A service bound to `10.0.0.5` can be reached from the private network, but not from the internet. Many "connection refused from the other server" problems come down to an app listening on the wrong address. The next lesson shows how to check that.

## Try it

```bash
ip -br addr
ip route
ip route get 1.1.1.1
curl -s https://ifconfig.me; echo
```

The last line asks an outside service which public address your traffic comes from. Behind NAT, it differs from every address on your interfaces.

> [!TIP]
> `ip -br addr` for the machine's addresses, `ip route` for where traffic goes. 127.0.0.1 is reachable only from the same machine.
