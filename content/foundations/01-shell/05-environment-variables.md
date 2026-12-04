---
title: 'Environment variables: settings a program inherits'
summary: "A shell variable stays in your shell; an exported one is copied into every program you start. That's how apps get their config."
is_free: true
published_at: 2026-12-04
---

Your app reads `DATABASE_URL` and `PORT` from somewhere. That somewhere is the environment, a small set of named values every process carries and hands down to the processes it starts.

## Two kinds of variables

Setting a variable in the shell makes it visible to the shell only:

```bash
GREETING=hello
bash -c 'echo "child sees: $GREETING"'
```

```text
child sees:
```

The child process got nothing. To pass a variable down, **export** it:

```bash
export GREETING=hello
bash -c 'echo "child sees: $GREETING"'
```

```text
child sees: hello
```

Exported variables form the environment. Every program you start gets a **copy**. A child can change its copy, but it can never change its parent's. That's why a script that runs `export` can't change the shell you ran it from.

## Reading the environment

```bash
env | sort | head
echo "$HOME $USER $PATH"
```

`env` lists everything exported. You'll recognise `HOME`, `USER`, `PATH`, `LANG` and `SHELL`.

## Setting a variable for one command

Put the assignment in front of the command, and it applies to that command only:

```bash
PORT=8080 NODE_ENV=production node server.js
```

This is the usual way to configure apps without hard-coding values. systemd services and Docker containers do the same thing with their `Environment=` and `-e` settings.

## Try it

```bash
export DEPLOY_ENV=staging
bash -c 'echo $DEPLOY_ENV'
DEPLOY_ENV=prod bash -c 'echo $DEPLOY_ENV'
echo $DEPLOY_ENV
```

The middle line overrides the value for one command only. Your shell still says `staging`.

> [!TIP]
> Export a variable to hand it to the programs you start. Children get a copy; nothing flows back up to the parent.
