---
title: 'The shell is just a program'
summary: 'The terminal draws text; the shell reads your commands and runs them. Knowing which is which explains most of what follows.'
is_free: true
published_at: 2026-12-04
---

When you SSH into a server and see a blinking prompt, two different programs are working together. Most confusion about the command line comes from mixing them up.

## The terminal and the shell

The **terminal** is the window. It draws characters, handles your keyboard and scrolls. That's all it does.

The **shell** is a program running inside it. It prints a prompt, reads the line you type, works out what you meant, and starts other programs for you. On most Linux servers that shell is `bash`. On a Mac it's usually `zsh`.

You can check which one you're in. `$SHELL` is your login shell, the one set for your account. `ps -p $$` shows the shell actually running right now:

```bash
echo $SHELL
ps -p $$
```

```text
/bin/bash
    PID TTY          TIME CMD
  48211 pts/0    00:00:00 bash
```

`$$` is the process ID of the shell itself. So the shell is an ordinary process with a PID, like your web server or your database.

## Why it matters

Because the shell is a program, it has its own rules. It expands `*` into file names. It replaces `$HOME` with a path. It splits your line on spaces. All of that happens **before** the command you typed even starts. When a command "does something strange", it's often the shell that changed what the command received.

It also means you can start a shell inside a shell. Type `bash`, and you're in a new one. Type `exit`, and you're back.

## Try it

```bash
echo $SHELL
bash
ps -p $$
exit
ps -p $$
```

Watch the PID change when you enter the inner shell, then change back when you leave it.

> [!TIP]
> The terminal shows text. The shell interprets it. When a command surprises you, ask what the shell did to the line first.
