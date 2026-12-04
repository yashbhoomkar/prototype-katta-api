---
title: 'if and tests: making decisions'
summary: 'if runs a command and checks its exit code. [[ ]] tests files, strings and numbers.'
is_free: true
published_at: 2026-12-04
---

A useful script checks before it acts. Does the file exist? Is the service running? Did the build succeed? In bash, all of these are an `if`.

## if runs a command

```bash
if systemctl is-active --quiet nginx; then
  echo "nginx is up"
else
  echo "nginx is down"
fi
```

`if` doesn't evaluate an expression the way it does in other languages. It runs a command, and takes the **then** branch if the exit code is 0. So any command can be a condition: `grep -q`, `curl -sf`, `ping -c1`.

## [[ ]] for tests

`[[ ... ]]` is a command built for tests:

```bash
if [[ -f /etc/myapp/env ]]; then echo "config found"; fi
if [[ -z "$1" ]]; then echo "usage: $0 <service>"; exit 1; fi
if [[ "$ENV" == "production" ]]; then echo "careful"; fi
if [[ $(nproc) -lt 2 ]]; then echo "small machine"; fi
```

The tests worth knowing:

- Files: `-f` (a file exists), `-d` (a folder exists), `-x` (executable), `-s` (exists and isn't empty).
- Strings: `-z` (empty), `-n` (not empty), `==` and `!=`.
- Numbers: `-eq`, `-ne`, `-lt`, `-le`, `-gt`, `-ge`.

Spaces matter: `[[ -f file ]]` works, and `[[-f file]]` is an error. You'll also see single brackets, `[ ... ]`. They're the older, portable form, with more traps around quoting.

## Combining

```bash
if [[ -d /srv/app ]] && [[ -w /srv/app ]]; then
  echo "ready to deploy"
elif [[ -d /srv/app ]]; then
  echo "folder exists but isn't writable"
else
  echo "no app folder"
fi
```

## Short forms

For one-line checks, `&&` and `||` are often clearer:

```bash
[[ -f "$file" ]] || { echo "missing $file"; exit 1; }
```

## Try it

```bash
for f in /etc/passwd /etc/nope /tmp; do
  if [[ -f $f ]]; then echo "$f: file"; elif [[ -d $f ]]; then echo "$f: folder"; else echo "$f: missing"; fi
done
```

> [!TIP]
> `if` checks an exit code, so any command can be a condition. Use `[[ ]]` for file, string and number tests, with spaces inside the brackets.
