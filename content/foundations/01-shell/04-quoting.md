---
title: 'Quoting: why "$file" needs its quotes'
summary: 'The shell splits words on spaces and expands $ and *. Single quotes stop all of it, double quotes stop most of it.'
is_free: true
published_at: 2026-12-04
---

A script works for months, then deletes the wrong files the day someone uploads `Q3 report.pdf`. The cause is almost always one missing pair of quotes.

## The shell rewrites your line

Before a command runs, the shell changes the line you typed. It replaces `$name` with the variable's value, expands `*` into matching file names, and then splits the result on spaces into separate arguments.

```bash
file="Q3 report.pdf"
rm $file
```

```text
rm: cannot remove 'Q3': No such file or directory
rm: cannot remove 'report.pdf': No such file or directory
```

The variable held one name, but after splitting, `rm` received two. With an unlucky file name, one of those could be something you wanted to keep.

## Double quotes

Double quotes keep the text together as **one** argument, but still replace variables:

```bash
rm "$file"
echo "Deploying to $HOST"
```

This is the rule worth memorising: put double quotes around every variable you use, unless you have a reason not to.

## Single quotes

Single quotes stop everything. No variables, no `*`, no splitting. What you type is exactly what the command gets:

```bash
echo 'Cost: $5 * 2'
grep 'error: .*timeout' app.log
```

Use them for patterns and literal text, especially regular expressions full of `$` and `*`.

## Try it

```bash
cd /tmp
touch "a b.txt"
f="a b.txt"
ls $f
ls "$f"
echo "home is $HOME"
echo 'home is $HOME'
```

The first `ls` fails because it looks for two files. The second finds one.

> [!TIP]
> Double quotes for variables, single quotes for literal text. An unquoted variable is a bug waiting for a file name with a space.
