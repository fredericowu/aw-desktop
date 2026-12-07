# AW Desktop

**Your AW workspace, running on your own computer.**

AW Desktop is the native app for macOS and Windows that gives you a private
[AW workspace](https://github.com/fredericowu/aw-workspace) without setting up
servers, containers or terminals. Install it, sign in, press **Create new
workspace**, and a few minutes later your workspace opens in its own window.

![Sign in to AW Desktop](docs/screenshots/login.png)

## What you get

- **A workspace of your own, on your machine.** Your data, your apps and your
  secrets stay on your computer. Nothing is uploaded to run it.
- **One-click setup.** AW Desktop prepares everything a workspace needs in the
  background and shows plain-language progress while it does. You can leave the
  window open and keep working.
- **Several workspaces side by side.** Keep a workspace per project, client or
  experiment. Start, stop and remove each one independently from the picker.
- **The full AW workspace UI.** The window you open is the real workspace: the
  same apps, agents, knowledge base and tools you get anywhere else.
- **Sign in your way.** Email and password, a one-time email code (also how you
  recover a forgotten password), or Continue with Google.
- **Stays up to date.** The app updates itself. Existing workspaces are never
  changed behind your back: when a newer workspace version is available, the
  workspace shows **Upgrade workspace** and asks before doing anything. Your
  data and installed apps are kept, and if an upgrade fails it is rolled back
  automatically.
- **Room to grow.** On macOS, a workspace's disk can be enlarged from
  Settings > About when you start running low on space, and AW Desktop warns
  you before you run out.
- **Cloud workspaces: coming soon.** Hosted workspaces will appear next to your
  local ones in the same picker.

## Your workspaces at a glance

![The workspace picker](docs/screenshots/picker.png)

Every workspace shows whether it is running, can be started, or has an upgrade
waiting. Opening one takes a click.

## Install

**Requirements**

- **Mac:** Apple Silicon (M1 or later) with at least 8 GB of memory. Intel Macs
  are not supported.
- **Windows:** a 64-bit (x64) PC with at least 8 GB of memory, with WSL
  (Windows Subsystem for Linux) enabled and the built-in OpenSSH client
  installed. AW Desktop tells you if either is missing and shows how to fix it.

**Steps**

1. Download the installer for your system from the
   [latest stable release](https://github.com/fredericowu/aw-desktop/releases/latest):
   a `.dmg` for macOS, or the installer `.exe` for Windows.
2. Open it and follow the prompts.
3. Launch **AW Desktop**, sign in or create an account, and create your first
   workspace.

Creating a workspace needs some free disk space (about 25 GiB on a Mac, 15 GiB
on Windows). AW Desktop checks this before it starts and tells you plainly if
anything needs your attention, with a one-click way to free up space.

## Get help

Something not working? In the app, copy the diagnostics from the error
message and send them along, or open an issue on this repository.

## For contributors

Building from source, the release process and engineering notes are in
[docs/development.md](docs/development.md).
