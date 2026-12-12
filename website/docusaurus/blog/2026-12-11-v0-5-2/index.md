---
slug: v0-5-2
title: v0.5.2 Released
description: Checkpoint v0.5.2 is a performance release. In our 52.8 GB benchmark, the initial submit takes half as long as in v0.5.1, and a full pull takes a third less time.
authors: [mike]
tags: [release]
---

Checkpoint v0.5.2 is out, and it's all about speed. In our benchmark, submitting a large project for the first time takes half as long as it did in v0.5.1, and pulling it into a fresh workspace takes a third less time.

<!-- truncate -->

## The numbers

The benchmark uses Project Titan, an Unreal Engine project with about 194,000 files totaling 52.8 GB. The client and server are separate cloud machines, each with 4 vCPUs and 16 GB of RAM.

|                | v0.5.1  | v0.5.2 | Time saved |
| -------------- | ------- | ------ | ---------- |
| Initial submit | 12m 37s | 6m 10s | 51%        |
| Full pull      | 6m 8s   | 4m 6s  | 33%        |

Checkpoint's full pull is now faster than Perforce's (5m 37s). Lore is still ahead on the initial submit (3m 56s) and slightly ahead on the pull (3m 59s). The full comparison is on the [home page](https://checkpointvcs.com/#performance).

While these numbers are in more extreme scenarios that you won't see much of a difference in everyday work, it showcases Checkpoint's tech that you will feel slightly when using other systems.

## Upgrading

Update your server from the admin panel, or follow [Updates](/docs/self-hosting/updates). The desktop app, daemon, and `chk` CLI check for the new version themselves. Nearly all of the speedup is on the client side, so make sure your whole team updates, not just the server. The Unreal plugin has no functional changes since v0.5.1.

As always, if something breaks, collect a log bundle (**Settings, Troubleshooting, Collect logs** in the desktop app, or `chk bug-report`) and attach it to a [GitHub issue](https://github.com/Incanta/Checkpoint/issues). If a submit or pull is slower than you'd expect, I'd like to hear about that too!
