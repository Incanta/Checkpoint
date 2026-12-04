---
slug: public-beta-v0-5-0
title: Public Beta! v0.5.0 Released
description: Checkpoint v0.5.0 is out, and with it the public beta. Small teams can now self-host Checkpoint and use it day to day for projects full of large binary files.
authors: [mike]
tags: [announcement, release]
---

Checkpoint v0.5.0 is out, and with it, the public beta. Until today, the only person using Checkpoint was me. Starting now, any small team can self-host it and put it to work on real projects.

<!-- truncate -->

## What is Checkpoint?

Checkpoint is a version control system built for media-heavy work: games, film, product design, architecture, and anything else where the files that matter most are large binaries. I built Checkpoint because I wanted something that was fast, free (as in money and beer), and modern for Unreal game development. You'll find inspirations by Git, Perforce, and PlasticSCM throughout Checkpoint's apps. Checkpoint doesn't completely reinvent version control; you'll find it pretty similar to workflows you already use.

Checkpoint has no seat licenses and no ads, but it still comes with all the bells and whistles. It also benchmarks competitively. I find it useful and I hope you will too!

Thanks Dan Engelbrecht for authoring [longtail](https://github.com/DanEngelbrecht/longtail), the storage engine that makes Checkpoint possible.

## What's in v0.5.0

This first release covers the whole day-to-day loop:

- **Large files as first-class citizens.** Content is chunked, deduplicated, and compressed, with no artificial file size limits.
- **Checkouts and locking.** Claim a binary file before you edit it so nobody else changes it at the same time, while text files merge automatically.
- **Pending changelists.** Group your work into separate changelists and submit each on its own, Perforce-style, with staging and partial staging of text files.
- **Branches and merge requests.** Mainline, release, and feature branches, with reviews and merging in the web app.
- **Team Sync.** Sync to any changelist, use precompiled binaries from CI, run local build steps, and see build status per changelist. Read more in the [Team Sync guide](/docs/guides/team-sync).
- **Integrations.** Artifacts and CI badges, linked repos, issue tracker links, and an [Unreal Horde integration](/docs/horde).
- **A client for everyone.** A desktop app, the `chk` CLI, a web app, a VS Code extension, and an Unreal Editor plugin, on Windows, macOS, and Linux.
- **Self-hosted, your storage.** Run the server with Docker Compose and keep your files on its disk, on any S3-compatible store, or on Cloudflare R2. Server updates install from the admin panel.

## What "beta" means

Checkpoint is ready for small teams to try out, but it is still beta software. Expect bugs and rough edges, expect frequent releases, and **keep [backups](/docs/self-hosting/backups) of your server**. However, I've been trying to smooth out those rough edges by dogfooding Checkpoint the last 3 months on my own games. A few things aren't supported yet; check the [Public Beta page](/docs/getting-started/beta) to read more about the known limitations so you can plan around them.

**I'm looking for feedback from teams of 5+ people!** If you're a team of 5+ people and you're loving or hating Checkpoint, [send me an email](mailto:mike@incanta.dev) to let me know how your experience is!

## Get started

1. Follow the [Quickstart](/docs/quickstart) to run a server with Docker Compose.
2. [Download](https://checkpointvcs.com/download) the desktop app for your team.
3. Read [Concepts](/docs/getting-started/concepts) for a tour of workspaces, changelists, branches, and checkouts.

## Tell us what breaks

Bug reports are the most valuable thing you can give us right now. When something goes wrong, collect a log bundle (**Settings, Troubleshooting, Collect logs** in the desktop app, or `chk bug-report` on the command line) and attach it to a [GitHub issue](https://github.com/Incanta/Checkpoint/issues). Questions, ideas, and feedback are welcome in [GitHub Discussions](https://github.com/Incanta/Checkpoint/discussions).

Thank you for trying Checkpoint. I can't wait to see what you build with it.
