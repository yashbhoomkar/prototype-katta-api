---
title: "stdin, stdout and stderr: every program's three streams"
summary: 'Every process starts with an input and two outputs, numbered 0, 1 and 2. Errors travel separately from normal output.'
is_free: true
published_at: 2026-12-04
---

Every program on Linux starts with three open channels. Most of the time you don't notice them, because all three are connected to your terminal. Once you can tell them apart, redirection and pipes make sense.

## The three streams

- **stdin**, number 0: where the program reads input. By default, your keyboard.
- **stdout**, number 1: where it writes normal output. By default, your screen.
- **stderr**, number 2: where it writes errors and warnings. Also your screen, by default.

The numbers are **file descriptors**: small integers a process uses to refer to its open files. 0, 1 and 2 are always these three.

## Seeing that they're separate

```bash
ls /etc/hostname /nope
```

```text
ls: cannot access '/nope': No such file or directory
/etc/hostname
```

Both lines look the same on screen, but they travelled on different streams. Send stdout to a file, and only the error is left on screen:

```bash
ls /etc/hostname /nope > out.txt
```

```text
ls: cannot access '/nope': No such file or directory
```

```bash
cat out.txt
```

```text
/etc/hostname
```

The error still reached the screen. The file holds only the normal output.

## Why the split is useful

Keeping errors separate means a script can save its results to a file and still show you what went wrong. It means a pipeline passes data to the next command without mixing in warnings. And it's why a cron job "prints nothing" into its log while its errors vanish somewhere else, until you redirect stream 2 as well.

## Try it

```bash
cd /tmp
ls /etc/hostname /nope > out.txt
ls /etc/hostname /nope 2> err.txt
cat out.txt err.txt
ls -l /proc/$$/fd
```

The last line shows your shell's own open file descriptors: 0, 1 and 2, all pointing at your terminal.

> [!TIP]
> Normal output is stream 1, errors are stream 2. They look the same on screen but can be sent to different places.
