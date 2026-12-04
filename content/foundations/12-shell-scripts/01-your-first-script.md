---
title: 'Your first script: shebang, chmod +x and arguments'
summary: 'A script is a text file of commands. Add a first line that names the shell, make it executable, and read its arguments.'
is_free: true
published_at: 2026-12-04
---

The third time you type the same five commands, it's time for a script. A shell script is just those commands in a file, with two small additions.

## The file

Create `check.sh`:

```bash
#!/usr/bin/env bash
echo "Host: $(hostname)"
echo "Load: $(cut -d' ' -f1 /proc/loadavg)"
df -h /
```

The first line is the **shebang**. It tells the system which program should run the file: here, `bash`, found through `PATH`. Without it, the script may run under a different shell, with different rules.

`$(...)` runs a command and puts its output in place. That's how `hostname` ends up inside the message.

## Making it runnable

```bash
chmod +x check.sh
./check.sh
```

`chmod +x` sets the execute permission. The `./` is needed because the current folder isn't in `PATH`. That's deliberate, so a file named `ls` in some folder can't take over the real `ls`.

## Arguments

Scripts get their arguments in numbered variables:

```bash
#!/usr/bin/env bash
service="$1"
lines="${2:-20}"
echo "Last $lines lines from $service"
journalctl -u "$service" -n "$lines" --no-pager
```

```bash
./logs.sh nginx 50
./logs.sh nginx
```

- `$1`, `$2` and so on are the arguments. `$0` is the script's own name.
- `$#` is how many arguments were given, and `"$@"` is all of them, each kept intact.
- `${2:-20}` means "use `$2`, or 20 if it's missing". It's an easy way to give an argument a default.

Quote every variable, as in the quoting lesson, so a value with a space stays a single argument.

## Where to keep scripts

Put your own scripts in `~/bin` or `/usr/local/bin`. Both are usually in `PATH`, so you can run them from anywhere, by name.

## Try it

```bash
printf '#!/usr/bin/env bash\necho "hello, ${1:-world}"\n' > /tmp/hi.sh
/tmp/hi.sh
chmod +x /tmp/hi.sh
/tmp/hi.sh
/tmp/hi.sh deploy
```

The first run fails with "Permission denied", until `chmod +x`.

> [!TIP]
> Start with `#!/usr/bin/env bash`, `chmod +x` the file, read arguments from `"$1"`, and give defaults with `${1:-value}`.
