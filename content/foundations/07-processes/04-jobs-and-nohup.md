---
title: 'Background jobs, nohup and tmux: work that outlives your session'
summary: 'Run a command in the background, pause and resume it, and keep a long job running after your SSH connection drops.'
is_free: true
published_at: 2026-12-04
---

You start a 40-minute database import over SSH. Your Wi-Fi drops, and the import dies with your session. Three tools stop that from happening again.

## Background jobs

Add `&` to start a command in the background, and keep using your shell:

```bash
./import.sh > import.log 2>&1 &
jobs
```

If something's already running in the foreground, press `Ctrl+Z` to pause it, then `bg` to let it continue in the background, or `fg` to bring it back. `%1` refers to job number 1, so `kill %1` stops it.

But background jobs still belong to your shell. When the SSH session ends, the shell tells its jobs to exit with SIGHUP.

## nohup: ignore the hang-up

```bash
nohup ./import.sh > import.log 2>&1 &
```

`nohup` makes the command ignore SIGHUP, so it keeps running after you log out. Check on it later with `tail -f import.log`. It's the quickest fix, but you can't get back to the program's screen.

## tmux: a session you can come back to

`tmux` runs a terminal session on the server that survives your connection:

```bash
tmux new -s import
./import.sh
```

Press `Ctrl+B`, then `D`, to detach. Log out, go home, SSH back in, and pick up exactly where you were:

```bash
tmux ls
tmux attach -t import
```

For anything long or interactive (migrations, big copies, debugging), start `tmux` first. `screen` is an older tool that does the same job.

## Anything permanent is a service

If a process should always run and restart after a crash or a reboot, it shouldn't live in your session at all. Make it a systemd service, covered in the next module.

## Try it

```bash
sleep 600 &
jobs
sleep 700
```

Press `Ctrl+Z`, type `bg`, then `jobs` again. Then try `tmux new -s demo`, run `top`, press `Ctrl+B` then `D`, and finally `tmux attach -t demo`.

> [!TIP]
> `&` for quick background work, `nohup` to survive logout, `tmux` to come back to it, and systemd for anything that must always run.
