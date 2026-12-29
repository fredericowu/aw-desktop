import { join } from "node:path";
import { decideActivate } from "./dockActivate";
import { app, clipboard, dialog, ipcMain, powerMonitor, BrowserWindow, Menu } from "electron";
import { APEX, CONSOLE_BASE, workspaceUrl } from "./config";
import * as api from "./apiClient";
import { ApiError } from "./apiClient";
import { loadToken, saveToken, clearToken } from "./authStore";
import { injectIdentityCookie, clearIdentityCookie, injectLocalIdentityCookie, clearLocalIdentityCookies, revokeAllLocalAppTokens } from "./cookie";
import { registerProtocolHandler, startGoogleSignInHandoff } from "./oauth";
import { createAuthWindow, createShellWindow } from "./windows";
import { checkForUpdates, installPendingUpdate, UPDATE_RECHECK_MS, INSTALL_QUIT_GRACE_MS } from "./updater";
import { guardedOpen, persistSessionSafely } from "./safeOpen";
import { preflight } from "./preflight";
import { classifyError, looksLikeEngineText, type ClassifiedError } from "./errorClassifier";
import { appendDiagnostic, readDiagnosticTail } from "./diagnostics";
import { platformFor } from "./enginePlatform";
import { DISK_GROW_HOST_RESERVE_BYTES, PodmanCommandError, UpgradeFailedError, WORKSPACE_IMAGE, pinnedImage, upgradeAvailable } from "./localRuntime";
import { DiskGrower, minDiskGiB } from "./diskGrow";
import { WINDOWS_VM, hostFacts, vmFactsFromInspect, type VmFacts } from "./aboutFacts";
import { existsSync, readFileSync } from "node:fs";
import { AwInputClient, defaultLaunch } from "./awinput";
import { markSetupSeen, setupNeeded, setupSeen } from "./awinputSetup";
import { LocalWorkspaces, cachedIdentityPublicKey, identityPublicKey } from "./localWorkspaces";
import { createBannerView } from "./bannerView";
import { RecoveryBanner } from "./recoveryBanner";
import { LocalLimitReachedError } from "./localRegistry";
import { MoveError } from "./storage";
import type { ImageOpResult, ImageRequest } from "../shared/diskImage";
import { StorageMoveTracker } from "./storageMoveTracker";
import { openIfCurrent, SessionScope, type SessionHandle, SetupSlot, scopedExclusive } from "./localBootstrap";
import { advance, complete, fail, startProgress } from "../shared/bootstrapState";
import { ENGINE_PREFLIGHT_COPY, UPGRADE_COPY, reclaimedCopy } from "../shared/errorCopy";
import { createEnginePreflight, type EngineProbe } from "./enginePreflight";
import { LOCAL_PLACEMENT } from "../shared/workspaces";
import type { AccountInfo, ApiResult, AuthState, AwUser, BootstrapProgress, WorkspaceInfo, WorkspaceListData } from "../shared/types";

// macOS only (Phase 1, per Architect design) — a second instance just
// focuses the first rather than opening twice, which also keeps a single
// process around to receive the `open-url` OAuth callback.
if (!app.requestSingleInstanceLock()) {
  app.quit();
}
// Windows (and Linux) deliver an `awdesktop://` callback as argv of a SECOND instance, which exits at the lock above.
// This is the first instance receiving it: oauth.ts hands the code to the waiting Google sign-in, and we bring the
// window the user is looking for to the front.
app.on("second-instance", () => {
  const w = shellWindow && !shellWindow.isDestroyed() ? shellWindow : authWindow && !authWindow.isDestroyed() ? authWindow : null;
  if (!w) return;
  if (w.isMinimized()) w.restore();
  w.show();
  w.focus();
});

const REFRESH_INTERVAL_MS = 30 * 60 * 1000;

let authWindow: BrowserWindow | null = null;
let shellWindow: BrowserWindow | null = null;
/** Recovery banner inside the open local workspace window (null for cloud workspaces / no window). */
let recoveryBanner: RecoveryBanner | null = null;
let bannerDispose: (() => void) | null = null;
let bannerContentsId: number | null = null;
let currentToken: string | null = null;

let bootstrapProgress: BootstrapProgress | null = null;
const setupSlot = new SetupSlot();
const SETUP_BUSY_MESSAGE = `A setup is already running on ${process.platform === "win32" ? "this PC" : "this Mac"}.`;
/** Live storage move (card 4455bf3b). While it runs the setup slot is held, so every refusal names it instead of the generic message. */
const storageMoves = new StorageMoveTracker();
const busyMessage = (): string => {
  const m = storageMoves.active;
  if (!m) return SETUP_BUSY_MESSAGE;
  const name = local.registry.get(m.slug)?.name ?? "a workspace";
  return `Moving storage for ${name}${m.target ? ` to ${m.target}` : " back to this Mac"}. Wait for the move to finish before doing anything else with workspaces.`;
};
/** A setup job belongs to the sign-in session that started it. */
const sessionScope = new SessionScope();

const local = new LocalWorkspaces(
  () => currentToken,
  async (t) => (await api.accountMe(t)).limits?.max_local_workspaces,
);
/** Loopback UI port of the open local workspace window, if any (cookie refresh + cleanup). */
let shellLocalPort: number | null = null;
/** Account key for the per-account cap: the identity user id. */
const currentSub = (): string => String(state.user?.id ?? "");

/** Workspace id whose About-initiated upgrade dialog the Picker has not yet claimed. */
let pendingUpgrade: string | null = null;
let state: AuthState = { stage: "splash", user: null, error: null, apex: APEX, openError: null, storageWarning: null };

/** macOS keeps the app alive after the picker window is closed, leaving
 * `authWindow` pointing at a destroyed window: every send/hide must go through this. */
function liveAuthWindow(): BrowserWindow | null {
  return authWindow && !authWindow.isDestroyed() ? authWindow : null;
}

function setState(partial: Partial<AuthState>): void {
  state = { ...state, ...partial };
  liveAuthWindow()?.webContents.send("aw:state-changed", state);
}

function teardownToLogin(error: string | null = null): void {
  currentToken = null;
  // End the initiating session's setup job: no more progress, token use or auto-open.
  sessionScope.end();
  bootstrapProgress = null;
  clearToken();
  clearIdentityCookie().catch(() => undefined);
  clearLocalCookies();
  shellWindow?.close();
  shellWindow = null;
  if (!authWindow || authWindow.isDestroyed()) authWindow = createAuthWindow();
  authWindow.show();
  setState({ stage: "login", user: null, error });
}

