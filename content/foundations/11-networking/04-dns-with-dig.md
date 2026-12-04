---
title: 'dig: what does this name point to?'
summary: 'Look up A, CNAME, MX and TXT records, ask a specific DNS server, and check what everyone else sees after a change.'
is_free: true
published_at: 2026-12-04
---

You changed a DNS record ten minutes ago. Your laptop sees the new address, but the server doesn't, and neither do some users. `dig` shows exactly what each DNS server answers.

## A basic lookup

```bash
dig api.example.com +short
dig api.example.com
```

```text
;; ANSWER SECTION:
api.example.com.    300    IN    A    203.0.113.20
```

`+short` prints just the answer. The full output shows the record type, here `A` (an IPv4 address), and the **TTL**, `300`. That's how many seconds the answer may be cached.

## Record types

```bash
dig example.com A +short
dig example.com AAAA +short
dig www.example.com CNAME +short
dig example.com MX +short
dig example.com TXT +short
```

- `A` and `AAAA`: IPv4 and IPv6 addresses.
- `CNAME`: an alias for another name.
- `MX`: the mail servers for the domain.
- `TXT`: free text, used for domain verification and email checks like SPF.

## Asking a specific server

By default, `dig` asks the resolver this machine is configured to use. Put a server after `@` to ask a different one:

```bash
dig @1.1.1.1 api.example.com +short
dig @8.8.8.8 api.example.com +short
dig api.example.com NS +short
```

The last line finds the domain's **authoritative** name servers, the source of truth. Ask one of them directly, and you see the current record, without any cache in the way. If the authoritative server has the new address but your resolver doesn't, you're simply waiting for the old TTL to run out.

## When names don't resolve at all

`/etc/resolv.conf` shows which DNS server this machine uses. `/etc/hosts` overrides DNS for the names listed in it, and is checked first. A forgotten line there is a classic cause of "it works everywhere except this server".

## Try it

```bash
dig example.com +short
dig example.com NS +short
dig @1.1.1.1 example.com +noall +answer
cat /etc/resolv.conf
getent hosts example.com
```

`getent hosts` resolves a name exactly as your programs do, `/etc/hosts` included.

> [!TIP]
> `dig name +short` for the answer, `@server` to ask a specific resolver, `NS` to find the source of truth. The TTL says how long old answers live.
