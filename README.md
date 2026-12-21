<div align="center">

<h1>❯ AW Desktop</h1>

<p><strong>Your AW workspaces, one window away.</strong><br>
A native desktop app for <a href="https://github.com/fredericowu/aw-workspace">AW Workspace</a>: sign in once,
open a hosted workspace, or run one on your own machine.</p>

<p>
<a href="https://github.com/fredericowu/aw-desktop/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/fredericowu/aw-desktop?style=for-the-badge&color=f5a623&labelColor=111318"></a>
<img alt="Platforms: macOS and Windows" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows-f5a623?style=for-the-badge&labelColor=111318">
<img alt="Built with Electron" src="https://img.shields.io/badge/built%20with-Electron-f5a623?style=for-the-badge&labelColor=111318">
<img alt="TypeScript and React" src="https://img.shields.io/badge/TypeScript-React-f5a623?style=for-the-badge&labelColor=111318">
</p>

<p><a href="https://github.com/fredericowu/aw-desktop/releases/latest"><strong>Download the latest release</strong></a></p>

<img src="docs/screenshots/sign-in.png" alt="AW Desktop sign-in: email, password and Continue with Google" width="300">
&nbsp;&nbsp;
<img src="docs/screenshots/sandbox-picker.png" alt="Workspace picker with Local and Cloud sections" width="300">

</div>

## What it is

AW Desktop is a thin, native shell around the real AW workspace UI. There is no custom dashboard to learn: after
you sign in, the window loads your workspace exactly as it runs in the browser, with the app handling the parts a
browser can't.

## Features

| | |
|---|---|
| **One sign-in** | Email and password, or **Continue with Google** through your system browser. **Forgot password?** sends a one-time email code. |
| **Local and cloud in one picker** | **Local** workspaces run on this machine, **Cloud** workspaces are hosted. Switch any time with **Workspace → Switch Workspace…** (⌘⇧W on Mac, Ctrl+Shift+W on Windows). |
| **Runs a workspace on your machine** | A bundled container engine (Podman) means nothing else to install. Create a local workspace and the app sets it up for you. |
| **Checks before it creates** | A silent preflight verifies the engine and free disk space. If something is short, you get a plain message with the exact shortfall instead of a half-built workspace. |
| **Upgrade on your terms** | A local workspace keeps the core it was created with. When a newer one ships, the row offers **Upgrade workspace** after a confirmation, with rollback if anything fails. |
| **Disk space, handled** | A low-storage notice appears before you hit a wall, and **Settings → About → Grow disk** enlarges the engine disk from the app (macOS). |
| **Your session stays safe** | Sessions are stored through the OS keychain (Electron `safeStorage`). If the keychain is unavailable, you see a warning and the session lives in memory only. |
| **Pop-outs are real windows** | The workspace's "open in external window" button opens a separate native window, signed in and on the same session. Links to other sites still open in your system browser. |
| **Stays current** | Packaged builds update themselves from GitHub Releases. |

## Install

Get the installer for your platform from the [latest release](https://github.com/fredericowu/aw-desktop/releases/latest).

**Requirements**

- **Mac:** Apple Silicon (M1 or later) with at least 8 GB of memory. Intel Macs
  are not supported.
- **Windows:** a 64-bit (x64) PC with at least 8 GB of memory, with WSL
  (Windows Subsystem for Linux) enabled and the built-in OpenSSH client
  installed. AW Desktop tells you if either is missing and shows how to fix it.

| Platform | Download | Install |
|---|---|---|
| macOS (Apple Silicon) | `AW-Desktop-<version>-arm64.dmg` | Open the `.dmg` and drag **AW Desktop** to **Applications**. |
| Windows | `AW-Desktop-Setup-<version>.exe` | Run the installer. |

> **Unsigned builds.** Until signing credentials are configured for a release, macOS shows an "unidentified
> developer" warning (right-click, then **Open**) and Windows shows SmartScreen (**More info**, then **Run
> anyway**). The release notes say which applies to each build. Details are in [Releasing](docs/development.md#releasing-macos--windows).

## Quick start

1. Open **AW Desktop** and sign in.
2. Pick a workspace under **Local** or **Cloud** to open it.
3. To run one on this machine, choose **Local → + Create new workspace**, name it and create it. The first
   setup downloads the engine image, so allow a few minutes.

## Get help

Something not working? In the app, copy the diagnostics from the error
message and send them along, or open an issue on this repository.

## For contributors

Building from source, the release process, the e2e harness and the README
screenshot capture (`e2e/readme-shots.mjs`) are in [docs/development.md](docs/development.md).

Design and internals live in aw-workspace's
[docs/design](https://github.com/fredericowu/aw-workspace/tree/master/docs/design):

- [Architecture and auth flow](https://github.com/fredericowu/aw-workspace/blob/master/docs/design/aw-desktop-architecture.md)
- [Upgrading an existing local workspace](https://github.com/fredericowu/aw-workspace/blob/master/docs/design/aw-desktop-workspace-upgrade.md)
- [Engine disk size and the grow-disk bridge](https://github.com/fredericowu/aw-workspace/blob/master/docs/design/aw-desktop-engine-disk.md)
- [Install readiness and storage recovery](https://github.com/fredericowu/aw-workspace/blob/master/docs/design/aw-desktop-engine-storage.md)
- [ADR 0001: managed, bundled engine](https://github.com/fredericowu/aw-workspace/blob/master/docs/design/aw-desktop-adr-0001-managed-bundled-engine.md)