/** Every authenticated user lands on the Local/Cloud picker — with 0, 1 or
 * N memberships. The picker is where the guided local create lives, so a
 * single membership no longer skips it. */
function clearLocalCookies(): void {
  const ports = local.registry.list().map((w) => w.uiPort);
  shellLocalPort = null;
  revokeAllLocalAppTokens();
  void clearLocalIdentityCookies(ports).catch(() => undefined);
}

function routeAfterAuth(user: AwUser): void {
  setState({ stage: "picker", user, error: null });
}

/** Workspace opens currently awaiting the cookie write / shell creation (Dock activate must not reset the loading screen). */
let pendingOpens = 0;

async function openWorkspace(slug: string, isCurrent: () => boolean = () => true): Promise<boolean> {
  if (!currentToken) {
    teardownToLogin("session_lost");
    return false;
  }
  const token = currentToken;
  const localWs = local.registry.get(slug);
  if (localWs && localWs.sub !== currentSub()) return false;
  setState({ stage: "loading-workspace", error: null, openError: null });
  pendingOpens++;
  try {
    return await guardedOpen(
      slug,
      () =>
        openIfCurrent(
          isCurrent,
          () => (localWs ? injectLocalIdentityCookie(token, localWs.uiPort) : injectIdentityCookie(token)),
          () => {
            liveAuthWindow()?.hide();
            shellLocalPort = localWs ? localWs.uiPort : null;
            shellWindow = localWs
              ? createShellWindow(`http://127.0.0.1:${localWs.uiPort}/`, `http://127.0.0.1:${localWs.uiPort}`, watchForSessionExpiry)
              : createShellWindow(workspaceUrl(slug), undefined, watchForSessionExpiry);
            watchForSessionExpiry(shellWindow);
            attachRecoveryBanner(shellWindow, localWs ? localWs.id : null);
          },
          // Signed out while the cookie was being written: don't leave it behind.
          () => (localWs ? clearLocalCookies() : void clearIdentityCookie().catch(() => undefined)),
        ),
      // A cookie/window failure must not strand the picker on "Opening your workspace...".
      (openError) => {
        if (!isCurrent() || !currentToken) return;
        liveAuthWindow()?.show();
        setState({ stage: "picker", openError });
      },
    );
  } finally {
    pendingOpens--;
  }
}

/** The SPA drops to unauthenticated and navigates to its own console login
 * URL on an expired/invalid session (rechecked on window focus — the
 * 2026-07-29 logout fix) — catch that navigation, not just a periodic
 * /me poll, since a poll can miss the window between checks. */
function watchForSessionExpiry(win: BrowserWindow): void {
  win.webContents.on("did-navigate", (_event, url) => {
    if (url.startsWith(`${CONSOLE_BASE}/login`)) {
      teardownToLogin("session_expired");
    }
  });
  win.on("closed", () => {
    if (shellWindow === win) {
      shellWindow = null;
      detachRecoveryBanner();
    }
  });
}

/** How often the open workspace's free space is looked at for the low-space banner. One `df` over machine ssh. */
const SPACE_CHECK_MS = 5 * 60_000;
let spaceTimer: ReturnType<typeof setInterval> | null = null;

function detachRecoveryBanner(): void {
  if (spaceTimer) clearInterval(spaceTimer);
  spaceTimer = null;
  recoveryBanner?.setOpen(null);
  bannerDispose?.();
  recoveryBanner = null;
  bannerDispose = null;
  bannerContentsId = null;
}

/** Local workspaces only: show supervisor recovery inside the workspace window (picker is hidden then). */
function attachRecoveryBanner(win: BrowserWindow, localId: string | null): void {
  detachRecoveryBanner();
  if (!localId) return;
  const view = createBannerView(win);
  bannerDispose = view.dispose;
  bannerContentsId = view.webContentsId();
  recoveryBanner = new RecoveryBanner({
    view,
    statusOf: (id) => local.supervisedStatus(id),
    retry: retryRecovery,
    lowSpace: async (id) => {
      const [s, f] = [await local.runtime.engineStorage(id), local.runtime.engineFloor(id)];
      return s.freeBytes < f.bytes;
    },
    reclaim: async (id) => (await reclaimSpace(id)).status === 200,
  });
  recoveryBanner.setOpen(localId);
  spaceTimer = setInterval(() => void recoveryBanner?.checkSpace(), SPACE_CHECK_MS);
}

/** Banner Retry: a recovery-mode start inside the setup slot. Keeps the VM and its disk; never opens a second window. */
async function retryRecovery(id: string): Promise<boolean> {
  if (!setupSlot.claim()) return false;
  const initiator = shellWindow;
  try {
    if (!local.registry.get(id) || !currentToken) return false;
    const ok = await local.retry(id, async () => cachedIdentityPublicKey() ?? (await identityPublicKey()));
    // Reload only the window that asked, and only if it is still the open one.
    if (ok && initiator && shellWindow === initiator && !initiator.isDestroyed()) initiator.webContents.reload();
    return ok;
  } catch (err) {
    void logFailure("banner_retry", err);
    return false;
  } finally {
    if (local.registry.get(id)) liveAuthWindow()?.webContents.send("aw:workspace-status", local_row(id));
    setupSlot.release();
  }
}

async function bootstrap(): Promise<void> {
  authWindow = createAuthWindow();
  setState({ stage: "splash", error: null });

  const token = loadToken();
  if (!token) {
    setState({ stage: "login" });
    return;
  }

  currentToken = token;
  try {
    const user = await api.me(token);
    setState({ user });
    routeAfterAuth(user);
  } catch {
    currentToken = null;
    clearToken();
    setState({ stage: "login", error: null });
  }
}

async function refreshLoop(): Promise<void> {
  if (!currentToken) return;
  try {
    const { token, user } = await api.refresh(currentToken);
    currentToken = token;
    persistSessionSafely(() => saveToken(token));
    if (shellWindow) {
      if (shellLocalPort) await injectLocalIdentityCookie(token, shellLocalPort);
      else await injectIdentityCookie(token);
    }
    setState({ user });
  } catch (err) {
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      teardownToLogin("session_expired");
    }
    // Any other failure (network blip) is left for the next tick — a
    // still-valid cookie keeps the shell window working in the meantime.
  }
}

function handleAuthSuccess(token: string, user: AwUser): { ok: true; user: AwUser } {
  currentToken = token;
  const storageWarning = persistSessionSafely(() => saveToken(token));
  setState({ user, error: null, openError: null, storageWarning });
  routeAfterAuth(user);
  return { ok: true, user };
}

const diagnosticsFile = (): string => join(app.getPath("userData"), "diagnostics.log");

