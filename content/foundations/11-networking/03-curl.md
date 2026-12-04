---
title: 'curl: talk to any HTTP server from the shell'
summary: 'Call an API, see status codes and headers, send JSON, and time each phase of a slow request.'
is_free: true
published_at: 2026-12-04
---

When the browser shows a blank page, or the frontend says "network error", `curl` lets you make the same request yourself and see exactly what comes back.

## A simple request

```bash
curl https://api.example.com/health
curl -i https://api.example.com/health
curl -I https://example.com
```

The first prints the body. `-i` includes the response headers, and `-I` asks for the headers only. Headers carry the clues: the status line, `Location` on redirects, `Cache-Control`, and `Content-Type`.

## The flags you'll use most

- `-s` is silent: no progress bar.
- `-f` exits with an error on a 4xx or 5xx response, which makes it useful in scripts and health checks.
- `-L` follows redirects.
- `-v` is verbose. It shows the DNS lookup, the TLS handshake, and every header sent and received.
- `-o file` saves the body, and `-w` prints details after the request.

## Sending data

```bash
curl -X POST https://api.example.com/v1/feedback \
  -H 'Content-Type: application/json' \
  -d '{"lesson":"the-shell","helpful":true}'
```

`-d` sends a body and makes the request a POST. `-H` adds a header, such as an auth token: `-H "Authorization: Bearer $TOKEN"`.

## Just the status code

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://example.com
```

That's a one-line health check.

## Where is the time going?

```bash
curl -s -o /dev/null -w 'dns %{time_namelookup}  connect %{time_connect}  tls %{time_appconnect}  first byte %{time_starttransfer}  total %{time_total}\n' https://example.com
```

Each value is the time from the start until that phase ended. Slow DNS, a slow TLS handshake and a slow app all look the same in a browser. Here they're separate numbers.

## Testing one server behind a load balancer

```bash
curl -s --resolve api.example.com:443:10.0.0.7 https://api.example.com/health
```

`--resolve` sends the request to a specific IP while keeping the real hostname, so TLS and virtual hosts still work.

## Try it

```bash
curl -sI https://example.com | head -5
curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' https://example.com
curl -sv https://example.com -o /dev/null 2>&1 | grep -E '^\* (Connected|SSL|ALPN)'
```

> [!TIP]
> `-i` for headers, `-v` for the whole conversation, `-w` for status codes and timings, `--resolve` to hit one specific server.
