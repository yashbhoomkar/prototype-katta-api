---
title: 'Links and inodes: hard links and symbolic links'
summary: 'A file name is only a pointer to an inode. That one idea explains hard links, symlinks and how atomic release switches work.'
is_free: true
published_at: 2026-12-04
---

A file name isn't the file. It's a label that points at the file's real record on disk, called an **inode**. Once you see that, links stop being mysterious.

## The inode

The inode holds everything about the file except its name: size, owner, permissions, times, and where the data sits on disk. A directory is just a list of names, each pointing to an inode number:

```bash
ls -i app.log
stat app.log
```

```text
1310722 app.log
  File: app.log
  Size: 4821   Blocks: 16   IO Block: 4096   regular file
 Inode: 1310722   Links: 1
```

## Hard links: a second name

```bash
ln app.log app-copy.log
ls -i app.log app-copy.log
```

Both names show the same inode number. There's only one file, with two names. Delete one, and the data stays, because the other name still points to it. Data is freed only when the last name is gone and no program has the file open.

Hard links can't cross disks, and they can't point at folders.

## Symbolic links: a signpost

```bash
ln -s /srv/app/releases/v42 /srv/app/current
ls -l /srv/app/current
```

```text
lrwxrwxrwx 1 deploy deploy 21 Dec  4 09:12 current -> /srv/app/releases/v42
```

A **symlink** is a tiny file that stores a path. It can point anywhere, including folders and other disks. If the target is deleted, the link breaks, and it points at nothing.

## Where you'll use it

Many deploy setups keep each release in its own folder and point a `current` symlink at the live one. Switching or rolling back is just repointing the link:

```bash
ln -sfn /srv/app/releases/v43 /srv/app/current
```

## Try it

```bash
cd /tmp && echo hello > a.txt
ln a.txt hard.txt && ln -s a.txt soft.txt
ls -li a.txt hard.txt soft.txt
rm a.txt
cat hard.txt
cat soft.txt
```

The hard link still reads `hello`. The symlink is broken.

> [!TIP]
> A name points to an inode. A hard link is another name for the same inode; a symlink is a small file that stores a path.