/** Raw detail goes to the log; the caller gets plain copy only. */
function logFailure(context: string, err: unknown): ClassifiedError {
  const c = classifyError(err);
  appendDiagnostic(diagnosticsFile(), { context, code: c.code, raw: c.raw, account: currentSub() ?? "" });
  return c;
}

function apiFailure<T>(err: unknown, fallback: string): ApiResult<T> {
  if (err instanceof ApiError) {
    return { ok: false, error: err.message, code: err.code, status: err.status, limit: err.limit };
  }
  const msg = err instanceof Error ? err.message : fallback;
  // Local-engine failures never surface raw text; anything else keeps its own (non-engine) message.
  if (err instanceof PodmanCommandError || looksLikeEngineText(msg) || classifyError(err).code !== "start_failed") {
    const c = logFailure(fallback, err);
    return { ok: false, error: c.code === "start_failed" ? (ACTION_COPY[fallback] ?? c.message) : c.message, code: c.code };
  }
  return { ok: false, error: msg };
}

const ACTION_COPY: Record<string, string> = {
  create_failed: "Couldn't create the workspace. Try again, or copy details for support.",
  remove_failed: "Couldn't remove the workspace. Try again.",
};

function emitBootstrap(p: BootstrapProgress, isCurrent: () => boolean = () => true): void {
  if (!isCurrent()) return;
  bootstrapProgress = p;
  try {
    liveAuthWindow()?.webContents.send("aw:bootstrap-progress", p);
  } catch {
    // The picker window can vanish mid-send; setup must keep running.
  }
}

/** Caller must already hold the slot; this releases it. Brings the local workspace up, then opens it. */
async function startLocal(id: string, scope: SessionHandle): Promise<void> {
  try {
    if (!scope.isCurrent() || !currentToken) throw new Error("session_lost");
    emitBootstrap(startProgress(id), scope.isCurrent);
    const key = await identityPublicKey();
    await local.start(id, key, (step) => {
      if (bootstrapProgress && bootstrapProgress.slug === id) emitBootstrap(advance(bootstrapProgress, step), scope.isCurrent);
    });
    if (scope.isCurrent()) {
      emitBootstrap(complete(bootstrapProgress ?? startProgress(id)), scope.isCurrent);
      await openWorkspace(id, scope.isCurrent);
      // A done snapshot must not resurface when the picker is shown again.
      bootstrapProgress = null;
    }
  } catch (err) {
    const c = logFailure("start_local", err);
    emitBootstrap(fail(bootstrapProgress ?? startProgress(id), c.message, c.code), scope.isCurrent);
  } finally {
    scope.finish();
    setupSlot.release();
  }
}

/** Caller must already hold the slot; this releases it. Upgrades the local workspace to the bundled core, then opens it.
 * The workspace window (if open) is closed first: its core is stopped and swapped. On failure the previous core is restored. */
async function upgradeLocal(id: string, scope: SessionHandle): Promise<void> {
  try {
    if (!scope.isCurrent() || !currentToken) throw new Error("session_lost");
    emitBootstrap({ ...startProgress(id), kind: "upgrade" }, scope.isCurrent);
    const ws = local.registry.get(id);
    if (ws && shellLocalPort === ws.uiPort) {
      shellWindow?.close();
      shellWindow = null;
      shellLocalPort = null;
    }
    const key = cachedIdentityPublicKey() ?? (await identityPublicKey());
    await local.upgrade(id, key, (step) => {
      if (bootstrapProgress && bootstrapProgress.slug === id) emitBootstrap(advance(bootstrapProgress, step), scope.isCurrent);
    });
    if (scope.isCurrent()) {
      emitBootstrap(complete(bootstrapProgress ?? { ...startProgress(id), kind: "upgrade" }), scope.isCurrent);
      await openWorkspace(id, scope.isCurrent);
      bootstrapProgress = null;
    }
  } catch (err) {
    const c = logFailure("upgrade_local", err);
    const message = err instanceof UpgradeFailedError ? (err.rolledBack ? UPGRADE_COPY.failedRestored : UPGRADE_COPY.failedAttention) : c.message;
    emitBootstrap(fail(bootstrapProgress ?? { ...startProgress(id), kind: "upgrade" }, message, c.code), scope.isCurrent);
  } finally {
    scope.finish();
    setupSlot.release();
    if (local.registry.get(id)) liveAuthWindow()?.webContents.send("aw:workspace-status", local_row(id));
  }
}

/** Picking a local workspace that is not running yet starts it (same path as Finish setup). */
async function window_startLocal(id: string): Promise<{ ok: boolean; error?: string }> {
  const ws = local.registry.get(id);
  if (!ws || ws.sub !== currentSub()) return { ok: false, error: "unknown_workspace" };
  const r = await scopedExclusive<{ ok: boolean; error?: string }>(setupSlot, sessionScope, { ok: false, error: busyMessage() }, async (scope, handOff) => {
    handOff();
    void startLocal(id, scope);
    return { ok: true };
  });
  return r;
}

/** Bundled build identifiers written by scripts/fetch-ui.sh (public ids only). Absent in dev builds. */
function readBuildInfo(): { uiCommit?: string; coreImage?: string; tag?: string } {
  try {
    return JSON.parse(readFileSync(join(process.resourcesPath ?? "", "build-info.json"), "utf8")) as { uiCommit?: string; coreImage?: string; tag?: string };
  } catch {
    return {};
  }
}

const enginePreflight = createEnginePreflight();

/** Probe over ONE workspace's own engine, for the install preflight, the About block and the low-space banner. */
function engineProbe(id: string): EngineProbe {
  return {
    reachable: () => local.runtime.engineAnswers(id),
    storage: () => local.runtime.engineStorage(id),
    floor: () => local.runtime.engineFloor(id),
    testPull: () => local.runtime.testPull(id),
  };
}

/** Free up space in one workspace, inside the setup slot so it never races a start, upgrade or removal. */
async function reclaimSpace(id: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const ws = local.registry.get(id);
  if (!ws || ws.sub !== currentSub() || !currentToken) return { status: 403, body: { error: "unknown_workspace" } };
  if (!setupSlot.claim()) return { status: 409, body: { error: "busy" } };
  try {
    const r = await local.runtime.reclaimImages(id);
    if (r.freeBytes === null) {
      // Pruned, but the second reading failed: say so instead of reporting a zero gap.
      return { status: 200, body: { ok: true, freed_bytes: 0, shortfall_bytes: null, verified: false, message: ENGINE_PREFLIGHT_COPY.reclaimUnverified } };
    }
    const floor = local.runtime.engineFloor(id).bytes;
    const shortfall = Math.max(0, floor - r.freeBytes);
    return { status: 200, body: { ok: true, freed_bytes: r.freedBytes, shortfall_bytes: shortfall, message: reclaimedCopy(r.freedBytes, shortfall) } };
  } catch (err) {
    void logFailure("reclaim_space", err);
    return { status: 500, body: { ok: false, error: "reclaim_failed", message: ENGINE_PREFLIGHT_COPY.reclaimFailed } };
  } finally {
    setupSlot.release();
    void recoveryBanner?.checkSpace();
  }
}

