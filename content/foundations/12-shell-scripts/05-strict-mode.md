---
title: 'set -euo pipefail: stop at the first error'
summary: 'By default, bash carries on after a failed command. Three options make a script stop instead, before it does damage.'
is_free: true
published_at: 2026-12-04
---

Here's a deploy script with a problem:

```bash
cd /srv/app/releases/$VERSION
rm -rf ./*
tar -xzf /tmp/build.tar.gz
```

If the folder doesn't exist, `cd` fails. Bash prints an error and **keeps going**, so `rm -rf ./*` runs in whatever folder you happened to be in. And if `$VERSION` is empty, it's worse: `cd /srv/app/releases/` **succeeds**, and `rm` wipes every release, including the live one. By default, bash ignores failures and empty values. Three options, and one habit, change that.

## The line

Put it right under the shebang of every script:

```bash
#!/usr/bin/env bash
set -euo pipefail
```

## What each option does

- **`-e`**: exit as soon as any command fails. The failed `cd` stops the script, and `rm` never runs.
- **`-u`**: treat an unset variable as an error, instead of quietly using an empty string. A typo like `$VERISON` stops the script. But `-u` doesn't catch a variable that is set and empty, like `VERSION=`. For that, write `${VERSION:?}`, which stops the script when the value is empty: `cd "/srv/app/releases/${VERSION:?}"`.
- **`-o pipefail`**: a pipeline fails if **any** command in it fails, not just the last one. Without it, `curl https://bad | tar -xz` can count as a success.

## Commands that are allowed to fail

Sometimes a non-zero exit code is a normal answer. `grep` returns 1 when it finds nothing. Make that explicit:

```bash
count=$(grep -c ERROR app.log || true)
if grep -q ERROR app.log; then echo "errors found"; fi
```

Commands used as an `if` condition, or followed by `||`, don't stop the script.

## Optional variables

With `-u`, read an argument that may be missing with a default: `"${1:-}"` is empty instead of an error, and `"${1:?usage: deploy.sh <version>}"` stops with a clear message.

## Knowing where it stopped

Add a trap, so a failure says where it happened:

```bash
set -Eeuo pipefail
trap 'echo "failed at line $LINENO: $BASH_COMMAND" >&2' ERR
```

The extra `-E` passes the trap into functions. Without it, a failure inside a function stops the script silently.

## Try it

```bash
bash -c 'false; echo "still running"'
bash -c 'set -e; false; echo "never printed"'
bash -c 'set -u; echo "$NOPE"'
bash -c 'set -o pipefail; false | true; echo "exit: $?"'
```

> [!TIP]
> Start every script with `set -euo pipefail`. Mark commands allowed to fail with `|| true`, and use `${1:?message}` for required arguments.
