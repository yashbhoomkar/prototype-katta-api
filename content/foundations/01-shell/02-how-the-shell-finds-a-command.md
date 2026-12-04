---
title: 'How the shell finds a command: PATH'
summary: 'Type ls and the shell searches a list of folders for a program called ls. That list is PATH, and it explains every "command not found".'
is_free: true
published_at: 2026-12-04
---

You type `ls` and press Enter. Nowhere did you say where `ls` lives. So how does the shell find it?

## The search

Most commands are just files on disk. `ls` is a program in `/usr/bin`. The shell finds it by searching a list of folders, in order, and running the first match. That list lives in a variable called `PATH`:

```bash
echo $PATH
```

```text
/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
```

The folders are separated by colons. The shell checks `/usr/local/bin` first, then `/usr/bin`, and so on.

## Asking where a command comes from

`type` tells you exactly what the shell will run:

```bash
type ls
type cd
type ll
```

```text
ls is /usr/bin/ls
cd is a shell builtin
ll is aliased to `ls -alF'
```

Three different answers. `ls` is a file found through `PATH`. `cd` is built into the shell, because a separate program couldn't change the shell's own folder. `ll` is an alias, a shortcut someone defined.

## "Command not found"

That message means the shell searched every folder in `PATH` and found nothing. Either the program isn't installed, or it's installed somewhere `PATH` doesn't include. A tool installed in `/opt/tool/bin` is invisible until you add that folder:

```bash
export PATH="$PATH:/opt/tool/bin"
```

The order matters too. If two folders hold a program with the same name, the earlier one wins. That's how a second copy of `python` or `node` quietly takes over.

## Try it

```bash
type ls cd echo
which -a python3
echo $PATH | tr ':' '\n'
```

The last line prints one folder per line, which is much easier to read.

> [!TIP]
> When the wrong version of a tool runs, or none runs at all, start with `type <name>` and `echo $PATH`.
