---
slug: v0-5-1
title: v0.5.1 Released
description: Checkpoint v0.5.1 adds a one-line install script for self-hosted servers and fixes large submits on Postgres, the Unreal plugin build, and file watching on Linux.
authors: [mike]
tags: [release]
---

Checkpoint v0.5.1 is out. It's a small release:

- An easier way to stand up a server
- Fixes for problems that turned up when running larger projects
- Fixed Unreal Engine plugin compiler errors

<!-- truncate -->

## One-line server install

Setting up a server no longer means editing config files by hand. On an x86-64 Linux host, run:

```bash
curl -fsSL https://checkpointvcs.com/install.sh | sudo bash
```

The script installs Docker if it's missing, asks for the address your team will use to reach the server, generates the secrets and database password, and starts Checkpoint in `/opt/checkpoint`. Once it reports that Checkpoint is running, open that address in a browser and create your account.

The script serves Checkpoint over plain HTTP, so put it behind a reverse proxy with HTTPS before your team relies on it. The [Quickstart](/docs/quickstart) and [Deploying with Docker Compose](/docs/self-hosting/deploy-docker-compose#install-script) pages cover unattended installs, re-running the script, and [HTTPS and reverse proxies](/docs/self-hosting/deploy-docker-compose#https-and-reverse-proxies). If you'd rather configure everything yourself, the manual Docker Compose setup still works the same way.

## Fixes

- **Large submits on Postgres.** Postgres caps how many values a single query can take, and several queries passed one value per file. Submitting a very large tree (tens of thousands of files) or uploading an artifact with more than a few thousand files could fail with "too many bind variables". Claim settling, file lookups, artifact uploads, and merges now split these queries into batches. Postgres is the default database for the Docker Compose setup, so this affects most v0.5.0 servers.
- **Unreal plugin build.** A string literal with a raw line break in the source control provider stopped the plugin from compiling.
- **File watching on Linux.** On Linux, watching a workspace takes one inotify watch per folder, and big projects can run past the system limit. In v0.5.0 that crashed the daemon, sometimes in the middle of a pull. Now the daemon keeps running, falls back to rescanning the workspace on refresh, and tells you how to raise the limit: a banner in the desktop app, a note in `chk status`, and a line in the daemon log. The fix is two commands:

  ```bash
  echo fs.inotify.max_user_watches=1048576 | sudo tee /etc/sysctl.d/90-checkpoint-inotify.conf
  sudo sysctl --system
  ```

  Checkpoint notices the new limit within a minute, with no restart needed.

## Updated benchmarks

The benchmarks on the [home page](https://checkpointvcs.com) have been re-run. The runs that turned up the Postgres and inotify bugs above are now part of them, so the Checkpoint numbers reflect the default Postgres setup.

## Upgrading

Update your server from the admin panel, or follow [Updates](/docs/self-hosting/updates). The desktop app, daemon, and `chk` CLI check for the new version themselves; have your team update once the server is on v0.5.1. The Unreal plugin comes from the [latest GitHub Release](https://github.com/Incanta/Checkpoint/releases/latest).

As always, if something breaks, collect a log bundle (**Settings, Troubleshooting, Collect logs** in the desktop app, or `chk bug-report`) and attach it to a [GitHub issue](https://github.com/Incanta/Checkpoint/issues). Thanks to everyone who has tried the beta so far!
