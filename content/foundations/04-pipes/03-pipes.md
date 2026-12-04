---
title: "Pipes: one command's output is the next one's input"
summary: 'The | symbol connects stdout of one command to stdin of the next, so small tools combine into answers.'
is_free: true
published_at: 2026-12-04
---

Linux tools are deliberately small. One prints lines, one filters them, one counts. The pipe, `|`, is what turns them into something powerful.

## How a pipe works

```bash
grep '" 500 ' access.log | wc -l
```

The shell starts both commands at the same time and connects them. Everything `grep` writes to stdout flows straight into the stdin of `wc`. There's no temporary file. `wc -l` counts the lines it receives, so you get the number of requests that failed with a 500. The `"` ties the match to the status code, which follows the quoted request in each line.

Only stdout goes through the pipe. Errors, on stderr, still go to your screen. If you need them in the pipe too, use `2>&1 |`.

## Building a pipeline step by step

Questions about a server are usually a chain of small steps. Build the chain one command at a time, checking the output as you go:

```bash
cat access.log | head
awk '{print $1}' access.log | head
awk '{print $1}' access.log | sort | uniq -c | sort -rn | head -5
```

The last line answers "which five IP addresses sent the most requests?" Each step does one job: take the first column, sort it, count duplicates, sort by count, take the top five.

## Pipes run at the same time

Every command in a pipeline runs at once, passing data along as it arrives. That's why `tail -f app.log | grep ERROR` works on a live log, and why piping into `head` stops early: once `head` has its lines, it exits and the commands before it are stopped.

## The exit code

A pipeline's exit code is the **last** command's. So `false | true` counts as success. In scripts, `set -o pipefail` makes the pipeline fail if any step fails, which is covered in the scripting module.

## Try it

```bash
ps aux | wc -l
ps aux | grep -v grep | grep sshd
cut -d: -f7 /etc/passwd | sort | uniq -c | sort -rn
```

The last line counts how many accounts use each shell.

> [!TIP]
> Build pipelines one step at a time and check the output at each step. Only stdout flows through `|`.