/** In-app disk grow. Claims the setup slot for the whole stop, resize and start, so it never races another operation. */
const diskGrower = new DiskGrower(
  {
    plan: (id, gib) => local.runtime.planDiskGrow(id, gib),
    track: (work) => local.trackOperation(work),
    grow: (id, gib) => local.runtime.growDisk(id, gib),
    shrink: {
      plan: (id, gib) => local.runtime.planDiskShrink(id, gib),
      run: (id, gib) => local.runtime.shrinkDisk(id, gib, pinnedImageOf(id)),
      rollback: (id) => local.runtime.rollbackShrink(id),
      commit: (id) => local.runtime.commitShrink(id),
    },
    previous: {
      exists: (id) => local.runtime.previousDisk(id) !== null,
      restore: (id) => local.runtime.restorePreviousDisk(id),
      delete: (id) => local.runtime.deletePreviousDisk(id),
    },
    shrinkState: (id) => local.runtime.shrinkState(id),
    restart: async (id) => (await local.retry(id, async () => cachedIdentityPublicKey() ?? (await identityPublicKey()))) && !!local.registry.get(id),
    read: async (id, light) => {
      let currentGiB: number | null = null;
      try {
        currentGiB = await local.runtime.currentDiskGiB(id);
      } catch {
        currentGiB = null;
      }
      let usedBytes: number | null = null;
      let fsBytes: number | null = null;
      let minGiB: number | null = null;
      try {
        // The machine is down while a resize runs: asking it would only stall every status poll.
        if (light) throw new Error("not needed");
        const disk = await local.runtime.engineDisk(id);
        usedBytes = disk?.usedBytes ?? null;
        fsBytes = disk?.sizeBytes ?? null;
        if (usedBytes !== null) minGiB = minDiskGiB(usedBytes, local.runtime.engineFloor(id).bytes);
      } catch {
        usedBytes = null;
        fsBytes = null;
      }
      return { currentGiB, hostFreeBytes: local.runtime.hostFreeFor(id), usedBytes, fsBytes, minGiB };
    },
    supported: () => local.runtime.canGrowDisk(),
    claim: () => setupSlot.claim(),
    release: () => setupSlot.release(),
  },
  DISK_GROW_HOST_RESERVE_BYTES,
);

/** The core image this workspace runs: the one a shrink saves and loads again. */
function pinnedImageOf(id: string): string {
  const ws = local.registry.get(id);
  return ws ? pinnedImage(ws) : WORKSPACE_IMAGE;
}

async function growDisk(id: string, gib: number, opts: { confirmShrink?: boolean } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const ws = local.registry.get(id);
  if (!ws || ws.sub !== currentSub() || !currentToken) return { status: 403, body: { error: "unknown_workspace" } };
  return diskGrower.start(id, gib, opts);
}

async function previousDisk(id: string, action: "restore" | "delete"): Promise<{ status: number; body: Record<string, unknown> }> {
  const ws = local.registry.get(id);
  if (!ws || ws.sub !== currentSub() || !currentToken) return { status: 403, body: { error: "unknown_workspace" } };
  return diskGrower.startPrevious(id, action);
}

/** About > engine block. The one place the engine is named; "bundled" is both the kind and the selection source (ADR 0001). */
async function engineBlock(id: string) {
  const floor = local.runtime.engineFloor(id);
  const [facts, storage] = await Promise.all([local.runtime.engineFacts(id), local.runtime.engineStorage(id).then((s) => ({ state: "ok" as const, ...s }), () => ({ state: "unknown" as const }))]);
  return {
    kind: "bundled",
    selection_source: "bundled",
    version: facts.version,
    api_version: facts.apiVersion,
    rootless: facts.rootless,
    storage:
      storage.state === "ok"
        ? { state: "ok", total_bytes: storage.totalBytes, free_bytes: storage.freeBytes, reclaimable_bytes: storage.reclaimableBytes }
        : { state: "unknown" },
    floor_bytes: floor.bytes,
    floor_source: floor.source,
  };
}

/** AWInput: the nested, Developer ID signed helper that holds Accessibility and Screen Recording (card 43e5bf3b). */
const awInput = new AwInputClient({
  platform: process.platform,
  helperApp: () => {
    if (!app.isPackaged || process.platform !== "darwin") return null;
    const p = join(process.resourcesPath ?? "", "..", "Helpers", "AWInput.app");
    return existsSync(p) ? p : null;
  },
  socketDir: () => join(app.getPath("userData"), "awinput"),
  launch: defaultLaunch,
});
const setupFile = (): string => join(app.getPath("userData"), "awinput-setup.json");

/** Loopback /desktop/v1/* bridge for one local workspace (Settings > About). Reads only; the upgrade hook merely
 * asks the Picker to open its existing confirm modal, so a forged request can never start an upgrade. */
