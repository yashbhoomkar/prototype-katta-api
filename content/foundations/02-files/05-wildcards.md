---
title: 'Wildcards: *, ? and [ ] are expanded by the shell'
summary: 'The shell, not the command, turns *.log into a list of file names. Knowing that explains both the power and the surprises.'
is_free: true
published_at: 2026-12-04
---

`rm *.log` looks like an instruction to `rm`: delete everything ending in `.log`. But `rm` never sees the `*`. The shell replaces it before `rm` starts.

## What the shell does

When a word contains `*`, `?` or `[ ]`, the shell treats it as a pattern and replaces it with every matching file name in sorted order. This is called **globbing**.

```bash
ls
echo *.log
```

```text
access.log  app.log  app.log.1  error.log  notes.txt
access.log app.log error.log
```

`echo` received three plain names. `rm *.log` gets the same three, as if you had typed them yourself.

## The three patterns

- `*` matches any run of characters, even none: `app*` matches `app.log` and `app.log.1`.
- `?` matches exactly one character: `app.log.?` matches `app.log.1` but not `app.log.12`.
- `[ ]` matches one character from a set: `log[1-3].txt` matches `log1.txt`, `log2.txt` and `log3.txt`.

Patterns don't match hidden files (names starting with `.`) unless the pattern starts with a dot.

## The two surprises

**No match.** If nothing matches, bash passes the pattern through unchanged, so the command sees a literal `*.gz`:

```bash
ls *.gz
```

```text
ls: cannot access '*.gz': No such file or directory
```

**Patterns meant for the command.** `find` and `grep` take their own patterns. Quote them, so the shell leaves them alone:

```bash
find /var/log -name '*.gz'
```

Without the quotes, the shell might expand `*.gz` against your current folder first.

## Try it

```bash
mkdir -p /tmp/glob && cd /tmp/glob
touch app.log app.log.1 app.log.2 error.log notes.txt
echo *.log
echo app.log.?
echo *.[0-9]
echo *.gz
```

Use `echo` to preview any pattern before you hand it to `rm` or `mv`.

> [!TIP]
> The shell expands wildcards before the command runs. Preview with `echo`, and quote patterns meant for `find` or `grep`.
