---
title: 'Functions and case: scripts you can read later'
summary: 'Name repeated steps as functions, keep their variables local, and handle subcommands like start and stop with case.'
is_free: true
published_at: 2026-12-04
---

A 200-line script with no structure is hard to change without fear. Functions give each step a name, and `case` turns one script into a small tool with subcommands.

## Functions

```bash
log() {
  echo "$(date '+%H:%M:%S') $*"
}

health() {
  local url="$1"
  curl -sf "$url" > /dev/null
}

log "checking the API"
if health http://localhost:3000/health; then log "ok"; else log "down"; fi
```

- A function is called like any command, with its own arguments in `$1`, `$2` and `$@`.
- `$*` joins all the arguments into one string, which suits a log message.
- `local` keeps a variable inside the function. Without it, every variable is global and can silently overwrite one elsewhere in the script.
- A function's exit code is that of its last command, or whatever you pass to `return`. So functions work in `if`, just like commands.

## case: matching a value

`case` compares one value against patterns, and it's clearer than a chain of `elif`s:

```bash
case "$1" in
  start)   sudo systemctl start myapp ;;
  stop)    sudo systemctl stop myapp ;;
  logs)    journalctl -u myapp -n "${2:-50}" --no-pager ;;
  *)       echo "usage: $0 {start|stop|logs [n]}"; exit 1 ;;
esac
```

Each pattern ends with `)`, each branch ends with `;;`, and `*` catches everything else. Patterns can use wildcards too: `*.tar.gz)` matches any name ending in `.tar.gz`.

## A shape that scales

Put the functions at the top, and the decisions at the bottom, inside a `main` function:

```bash
main() {
  case "${1:-}" in
    deploy) deploy ;;
    rollback) rollback ;;
    *) usage ;;
  esac
}
main "$@"
```

Reading the last ten lines tells you what the script does. The functions above tell you how.

## Try it

```bash
greet() { local name="${1:-world}"; echo "hello, $name"; }
greet
greet deploy
name=outside; greet inside; echo "$name"
```

The last line still prints `outside`, because `local` kept the function's variable to itself.

> [!TIP]
> Name each step as a function with `local` variables, dispatch subcommands with `case`, and end with `main "$@"`.