function desktopBridge(id: string) {
  return {
    async about() {
      const ws = local.registry.get(id);
      const supported = platformFor().supportsUpgrade;
      let vm: VmFacts = { state: "unknown", reason: "no workspace record" };
      if (supported) {
        vm = await vmFactsFromInspect(local.runtime.machineInspect(id));
      } else {
        vm = WINDOWS_VM;
      }
      return {
        app_version: app.getVersion(),
        build: readBuildInfo(),
        workspace: ws
          ? { id, pinned_image: pinnedImage(ws), bundled_image: WORKSPACE_IMAGE, upgrade_available: upgradeAvailable(ws), upgrade_supported: supported }
          : null,
        vm,
        host: await hostFacts(join(app.getPath("home"), "aw-workspaces")),
        engine: await engineBlock(id),
      };
    },
    async enginePreflight() {
      const ws = local.registry.get(id);
      if (!ws || ws.sub !== currentSub()) return { ok: false, code: "engine_unreachable", message: ENGINE_PREFLIGHT_COPY.engine_unreachable, action: { kind: "restart_app", label: ENGINE_PREFLIGHT_COPY.actions.restart_app } };
      return enginePreflight.run(id, engineProbe(id));
    },
    reclaimSpace: () => reclaimSpace(id),
    permissions: () => awInput.snapshot(),
    requestPermission: (permission: unknown) => awInput.request(permission),
    diskInfo: async () => ({ ...(await diskGrower.options(id)), status: diskGrower.current(id) }),
    growDisk: (gib: number, opts?: { confirmShrink?: boolean }) => growDisk(id, gib, opts),
    previousDisk: (action: "restore" | "delete") => previousDisk(id, action),
    // Same path as Cmd+Q: app.quit() -> before-quit -> local.stopAll() (waits for in-flight runtime operations) -> exit.
    // Deferred so the 202 reaches the SPA before the loopback server goes away.
    shutdown(): { status: number; body: Record<string, unknown> } {
      setTimeout(() => app.quit(), 400).unref();
      return { status: 202, body: { ok: true } };
    },
    requestUpgrade(): { status: number; body: Record<string, unknown> } {
      const ws = local.registry.get(id);
      if (!ws || ws.sub !== currentSub() || !currentToken) return { status: 403, body: { error: "unknown_workspace" } };
      if (!platformFor().supportsUpgrade) return { status: 409, body: { error: "upgrade_unsupported" } };
      if (!upgradeAvailable(ws)) return { status: 409, body: { error: "already_current" } };
      if (setupSlot.isBusy) return { status: 409, body: { error: "busy" } };
      // The Picker may not be mounted (workspace open leaves "loading-workspace", a closed window is recreated):
      // park the request in main, move to the Picker, and let it claim the request once it has mounted.
      const alive = liveAuthWindow();
      const pickerLive = !!alive && state.stage === "picker" && !alive.webContents.isLoading();
      pendingUpgrade = id;
      if (!alive) authWindow = createAuthWindow();
      if (state.stage !== "picker") setState({ stage: "picker", user: state.user, error: null, openError: null });
      authWindow!.show();
      authWindow!.focus();
      if (pickerLive) authWindow!.webContents.send("aw:request-upgrade", id);
      return { status: 202, body: { ok: true } };
    },
  };
}

/** Supervisor wiring: recovery runs inside the setup slot (never races Remove or a start), failures go to the log. */
function startLocalSupervisor(): void {
  local.startSupervisor({
    exclusive: async (work) => {
      if (!setupSlot.claim()) return "busy";
      try {
        await work();
        return "ok";
      } finally {
        setupSlot.release();
      }
    },
    onStatus: (id) => {
      recoveryBanner?.onStatus(id, local.supervisedStatus(id));
      if (local.registry.get(id)) liveAuthWindow()?.webContents.send("aw:workspace-status", local_row(id));
    },
    onFailure: (_id, err) => void logFailure("supervisor_recover", err),
    authKey: async () => cachedIdentityPublicKey() ?? (await identityPublicKey()),
  });
  // A force-quit leaves VMs running: stop them unless something already started. Not under the setup slot:
  // start/upgrade/remove wait for it inside LocalWorkspaces, so an early Start click is never refused as "busy".
  void local.launchCleanup((_id, err) => void logFailure("launch_cleanup", err));
}

