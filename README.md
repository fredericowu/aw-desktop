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
| **Stays current** | Packaged builds update themselves from GitHub Releases. |

## Install

Get the installer for your platform from the [latest release](https://github.com/fredericowu/aw-desktop/releases/latest).

| Platform | Download | Install |
|---|---|---|
| macOS (Apple Silicon) | `AW-Desktop-<version>-arm64.dmg` | Open the `.dmg` and drag **AW Desktop** to **Applications**. |
| Windows | `AW-Desktop-Setup-<version>.exe` | Run the installer. |

> **Unsigned builds.** Until signing credentials are configured for a release, macOS shows an "unidentified
> developer" warning (right-click, then **Open**) and Windows shows SmartScreen (**More info**, then **Run
> anyway**). The release notes say which applies to each build. Details are in [Releasing](#releasing-macos--windows).

## Quick start

1. Open **AW Desktop** and sign in.
2. Pick a workspace under **Local** or **Cloud** to open it.
3. To run one on this machine, choose **Local → + Create new workspace**, name it and create it. The first
   setup downloads the engine image, so allow a few minutes.

---

# Developer documentation

Everything below is for people building, testing, releasing or operating AW Desktop.

## Design

Native shell for **aw-workspace**: a signed, notarized, auto-updating Electron thin client. Its main window is a
Chromium `BrowserWindow` loading the hosted workspace UI **unmodified**, at `https://<slug>.workspace.<apex>`.
Native (local) screens exist only for splash, login/signup, and the workspace picker.

Design doc: Kanban card `4175bf3b-9510-8104-8c21-f5008b4d708b` ("Productize AW Workspace: Mac installer Phase 1,
architecture/build plan"). This repo implements that design; read the card before changing the shape of auth, session
handoff, or the window model.

## Architecture

- `src/main/` — main process: window lifecycle (`windows.ts`), the
  aw-backend identity client (`apiClient.ts`), encrypted session storage via
  Electron `safeStorage` (`authStore.ts`), cookie injection into the shell
  window's session (`cookie.ts`), the Google SSO custom-scheme handoff
  (`oauth.ts`), and `electron-updater` wiring (`updater.ts`).
- `src/preload/` — exposes a minimal `window.aw` bridge
  (`src/shared/types.ts#AwBridge`) to the **auth window only**. It is never
  attached to the shell window that renders the real workspace UI.
- `src/renderer/` — the local screens (splash, login/signup/forgot-password,
  workspace picker), Vite + React + TS. Visual identity ("Signal Amber",
  Inter, the "❯ aw" wordmark) is reused from the UX-Proto click-through at
  project `aw-desktop-app` (card `4175bf3b-9510-81a8-9917-dce61a9ff908`), not
  invented here.

### Auth flow

Login/signup/forgot-password run entirely in the **main process**, not the
renderer — a renderer-origin `fetch()` silently drops the backend's
`SameSite=Lax` cookie, which is exactly the native-app auth bug this design
calls out. The main process:

1. Calls `aw-backend`'s existing identity endpoints directly
   (`/api/identity/login`, `/api/signup`, `/api/identity/refresh`,
   `/api/identity/me`, `/api/identity/email-code/{start,verify}`).
2. Persists the returned JWT via `safeStorage` (Keychain-backed).
3. Injects it as the `aw_id_jwt` cookie into the shell window's session,
   matching `_issue_identity_cookie`/`_cookie_domain_for` in aw-backend
   attribute-for-attribute, so the workspace SPA's own
   `/api/auth/status` gate passes with zero UI changes.
4. Google SSO opens the **system browser** (Google rejects embedded
   webviews) on `/api/identity/google/start?client=mac`, and receives the
   one-time code back on the `awdesktop://auth` custom scheme — see
   "Backend dependency" below.
5. Forgot-password reuses the same passwordless email-code login console
   already has — there is no separate password-reset flow (Frederico's
   2026-11-13 decision on the design card).

### Backend dependency — NATIVE_CLIENTS

The Google SSO handoff needs exactly one change on `aw-backend`:
`"mac": "awdesktop://auth"` added to `NATIVE_CLIENTS` in
`src/api/native_oauth_handoff.py`. Shipped alongside this scaffold as a
separate PR against `fredericowu/aw-backend` (that repo is PR-first); until
it merges, the Google SSO button will open the browser but the sign-in
sheet will never come back (a wrong/missing scheme doesn't error — see that
file's own warning).

## Running locally (unsigned)

```bash
npm install
npm run dev
```

Points at `https://api.aw.tekflox.com` and `*.workspace.aw.tekflox.com` by
default. Override with:

```bash
AW_DESKTOP_APEX=your-dev-apex.example.com npm run dev
```

## Building a local, unsigned package

```bash
npm run dist
```

Produces an **unsigned** `.app`/`.dmg` under `dist/` — fine for local
testing, not for distribution (macOS Gatekeeper will refuse an unsigned,
unnotarized app on another machine).

## Bundling the workspace UI

`npm run dist` / the release workflow bundle the workspace UI via
`scripts/fetch-ui.sh`, which fetches the **public**
`fredericowu/aw-workspace-ui` anonymously (no token, no secret) at the **pinned
full commit SHA in `scripts/ui-ref`** (the script fails if it is missing or
malformed), so a tag determines the bundled UI. Bump the ref with a PR when the
desktop needs a newer UI. The script also writes `build-info.json` into the
packaged resources (desktop commit, tag, UI commit, workflow run id). Set
`AW_UI_SRC=/path/to/aw-workspace-ui` to reuse a local checkout (skips the pin), or
`AW_UI_REPO_TOKEN` only if you point it at a private fork.

## README screenshots

`e2e/readme-shots.mjs` captures `sign-in.png` and `sandbox-picker.png` into the work directory's `shots/`
subdirectory, using the packaged app and `e2e/mock-backend.mjs` (start the mock as in the harness section below).
Copy those two files to `docs/screenshots/` to update the README images.

Run it **only on a Mac, with `HOME` pointed at a scratch directory** (no `~/.awd`, no `local-workspaces.json`) and a
fresh `--user-data-dir` (the script sets one under the work directory). Never launch a second instance on the owner's
own profile: it stops that profile's engine VM. If one is left running, end it with `kill -9`.

```bash
SCRATCH=/path/to/scratch   # becomes HOME for the app
WORK=/path/to/work         # screenshots land in "$WORK/shots"
PORT=8455                  # the port the mock backend listens on
HOME="$SCRATCH" NODE_TLS_REJECT_UNAUTHORIZED=0 node e2e/readme-shots.mjs "dist/mac-arm64/AW Desktop.app" "$WORK" "$PORT"
```

## E2E harness (packaged app, macOS)

`e2e/run.mjs` drives the real packaged `AW Desktop.app` through Playwright
`_electron` against `e2e/mock-backend.mjs`. Its only extra dependency,
`playwright-core`, is a devDependency, so a clean `npm ci` is enough
(no browser download needed, Electron is driven directly):

```bash
npm ci && npm run dist
node e2e/mock-backend.mjs <port> <cert.pem> <key.pem> <work>/mock.jsonl &
NODE_TLS_REJECT_UNAUTHORIZED=0 node e2e/run.mjs "dist/mac-arm64/AW Desktop.app" <work> <port>
```

## What's missing for a first signed release

None of these secrets exist yet on `fredericowu/aw-desktop` — `.github/workflows/release.yml`
is wired to expect them but does not block on their absence (an unsigned
build + artifact upload still runs without them):

| Secret | Purpose |
|---|---|
| `CSC_LINK` / `CSC_KEY_PASSWORD` | Base64-encoded **Developer ID Application** `.p12` cert + its password — the actual code-signing identity. Not Apple Distribution (that's for the Mac App Store / TestFlight, which this app is not). |
| `ASC_KEY_ID` / `ASC_ISSUER_ID` / `ASC_KEY_CONTENT_B64` | App Store Connect API key for `notarytool` — same credential **shape** as `aw-meta-glasses-2`'s fastlane notarization, different tool (`@electron/notarize` via `notarytool`, see `build/notarize.js`). |
| `APPLE_TEAM_ID` | The Apple Developer Team ID the cert above belongs to. |

Once those are set as GitHub Actions secrets on this repo, pushing a `v*`
tag (or a manual `workflow_dispatch`) builds, signs, notarizes, and
publishes a GitHub Release that `electron-updater` consumes.

## Upgrading an existing local workspace

A local workspace is pinned to the core image it was created with (`LocalWorkspace.image`; absent = v0.158.0) and its
source tree is a bind mount seeded from that image, so a new app build never changes it by itself. A picker row whose
core is older than the bundled `WORKSPACE_IMAGE` shows **Upgrade workspace** (`upgrade_available`). It is explicit: a
confirmation dialog first, never automatic. `LocalRuntime.upgrade` then, for that one workspace only:

1. pulls the bundled image and stages its source tree beside the workspace dir (the old core keeps serving);
2. stops the old core (container kept) and takes a `pg_dump` of the workspace database;
3. swaps the image-owned top-level entries by rename, parking the old ones (never `UPGRADE_PRESERVED`: `.aw-workspace`
   with installed apps and secrets, `apps`, `repos`, CLI credentials);
4. recreates the core on the new image (old container renamed, not removed) and waits for health;
5. only then persists the new pin, and discards the parked entries, dump and old container.

Any failure after step 2 reverses it exactly (drops the new core, restores the dump if the new core ever ran, renames the
parked entries back, restarts the old container) and the pin stays unchanged. A journal (`upgrade.json` in the workspace
data dir) lets the next start finish a rollback that was itself interrupted. It never uses `bootstrap-workspace --force`
or unlink, and never removes the VM, postgres or redis. Real-podman hooks: `e2e/phaseE/README.md`.

## Releasing (macOS + Windows)

`.github/workflows/release.yml` ("Desktop Release") builds and publishes
both platforms to one GitHub Release per tag:

1. Bump `version` in `package.json` to `X.Y.Z`.
2. Commit that bump.
3. Tag the commit `vX.Y.Z` (the leading `v` is required — the workflow
   triggers on `push: tags: v*`) and push the tag:
   ```bash
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```
4. The tag push fires both jobs: `release-macos` (macOS 15 runner, dmg +
   zip) then `release-windows` (windows-latest runner, nsis installer),
   serialized so they don't race creating the same Release. Each publishes
   to the GitHub Release for that tag as a **prerelease** (not Latest, so
   the auto-updater does not offer it yet).
5. `workflow_dispatch` re-runs the same thing manually against whatever
   tag/ref you pick, useful for retrying a failed publish without a new
   version.

The tag and `package.json`'s `version` must always move together — the
workflow does not read or enforce the version itself (electron-builder
takes it from `package.json`), so a tag that doesn't match `package.json`
will still build and publish, just under a misleading Release name/file
version. Never reuse a tag; cut a new patch version instead.

### Promoting a release (explicit, manual)

Releases are created as prereleases. Verify the signed build on a Mac
(asset SHA-256 vs GitHub digest and `latest-mac.yml`, `stapler validate`,
`spctl`, Team ID, installed `build-info.json`, signed-to-signed upgrade with no
Keychain prompt), then promote:

```bash
gh release edit vX.Y.Z --prerelease=false --latest
```

Rollback: `gh release edit vPREV --latest` and
`gh release edit vX.Y.Z --prerelease`. This stops the updater offering vX.Y.Z;
never delete or replace assets. Clients already on vX.Y.Z are not downgraded;
ship a forward fix.

**Signing status:** until Apple (`CSC_LINK`/`CSC_KEY_PASSWORD`,
`ASC_KEY_ID`/`ASC_ISSUER_ID`/`ASC_KEY_CONTENT_B64`/`APPLE_TEAM_ID`) and
Windows code-signing secrets exist on this repo, every release is
unsigned: macOS shows a Gatekeeper "unidentified developer" warning
(right-click → Open bypasses it), Windows shows a SmartScreen warning
("More info" → "Run anyway" bypasses it). Both are expected and should be
called out plainly in the Release notes, not hidden.

## Engine disk size (macOS)

Each local workspace runs in its own Podman machine whose disk is a sparse file,
so the size is a ceiling, not an up-front cost. New macOS workspaces are created
with `DARWIN_DEFAULT_DISK_GIB` (80 GiB, `src/main/enginePlatform.ts`); machines
created by v0.1.21 and earlier are 40 GiB and are never resized automatically.
Windows uses one shared WSL2 VM and ignores the setting. There is no UI or
environment knob for the creation size yet: change the constant, or pass
`machine.diskGiB` to the runtime.

The low-storage notice appears when the machine has less than 10 GiB free
(`ENGINE_MIN_FREE_BYTES`). On a 40 GiB machine the core image, a Kali app
(about 12.6 GB) and code-server leave about 13 GiB, so it trips quickly.

Grow an existing machine by hand (it can only grow, and must be stopped; quit
AW Desktop first). `<id>` is the workspace folder under `~/.awd/`, and `podman`
is the one bundled in the app at `Contents/Resources/engine/bin/podman`:

```bash
export HOME=~/.awd/<id>/home
podman machine list                                  # note the name and DISK SIZE
podman machine stop aw-<id>
podman machine set --disk-size 80 aw-<id>            # GiB, larger than the current size
podman machine start aw-<id>
podman machine ssh aw-<id> df -h /var                # the filesystem grows on boot
```

Data is kept: only the virtual disk's ceiling changes. The host volume must
have room for what the VM actually uses, not for the full size.

### Grow the disk from the app

Settings > About has a Grow disk control (macOS). It calls the local bridge, which
`LocalRuntime.growDisk` (`src/main/localRuntime.ts`) and `DiskGrower`
(`src/main/diskGrow.ts`) serve:

- `GET /desktop/v1/engine/disk` returns `{current_gib, host_free_bytes, options_gib, max_gib, status}`.
  `options_gib` holds only sizes above the current disk that the host can hold.
  `status.state` is `idle`, `running` (with `phase`: `stopping`, `starting`), `done` or `failed` (with `message`).
- `POST /desktop/v1/engine/disk` with `{"disk_gib": 120, "confirm": true}` (loopback Origin and JSON type,
  like `/engine/reclaim`). It answers `202` and works in the background; `400` with a reason when the size is refused;
  `409` when another operation (start, upgrade, remove, reclaim, another grow) holds the setup slot.

The grow only ever grows. It is refused, before anything is stopped, when the size is not larger than the current
one (a disk cannot shrink; "current" is the larger of the saved setting and the real size of the machine's `.raw` image, so a half-done resize can never be cut back), is above 2048 GiB, the current size cannot be read, or the host volume has less free
space than the growth plus a 10 GiB reserve (`DISK_GROW_HOST_RESERVE_BYTES`). Then it stops the workspace containers and the
machine, runs `podman machine set --disk-size N aw-<id>`, re-reads the size to confirm, and starts the workspace
again, also after a failure. CoreOS extends the filesystem on that boot, so no data is rewritten. The workspace page
is down for roughly 1 to 3 minutes; the bridge keeps answering, so the page can show progress. Windows is refused
(`unsupported`): WSL2 has no per-workspace disk size.

## Out of scope (Phase 1)

Linux builds, usage metering/billing (a separate Target, graduates
later), Mac App Store distribution, offline mode, multi-account
switching, native workspace-creation UI (delegated to the embedded
console page), code-signing/notarization itself (blocked on real
credentials), electron-updater's actual auto-update behavior (not yet
exercised end to end).
