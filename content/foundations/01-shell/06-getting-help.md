---
title: 'Getting help on the machine: --help, man and apropos'
summary: "The answer is usually already on the server. --help for a quick reminder, man for the full manual, apropos when you don't know the name."
is_free: true
published_at: 2026-12-04
---

You're on a server with no browser, and you can't remember whether it's `tar -xzf` or `tar -zfx`. You don't need to search the web. The documentation is already installed.

## --help: the quick reminder

Most commands print a short summary of their options:

```bash
ls --help | head -20
```

It's fast, and it describes the exact version installed on this machine. That matters, because flags differ between Linux and macOS, and between old and new releases.

## man: the full manual

`man` opens the complete manual page:

```bash
man tail
```

It opens in a pager. Press `/` and type a word to search, `n` for the next match, and `q` to quit. Most pages follow the same layout: NAME, SYNOPSIS, DESCRIPTION and OPTIONS. Many end with EXAMPLES, so jump there first with `/EXAMPLES`.

Manual pages are numbered by section. Section 1 is commands, 5 is file formats and 8 is admin commands. So `man 5 crontab` shows the file format, while `man crontab` shows the command.

## apropos: when you don't know the name

If you know what you want to do but not which command does it, search the manual descriptions:

```bash
apropos "space usage"
```

```text
df (1)               - report file system space usage
du (1)               - estimate file space usage
```

## help: for shell builtins

Builtins like `cd`, `export` and `read` are part of the shell, so they're documented in the shell itself:

```bash
help cd
```

## Try it

```bash
grep --help | grep -- -i
man grep
apropos compress
help export
```

In `man grep`, type `/-v` and press Enter to find the option that inverts a match.

> [!TIP]
> `--help` to remember, `man` to understand, `apropos` to discover. All three describe the version on this machine.