function registerIpcHandlers(): void {
  ipcMain.handle("aw:getState", () => state);
  ipcMain.handle("aw:permissions", async () => {
    const snapshot = await awInput.snapshot();
    return { snapshot, setupNeeded: setupNeeded(snapshot, { packaged: app.isPackaged, seen: setupSeen(setupFile()) }) };
  });
  ipcMain.handle("aw:permissionsRequest", (_e, key: unknown) => awInput.request(key));
  ipcMain.handle("aw:permissionsSetupDone", () => {
    try {
      markSetupSeen(setupFile());
    } catch {
      /* worst case the step is offered once more */
    }
  });
  ipcMain.handle("aw:takePendingUpgrade", () => {
    const id = pendingUpgrade;
    pendingUpgrade = null;
    return id;
  });
  ipcMain.on("aw:banner-free-space", (e) => {
    if (bannerContentsId !== null && bannerContentsId === e.sender.id) void recoveryBanner?.freeSpace();
  });
  ipcMain.on("aw:banner-dismiss", (e) => {
    if (bannerContentsId !== null && bannerContentsId === e.sender.id) recoveryBanner?.dismissLowSpace();
  });
  ipcMain.on("aw:banner-retry", (e) => {
    // Only the banner view itself may trigger it, never the hosted workspace page.
    if (bannerContentsId !== null && bannerContentsId === e.sender.id) void recoveryBanner?.retry();
  });

  ipcMain.handle("aw:login", async (_e, email: string, password: string) => {
    try {
      const { token, user } = await api.login(email, password);
      return handleAuthSuccess(token, user);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "login_failed" };
    }
  });

  ipcMain.handle("aw:signup", async (_e, email: string, password: string) => {
    try {
      const { token, user } = await api.signup(email, password);
      return handleAuthSuccess(token, user);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "signup_failed" };
    }
  });

  // Forgot-password routes into the same passwordless email-code flow
  // console already uses (Frederico's 2026-11-13 decision on the card) —
  // there is no separate reset-flow screen.
  ipcMain.handle("aw:startEmailCode", async (_e, email: string) => {
    try {
      await api.startEmailCode(email);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "send_failed" };
    }
  });

  ipcMain.handle("aw:verifyEmailCode", async (_e, email: string, code: string) => {
    try {
      const { token, user } = await api.verifyEmailCode(email, code);
      return handleAuthSuccess(token, user);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "verify_failed" };
    }
  });

  ipcMain.handle("aw:startGoogleSignIn", async () => {
    const code = await startGoogleSignInHandoff();
    if (!code) return { ok: false, error: "timed_out_or_cancelled" };
    try {
      const { token, user } = await api.exchangeGoogleCode(code);
      handleAuthSuccess(token, user);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "exchange_failed" };
    }
  });

  ipcMain.handle("aw:pickWorkspace", async (_e, slug: string) => {
    const lw = local.registry.get(slug);
    if (lw && (!local.isRunning(slug) || local.needsAttention(slug))) {
      const r = await window_startLocal(slug);
      return r;
    }
    // A running LOCAL workspace opens under the setup slot, so it can never overlap a Stop (or remove/upgrade) of it.
    if (lw) {
      if (!setupSlot.claim()) return { ok: false, error: busyMessage() };
      try {
        // Re-check inside the slot: a Stop that held it may have just finished.
        if (!local.isRunning(slug)) return { ok: false, error: "workspace_not_running" };
        const ok = await openWorkspace(slug);
        return ok ? { ok: true } : { ok: false, error: state.openError?.message ?? "open_failed" };
      } finally {
        setupSlot.release();
      }
    }
    const ok = await openWorkspace(slug);
    return ok ? { ok: true } : { ok: false, error: state.openError?.message ?? "open_failed" };
  });

  ipcMain.handle("aw:listWorkspaces", async (): Promise<ApiResult<WorkspaceListData>> => {
    if (!currentToken) return { ok: false, error: "session_lost" };
    try {
      const cloud = (await api.listWorkspaces(currentToken)).filter((w) => w.placement_driver !== LOCAL_PLACEMENT);
      const sub = currentSub();
      const limit = await local.registry.resolveLimit(sub);
      const mine = local.rowsFor(sub);
      // Local rows come from this Mac's registry, never from the backend; the cap is per account.
      const account: AccountInfo = { limits: { max_local_workspaces: limit }, local_count: mine.length };
      return { ok: true, data: { workspaces: [...mine, ...cloud], account } };
    } catch (err) {
      return apiFailure(err, "list_failed");
    }
  });

  // Silent preflight: the wizard asks on open, and create re-checks here so a UI bypass cannot start a VM.
  ipcMain.handle("aw:preflight", () => preflight());

  ipcMain.handle("aw:getBootstrapProgress", () => bootstrapProgress);

  // "Copy details": the raw log never goes to the renderer, main puts it on the clipboard.
  ipcMain.handle("aw:copyDiagnostics", () => {
    const tail = readDiagnosticTail(diagnosticsFile(), currentSub() ?? "");
    if (!tail) return false;
    clipboard.writeText(tail);
    return true;
  });

  const busy = () => ({ ok: false, error: busyMessage(), code: "bootstrap_running" }) as const;

  // Cap is enforced HERE (main process), per signed-in account, before anything is created.
  ipcMain.handle("aw:createLocalWorkspace", async (_e, name: string, storageRoot?: string): Promise<ApiResult<WorkspaceInfo>> => {
    if (!currentToken) return { ok: false, error: "session_lost" };
    const sub = currentSub();
    if (!sub) return { ok: false, error: "session_lost" };
    // Bound to the session at IPC entry, before any await.
    return scopedExclusive<ApiResult<WorkspaceInfo>>(setupSlot, sessionScope, busy(), async (scope, handOff) => {
      try {
        const pre = await preflight();
        // Sign-out can land while the probe runs: never create a registry row for a dead session.
        if (!scope.isCurrent()) return { ok: false, error: "session_lost" };
        if (!pre.ok) return { ok: false, error: pre.message, code: pre.code };
        const ws = await local.registry.create(sub, name);
        if (typeof storageRoot === "string" && storageRoot) {
          // First-run storage choice: folders, marker and links exist before the first start. A refusal undoes the new row.
          try {
            await local.prepareStorage(ws.id, storageRoot);
          } catch (err) {
            local.registry.remove(ws.id);
            return { ok: false, error: err instanceof MoveError ? err.message : "That location cannot be used.", code: err instanceof MoveError ? err.code : "storage_failed" };
          }
        }
        const row = local_row(ws.id);
        if (!scope.isCurrent()) return { ok: true, data: row };
        handOff();
        void startLocal(ws.id, scope);
        return { ok: true, data: row };
      } catch (err) {
        if (err instanceof LocalLimitReachedError) {
          return { ok: false, error: err.message, code: "plan_limit_local_workspaces", status: 402, limit: err.limit };
        }
        return apiFailure(err, "create_failed");
      }
    });
  });

  // Start / resume / retry an existing local workspace: never creates one.
  ipcMain.handle("aw:finishLocalSetup", async (_e, id: string): Promise<ApiResult<null>> => {
    if (!currentToken) return { ok: false, error: "session_lost" };
    return scopedExclusive<ApiResult<null>>(setupSlot, sessionScope, busy(), async (scope, handOff) => {
      const ws = local.registry.get(id);
      if (!ws || ws.sub !== currentSub()) return { ok: false, error: "unknown_workspace" };
      handOff();
      void startLocal(id, scope);
      return { ok: true, data: null };
    });
  });

  // Explicit, user-confirmed upgrade of one local workspace to the bundled core. Never runs on its own.
  ipcMain.handle("aw:upgradeLocalWorkspace", async (_e, id: string): Promise<ApiResult<null>> => {
    if (!currentToken) return { ok: false, error: "session_lost" };
    return scopedExclusive<ApiResult<null>>(setupSlot, sessionScope, busy(), async (scope, handOff) => {
      const ws = local.registry.get(id);
      if (!ws || ws.sub !== currentSub()) return { ok: false, error: "unknown_workspace" };
      if (!platformFor().supportsUpgrade) return { ok: false, error: "upgrade_unsupported", code: "upgrade_unsupported" };
      if (!upgradeAvailable(ws)) return { ok: false, error: "already_current", code: "already_current" };
      const pre = await preflight();
      if (!scope.isCurrent()) return { ok: false, error: "session_lost" };
      if (!pre.ok) return { ok: false, error: pre.message, code: pre.code };
      handOff();
      void upgradeLocal(id, scope);
      return { ok: true, data: null };
    });
  });

  // Remove a local workspace and all of its data. Same slot as setup, so it can never race a bootstrap.
  ipcMain.handle("aw:removeLocalWorkspace", async (_e, id: string): Promise<ApiResult<null>> => {
    if (!currentToken) return { ok: false, error: "session_lost" };
    return scopedExclusive<ApiResult<null>>(setupSlot, sessionScope, busy(), async () => {
      const ws = local.registry.get(id);
      if (!ws || ws.sub !== currentSub()) return { ok: false, error: "unknown_workspace" };
      try {
        if (shellLocalPort === ws.uiPort) {
          shellWindow?.close();
          shellWindow = null;
          shellLocalPort = null;
        }
        await local.destroy(id);
        // The port is released: its token must not outlive the workspace (the port can be reused).
        void clearLocalIdentityCookies([ws.uiPort]).catch(() => undefined);
        if (bootstrapProgress?.slug === id) bootstrapProgress = null;
        return { ok: true, data: null };
      } catch (err) {
        return apiFailure(err, "remove_failed");
      }
    });
  });

  // Stop ONE local workspace (explicit user action): app stays open, data is kept, other workspaces are untouched.
  // Same slot as start/remove so it can never race them.
  ipcMain.handle("aw:stopLocalWorkspace", async (_e, id: string): Promise<ApiResult<null>> => {
    if (!currentToken) return { ok: false, error: "session_lost" };
    return scopedExclusive<ApiResult<null>>(setupSlot, sessionScope, busy(), async () => {
      const ws = local.registry.get(id);
      if (!ws || ws.sub !== currentSub()) return { ok: false, error: "unknown_workspace" };
      try {
        if (shellLocalPort === ws.uiPort) {
          shellWindow?.close();
          shellWindow = null;
          shellLocalPort = null;
        }
        await local.stop(id);
        return { ok: true, data: null };
      } catch (err) {
        return apiFailure(err, "stop_failed");
      } finally {
        if (local.registry.get(id)) liveAuthWindow()?.webContents.send("aw:workspace-status", local_row(id));
      }
    });
  });

  // ---- storage location (card 4405bf3b): per-workspace data on another drive ----
  ipcMain.handle("aw:storageInfo", (_e, id: string) => {
    const ws = local.registry.get(id);
    if (!ws || ws.sub !== currentSub()) return null;
    return local.storageInfo(id);
  });
  ipcMain.handle("aw:storageVolumes", () => local.storageVolumes());
  ipcMain.handle("aw:storageChooseFolder", async () => {
    const win = liveAuthWindow();
    const opts = { title: "Choose where to keep workspace data", properties: ["openDirectory", "createDirectory"] as Array<"openDirectory" | "createDirectory">, defaultPath: existsSync("/Volumes") ? "/Volumes" : undefined };
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
  });
  ipcMain.handle("aw:storageCheck", async (_e, id: string | null, root: string) => {
    if (id) {
      const ws = local.registry.get(id);
      if (!ws || ws.sub !== currentSub()) return { ok: false, code: "unknown_workspace", message: "Unknown workspace." };
    }
    try {
      return await local.checkStorageTarget(id, root);
    } catch (err) {
      return { ok: false, code: "check_failed", message: err instanceof Error ? err.message : "Could not check that location." };
    }
  });
  // The move claims the setup slot for its whole run, so it can never race a start, upgrade, grow or remove. Only this workspace stops.
  ipcMain.handle("aw:storageMove", async (_e, id: string, root: string | null): Promise<ApiResult<{ location: "default" | "external" }>> => {
    if (!currentToken) return { ok: false, error: "session_lost" };
    return scopedExclusive<ApiResult<{ location: "default" | "external" }>>(setupSlot, sessionScope, { ok: false, error: busyMessage() }, async () => {
      const ws = local.registry.get(id);
      if (!ws || ws.sub !== currentSub()) return { ok: false, error: "unknown_workspace" };
      storageMoves.begin(id, root);
      try {
        const key = cachedIdentityPublicKey() ?? (await identityPublicKey());
        const storage = await local.moveStorage(id, root, key, (p) => {
          storageMoves.progress({ slug: id, ...p });
          liveAuthWindow()?.webContents.send("aw:storage-progress", { slug: id, ...p });
        }, () => {
          // Called once the checks passed, right before the workspace stops.
          if (shellLocalPort === ws.uiPort) {
            shellWindow?.close();
            shellWindow = null;
            shellLocalPort = null;
          }
        });
        storageMoves.finish(id, { ok: true, message: storage ? "Done. The workspace now keeps its data on the new drive. The old copy is still on this Mac until you delete it." : "Done. The workspace keeps its data on this Mac again. The old copy is still on the drive until you delete it." });
        return { ok: true, data: { location: storage ? "external" : "default" } };
      } catch (err) {
        void logFailure("storage_move", err);
        if (err instanceof MoveError) {
          storageMoves.finish(id, { ok: false, message: err.message, code: err.code, restored: err.restored });
          return { ok: false, error: err.message, code: err.code };
        }
        storageMoves.finish(id, { ok: false, message: "The move failed. Nothing was changed.", code: "move_failed" });
        return { ok: false, error: "The move failed. Nothing was changed.", code: "move_failed" };
      } finally {
        if (local.registry.get(id)) liveAuthWindow()?.webContents.send("aw:workspace-status", local_row(id));
      }
    });
  });
  // Live + last result of storage moves, polled by the workspace list. Only this account's workspaces.
  ipcMain.handle("aw:storageMoves", () => storageMoves.all().filter((m) => local.registry.get(m.slug)?.sub === currentSub()));
  ipcMain.handle("aw:storageMoveDismiss", (_e, id: string) => {
    const ws = local.registry.get(id);
    if (ws && ws.sub === currentSub()) storageMoves.dismiss(id);
    return null;
  });
  // ---- APFS disk image on a non-APFS drive (card 4425bf3b) ----
  ipcMain.handle("aw:storageImageCheck", (_e, req: ImageRequest) => local.previewStorageImage(req));
  ipcMain.handle("aw:storageImageCreate", async (_e, req: ImageRequest) => {
    try {
      return await local.createStorageImage(req);
    } catch (err) {
      void logFailure("storage_image_create", err);
      return { ok: false, code: "create_failed", message: "The disk image could not be created. Nothing was changed." };
    }
  });
  ipcMain.handle("aw:storageChooseImagePath", async (_e, defaultPath: string) => {
    const win = liveAuthWindow();
    const opts = { title: "Where to create the AW disk image", defaultPath: typeof defaultPath === "string" && defaultPath ? defaultPath : undefined, buttonLabel: "Use this file", properties: ["createDirectory" as const] };
    const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    return r.canceled || !r.filePath ? null : r.filePath;
  });
  ipcMain.handle("aw:storageEject", async (_e, id: string): Promise<ApiResult<null>> => {
    if (!currentToken) return { ok: false, error: "session_lost" };
    return scopedExclusive<ApiResult<null>>(setupSlot, sessionScope, busy(), async () => {
      const ws = local.registry.get(id);
      if (!ws || ws.sub !== currentSub()) return { ok: false, error: "unknown_workspace" };
      const affected = local.workspacesOnImage(id);
      try {
        for (const w of affected) {
          const row = local.registry.get(w);
          if (row && shellLocalPort === row.uiPort) {
            shellWindow?.close();
            shellWindow = null;
            shellLocalPort = null;
          }
        }
        const r = await local.ejectStorageImage(id);
        return r.ok ? { ok: true, data: null } : { ok: false, error: r.message, code: "eject_failed" };
      } catch (err) {
        void logFailure("storage_eject", err);
        return apiFailure(err, "eject_failed");
      } finally {
        for (const w of affected) if (local.registry.get(w)) liveAuthWindow()?.webContents.send("aw:workspace-status", local_row(w));
      }
    });
  });
  ipcMain.handle("aw:storageImageStats", async (_e, id: string) => {
    const ws = local.registry.get(id);
    if (!ws || ws.sub !== currentSub()) return null;
    try {
      return await local.storageImageStats(id);
    } catch (err) {
      void logFailure("storage_image_stats", err);
      return null;
    }
  });
  ipcMain.handle("aw:storageImageResize", async (_e, id: string, sizeGb: number, confirmShrink: boolean): Promise<ImageOpResult> => {
    if (!currentToken) return { ok: false, code: "session_lost", message: "Sign in again to continue." };
    const res = await scopedExclusive<ImageOpResult>(setupSlot, sessionScope, { ok: false, code: "bootstrap_running", message: busyMessage() }, async () => {
      const ws = local.registry.get(id);
      if (!ws || ws.sub !== currentSub()) return { ok: false, code: "unknown_workspace", message: "Unknown workspace." };
      const affected = local.workspacesOnImage(id);
      try {
        for (const w of affected) {
          const row = local.registry.get(w);
          if (row && shellLocalPort === row.uiPort) {
            shellWindow?.close();
            shellWindow = null;
            shellLocalPort = null;
          }
        }
        return await local.resizeStorageImage(id, Number(sizeGb), confirmShrink === true);
      } catch (err) {
        void logFailure("storage_image_resize", err);
        return { ok: false, code: "resize_failed", message: "The disk image could not be resized. Nothing was lost; open the workspace again to mount it." };
      } finally {
        for (const w of affected) if (local.registry.get(w)) liveAuthWindow()?.webContents.send("aw:workspace-status", local_row(w));
      }
    });
    return res;
  });
  ipcMain.handle("aw:storageImageRename", async (_e, id: string, name: string): Promise<ImageOpResult> => {
    if (!currentToken) return { ok: false, code: "session_lost", message: "Sign in again to continue." };
    const res = await scopedExclusive<ImageOpResult>(setupSlot, sessionScope, { ok: false, code: "bootstrap_running", message: busyMessage() }, async () => {
      const ws = local.registry.get(id);
      if (!ws || ws.sub !== currentSub()) return { ok: false, code: "unknown_workspace", message: "Unknown workspace." };
      try {
        return await local.renameStorageImage(id, String(name));
      } catch (err) {
        void logFailure("storage_image_rename", err);
        return { ok: false, code: "rename_failed", message: "The disk image could not be renamed." };
      }
    });
    return res;
  });
  ipcMain.handle("aw:storageDeletePrevious", async (_e, id: string): Promise<ApiResult<{ removed: number }>> => {
    const ws = local.registry.get(id);
    if (!ws || ws.sub !== currentSub()) return { ok: false, error: "unknown_workspace" };
    try {
      return { ok: true, data: { removed: local.deletePreviousStorage(id) } };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Could not delete the old copy." };
    }
  });

  ipcMain.handle("aw:logout", () => logout());
}

function local_row(id: string): WorkspaceInfo {
  const w = local.registry.get(id)!;
  return local.rowsFor(w.sub).find((r) => r.name === id)!;
}

/** Best-effort server logout (3s cap) — teardown ALWAYS runs, so a failed
 * or hanging network call can never leave the user stuck logged in. */
async function logout(): Promise<void> {
  const token = currentToken;
  if (token) {
    try {
      await Promise.race([
        api.logout(token),
        new Promise<void>((resolve) => setTimeout(resolve, 3000)),
      ]);
    } catch {
      // ignore: local teardown below is what matters
    }
  }
  teardownToLogin(null);
}

/** Closes the workspace window and shows the native picker, even for a
 * user with a single membership. Re-fetches /me so new workspaces appear. */
async function switchWorkspace(): Promise<void> {
  if (!currentToken) return teardownToLogin("session_lost");
  let user = state.user;
  try {
    user = await api.me(currentToken);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      return teardownToLogin("session_expired");
    }
  }
  shellWindow?.close();
  shellWindow = null;
  if (!authWindow || authWindow.isDestroyed()) authWindow = createAuthWindow();
  authWindow.show();
  authWindow.focus();
  setState({ stage: "picker", user, error: null });
}

function buildAppMenu(): void {
  const isMac = process.platform === "darwin";
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(isMac ? [{ role: "appMenu" as const }] : []),
      {
        label: "Workspace",
        submenu: [
          { label: "Switch Workspace…", accelerator: "CmdOrCtrl+Shift+W", click: () => void switchWorkspace() },
          { label: "Log out", accelerator: "CmdOrCtrl+Shift+L", click: () => void logout() },
        ],
      },
      { role: "editMenu" as const },
      { role: "viewMenu" as const },
      { role: "windowMenu" as const },
    ]),
  );
}

app.whenReady().then(async () => {
  // Evidence run (card 43e5bf3b): `AW Desktop --awinput-selftest` prints whether each grant WORKS and quits. Only the
  // person running the app can pass it; the web bridge has no such route.
  if (process.argv.includes("--awinput-selftest")) {
    const out = { accessibility: await awInput.selftest("accessibility"), screen: await awInput.selftest("screen"), status: await awInput.snapshot() };
    process.stdout.write(JSON.stringify(out) + "\n");
    app.exit(0);
    return;
  }
  registerProtocolHandler();
  registerIpcHandlers();
  buildAppMenu();
  await bootstrap();

  setInterval(refreshLoop, REFRESH_INTERVAL_MS);
  powerMonitor.on("resume", () => {
    void refreshLoop();
    void local.checkNow();
    void checkForUpdates();
  });
  local.setDesktopBridge(desktopBridge);
  void local.mountStorageImages(); // reattach disk images of external-drive workspaces (best effort; the start guard reports the rest)
  startLocalSupervisor();
  void refreshLoop();
  void checkForUpdates();
  setInterval(() => void checkForUpdates(), UPDATE_RECHECK_MS);
});

let quitting = false;
app.on("before-quit", (event) => {
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  // Local workspaces only run while the app runs: stop their machines, then really quit.
  // app.exit() skips electron-updater's install-on-quit hook, so install a downloaded update explicitly.
  void local.stopAll().finally(async () => {
    // quitAndInstall can fail silently (no event on a failed Squirrel/installer hand-off): never
    // leave the app running with its workspaces stopped.
    const installing = await installPendingUpdate().catch(() => false);
    if (installing) setTimeout(() => app.exit(0), INSTALL_QUIT_GRACE_MS).unref();
    else app.exit(0);
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  const shell = shellWindow && !shellWindow.isDestroyed() ? shellWindow : null;
  const auth = liveAuthWindow();
  const action = decideActivate({ shellAlive: !!shell, authAlive: !!auth, stage: state.stage, openPending: pendingOpens > 0 });
  if (action === "bootstrap") {
    void bootstrap();
    return;
  }
  const win = action === "show-shell" ? shell : auth;
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (action === "show-auth-as-picker") setState({ stage: "picker", openError: null });
});
