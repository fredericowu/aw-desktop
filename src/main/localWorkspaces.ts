// Main-process service for standalone local workspaces (card 41f5bf3b, design v2).
// Wires LocalRegistry + LocalRuntime + FrontServer together. No aw-remote-host.
import { app } from "electron";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, statfsSync, writeFileSync, mkdirSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { API_BASE } from "./config";
import { createFrontServer, type DesktopBridge, type FrontServer } from "./frontServer";
import { fileStore, LocalRegistry, probeLoopbackPortBothFamilies, registryPath, type LocalWorkspace } from "./localRegistry";
import { ensureWslConfig } from "./wslConfig";
import { LocalRuntime, PortConflictError, upgradeAvailable, workspacePaths, type RuntimeConfig, type StartOptions } from "./localRuntime";
import {
  STORAGE_DIR, StorageUnavailableError, assertStorageReady, checkTarget, isAllowedFs, deletePreviousCopies, moveWorkspaceStorage, parseDfVolume, parseDiskutilFsType, prepareFreshStorage,
  type MovePhase, type StoragePaths, type TargetProbes, type TargetResult, type WorkspaceStorage,
} from "./storage";
import { ImageUnavailableError, attachedImages, createAndMountImage, detachImage, ensureImageMounted, hostDiskutil, hostHdiutil, hostImageFs, imageContaining, imageStats, renameImageVolume, resizeImage } from "./diskImage";
import { IMAGE_EXT, validateImageRequest, type ImageCreateResult, type ImageOpResult, type ImageRequest, type ImageStats } from "../shared/diskImage";
import { platformFor, type EnginePlatform } from "./enginePlatform";
import type { BootstrapStepId, WorkspaceInfo } from "../shared/types";
import { LOCAL_PLACEMENT } from "../shared/workspaces";
import { SUPERVISOR_COPY } from "../shared/errorCopy";
import { Supervisor, type RecoverOutcome, type SupervisedStatus } from "./supervisorCore";

export const SUPERVISOR_POLL_MS = 15_000;

export interface SupervisorHooks {
  /** Runs `work` inside the app's single setup slot; resolves "busy" without running it when the slot is taken. */
  exclusive(work: () => Promise<void>): Promise<RecoverOutcome>;
  onStatus(id: string): void;
  onFailure(id: string, err: unknown): void;
  /** Key for a recovery start (identity public key). */
  authKey(): Promise<string>;
}

/** Maps LocalRuntime.start() step names to the progress model's steps. */
export function stepFor(runtimeStep: string): BootstrapStepId {
  switch (runtimeStep) {
    case "machine": return "machine";
    case "image": return "image";
    case "postgres": return "postgres";
    case "redis": return "redis";
    case "workspace": return "workspace";
    default: return "running"; // "health" and "running"
  }
}

/** The renderer-facing row for a registry record (`name` is the registry id, the slug `pickWorkspace` takes). */
export function toWorkspaceInfo(ws: LocalWorkspace, running: boolean, supervised: SupervisedStatus | null = null, platform: EnginePlatform = platformFor()): WorkspaceInfo {
  const base = {
    name: ws.id,
    display_name: ws.name,
    placement_driver: LOCAL_PLACEMENT,
    is_hosted: false,
    // Windows v1 defers the in-place upgrade (PO decision 1): never offer an action that cannot run.
    ...(platform.supportsUpgrade && upgradeAvailable(ws) ? { upgrade_available: true } : {}),
  };
  if (running && supervised === "starting") return { ...base, status: "starting", detail: SUPERVISOR_COPY.starting };
  if (running && supervised === "needs_attention") return { ...base, status: "needs_attention", detail: SUPERVISOR_COPY.needs_attention };
  return { ...base, status: running ? "running" : "stopped" };
}

/** Where the bundled container engine lives: packaged resources, or AW_DESKTOP_ENGINE_DIR for dev
 * (a directory holding bin/, lib/, share/ as laid out by scripts/fetch-engine.sh). The app never
 * reads or writes ~/podman-dist: that directory belongs to aw-remote-host's own bootstrap. */
export function engineDir(): string {
  return process.env["AW_DESKTOP_ENGINE_DIR"] || join(process.resourcesPath ?? "", "engine");
}

export const podmanBinPath = (engine = engineDir(), platform: EnginePlatform = platformFor()) =>
  join(engine, "bin", platform.exeName("podman"));

/** macOS caps a unix socket path at 103 bytes. podman creates
 * <home>/.podman/aw-<id>-ignition.sock, so the per-workspace HOME must be short:
 * under ~/Library/Application Support/aw-desktop it was 117 bytes and
 * `podman machine start` died with "bind: invalid argument". */
export function runtimeConfig(_userData: string, home = homedir(), engine = engineDir(), platform: EnginePlatform = platformFor()): RuntimeConfig {
  const bin = dirname(podmanBinPath(engine, platform));
  return {
    podmanPath: podmanBinPath(engine, platform),
    homesRoot: join(home, ".awd"),
    dataRoot: join(home, "aw-workspaces"),
    path: platform.path(bin),
    arch: process.arch,
    platform,
  };
}

/** Where the bundled workspace UI build lives: packaged resources, or AW_DESKTOP_UI_DIR for dev. */
export function uiStaticDir(): string {
  return process.env["AW_DESKTOP_UI_DIR"] || join(process.resourcesPath ?? "", "ui");
}

/** Real host probes for the storage checks: `diskutil` names the filesystem, statfs the free space. */
export const hostProbes: TargetProbes = {
  fsType: async (path) => {
    // `diskutil info` takes a device node or a mount point, not a subfolder: resolve the volume first, and stay unknown (refused) if that fails.
    const run = (cmd: string, args: string[]) =>
      new Promise<string | null>((resolve) => execFile(cmd, args, { timeout: 15_000 }, (err, stdout) => resolve(err ? null : String(stdout))));
    let real: string;
    try {
      real = realpathSync(path);
    } catch {
      return null;
    }
    const vol = parseDfVolume((await run("/bin/df", ["-P", real])) ?? "");
    if (!vol) return null;
    for (const target of [vol.device, vol.mount]) {
      const t = parseDiskutilFsType((await run("/usr/sbin/diskutil", ["info", "-plist", target])) ?? "");
      if (t) return t;
    }
    return null;
  },
  flush: () =>
    process.platform === "win32"
      ? Promise.resolve()
      : new Promise<void>((resolve) => execFile("/bin/sync", [], { timeout: 180_000 }, () => resolve())),
  freeBytes: (path) => {
    try {
      const s = statfsSync(path);
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      return null;
    }
  },
};

/** Remove a workspace's folders on its drive (the awd + data pair, the marker, and the aw-desktop folder when it is now empty). */
function removeStorageFolders(storage: WorkspaceStorage, id: string): void {
  const base = dirname(storage.awd);
  if (basename(base) === id && basename(dirname(base)) === STORAGE_DIR) {
    rmSync(base, { recursive: true, force: true });
    try {
      rmdirSync(dirname(base));
    } catch {
      // other workspaces still keep data there
    }
    return;
  }
  rmSync(storage.awd, { recursive: true, force: true });
  rmSync(storage.data, { recursive: true, force: true });
}

export class LocalWorkspaces {
  readonly registry: LocalRegistry;
  readonly runtime: LocalRuntime;
  private readonly fronts = new Map<string, FrontServer>();
  private readonly running = new Set<string>();
  private readonly supervisor: Supervisor;
  private timer: ReturnType<typeof setInterval> | null = null;
  private hooks: SupervisorHooks | null = null;
  private desktopBridge: ((id: string) => DesktopBridge) | null = null;
  private shuttingDown = false;
  private recovering: Promise<unknown> | null = null;
  /** Launch cleanup in flight. It does NOT hold the setup slot (that made the first Start fail with a false
   * "setup already running"); start/upgrade/destroy wait for it instead, so a click during it just queues. */
  private cleanup: Promise<void> | null = null;
  /** Workspaces an upgrade has touched this session: its VM may be up without the workspace being in `running`. */
  private readonly upgraded = new Set<string>();

  constructor(getToken: () => string | null, fetchMaxLocal: (token: string) => Promise<number | undefined>) {
    const userData = app.getPath("userData");
    this.registry = new LocalRegistry({
      store: fileStore(registryPath(userData)),
      ...(platformFor().id === "win32" ? { isPortFree: probeLoopbackPortBothFamilies } : {}),
      fetchMaxLocal: async () => {
        const t = getToken();
        return t ? fetchMaxLocal(t) : undefined;
      },
    });
    this.runtime = new LocalRuntime(runtimeConfig(userData));
    this.supervisor = new Supervisor({
      healthy: async (id) => {
        const ws = this.registry.get(id);
        if (!ws) return false;
        return (await this.runtime.healthStatus(ws.apiPort)) === 200;
      },
      recover: (id) => this.recover(id),
      onStatus: (id) => this.hooks?.onStatus(id),
      onFailure: (id, err) => this.hooks?.onFailure(id, err),
    });
  }

  /** Per-workspace /desktop/v1/* bridge for the Settings > About tab. Set once at app ready, before any front server starts. */
  setDesktopBridge(factory: (id: string) => DesktopBridge): void {
    this.desktopBridge = factory;
  }

  /** Begin polling health of every running workspace. Call once at app ready. */
  startSupervisor(hooks: SupervisorHooks, pollMs = SUPERVISOR_POLL_MS): void {
    this.hooks = hooks;
    this.timer ??= setInterval(() => void this.supervisor.tick(), pollMs);
  }

  /** Check now (wake from sleep): a VM that died while the Mac slept is noticed without waiting a full poll. */
  checkNow(): Promise<void> {
    return this.supervisor.tick();
  }

  private recover(id: string): Promise<RecoverOutcome> {
    const p = this.recoverNow(id);
    this.recovering = p;
    return p.finally(() => {
      if (this.recovering === p) this.recovering = null;
    });
  }

  private desktopOpt(id: string): { desktop?: DesktopBridge } {
    return this.desktopBridge ? { desktop: this.desktopBridge(id) } : {};
  }

  private async recoverNow(id: string): Promise<RecoverOutcome> {
    const hooks = this.hooks;
    const ws = this.registry.get(id);
    if (!hooks || !ws || this.shuttingDown) return "busy";
    return hooks.exclusive(async () => {
      // The user may have stopped or removed it, or the app started quitting, while we waited for the slot.
      const live = () => this.supervisor.watching(id) && !!this.registry.get(id) && !this.shuttingDown;
      if (!live()) return;
      const authPublicKey = await hooks.authKey();
      if (!live()) return;
      const moved = await this.startWithPortRetry(id, { authPublicKey, recover: true });
      // The saved port was taken meanwhile and the workspace moved: the front server still proxies to the old one.
      if (this.running.has(id) && (moved.apiPort !== ws.apiPort || moved.uiPort !== ws.uiPort)) {
        await this.fronts.get(id)?.close();
        const front = createFrontServer({ uiPort: moved.uiPort, apiPort: moved.apiPort, staticDir: uiStaticDir(), ...this.desktopOpt(id) });
        await front.listen();
        this.fronts.set(id, front);
      }
    });
  }

  /** User Retry from the in-window banner: a start (recovery mode after needs attention) that is part of the
   * shutdown lifecycle. Resolves false without touching the runtime once quit has begun. Caller holds the setup slot. */
  retry(id: string, authKey: () => Promise<string>): Promise<boolean> {
    if (this.shuttingDown) return Promise.resolve(false);
    const p = (async () => {
      const key = await authKey();
      if (this.shuttingDown || !this.registry.get(id)) return false;
      await this.start(id, key, () => undefined);
      return true;
    })();
    this.recovering = p;
    return p.finally(() => {
      if (this.recovering === p) this.recovering = null;
    });
  }

  /** Supervisor status of a watched workspace (null when unwatched). */
  supervisedStatus(id: string): SupervisedStatus | null {
    return this.supervisor.status(id);
  }

  /** Needs attention: still holds its ports, but the picker must offer Retry (a full start) instead of Open. */
  needsAttention(id: string): boolean {
    return this.supervisor.status(id) === "needs_attention";
  }

  /** User-initiated stop of one workspace. Unwatched FIRST so the supervisor can never restart it. */
  async stop(id: string): Promise<void> {
    this.supervisor.unwatch(id);
    try {
      await this.runtime.stop(id);
    } catch (err) {
      // Shutdown did not complete: the workspace may still be up, so it stays "running" (Stop remains offered for a
      // retry), its front server stays open and the supervisor watches it again.
      if (this.running.has(id)) this.supervisor.watch(id);
      throw err;
    }
    await this.fronts.get(id)?.close();
    this.fronts.delete(id);
    this.running.delete(id);
  }

  /** Launch cleanup: a force-quit leaves VMs running. Stop only machines of registry workspaces (own HOME each). */
  launchCleanup(onError: (id: string, err: unknown) => void = () => undefined): Promise<void> {
    const p = (async () => {
      for (const ws of this.registry.list()) {
        if (this.running.has(ws.id)) continue;
        try {
          await this.runtime.stop(ws.id);
        } catch (err) {
          onError(ws.id, err);
        }
      }
    })();
    this.cleanup = p;
    return p.finally(() => {
      if (this.cleanup === p) this.cleanup = null;
    });
  }

  /** Resolves once launch cleanup (if any) is done. Never rejects. */
  private async cleanupSettled(): Promise<void> {
    await this.cleanup?.catch(() => undefined);
  }

  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  rowsFor(sub: string): WorkspaceInfo[] {
    return this.registry.listFor(sub).map((w) => toWorkspaceInfo(w, this.running.has(w.id), this.supervisor.status(w.id)));
  }

  private reconcile(id: string, avoid: ReadonlySet<number> = new Set()) {
    return this.registry.reconcilePorts(id, (p) => {
      // Our own front server (UI port) or running container (API port) is not a conflict.
      const cur = this.registry.get(id);
      if (!cur) return false;
      const front = this.fronts.get(id);
      if (p === cur.uiPort) return !!front && front.server.listening;
      return p === cur.apiPort && this.running.has(id);
    }, avoid);
  }

  /** reconcile + runtime.start, retrying on a port the engine reports busy (bounded). Shared by a normal start and
   * automatic recovery, so a port taken while the VM was down is replaced instead of retried forever. */
  private async startWithPortRetry(id: string, opts: StartOptions): Promise<LocalWorkspace> {
    const avoid = new Set<number>();
    for (let attempt = 0; ; attempt++) {
      const { workspace } = await this.reconcile(id, avoid);
      // Before anything is created: a missing drive must never become an empty install on this Mac.
      await this.ensureStorageImage(workspace.storage);
      assertStorageReady(id, workspace.storage, this.storagePaths(id));
      try {
        await this.runtime.start(workspace, opts);
        return workspace;
      } catch (err) {
        if (!(err instanceof PortConflictError) || attempt >= 4) throw err;
        avoid.add(err.port);
      }
    }
  }

  /** Bring the machine, containers and front server up. Returns the (possibly port-bumped) record. */
  async start(id: string, authPublicKey: string, onStep: (s: BootstrapStepId) => void): Promise<LocalWorkspace> {
    await this.cleanupSettled();
    // Retry after "needs attention": the core may still be running but hung, so use recovery rules.
    const recover = this.needsAttention(id);
    if (platformFor().id === "win32") {
      ensureWslConfig(homedir(), { read: (p) => (existsSync(p) ? readFileSync(p, "utf8") : null), write: (p, d) => writeFileSync(p, d) });
    }
    const workspace = await this.startWithPortRetry(id, { authPublicKey, recover, onStep: (s) => onStep(stepFor(s)) });
    await this.fronts.get(id)?.close();
    const front = createFrontServer({ uiPort: workspace.uiPort, apiPort: workspace.apiPort, staticDir: uiStaticDir(), ...this.desktopOpt(id) });
    await front.listen();
    this.fronts.set(id, front);
    this.running.add(id);
    this.supervisor.watch(id);
    return workspace;
  }

  /**
   * Explicit, user-requested in-place upgrade of ONE workspace to the bundled core image. Caller holds the setup slot.
   * The supervisor is unwatched for the duration (it must not "recover" a core we stopped on purpose) and is
   * re-attached on every exit. On success the workspace is running the new core with its front server up; on failure
   * the previous core is running again (see LocalRuntime.upgrade) and the registry pin is unchanged.
   */
  upgrade(id: string, authPublicKey: string, onStep: (s: BootstrapStepId) => void): Promise<void> {
    // Registered as the in-flight runtime operation so quit (stopAll) waits for it instead of stopping postgres/the VM under it.
    const p = this.cleanupSettled().then(() => this.upgradeNow(id, authPublicKey, onStep));
    this.recovering = p;
    return p.finally(() => {
      if (this.recovering === p) this.recovering = null;
    });
  }

  private async upgradeNow(id: string, authPublicKey: string, onStep: (s: BootstrapStepId) => void): Promise<void> {
    if (!this.registry.get(id)) throw new Error(`unknown local workspace ${id}`);
    if (this.shuttingDown) throw new Error("app is quitting");
    this.upgraded.add(id);
    const watched = this.supervisor.watching(id);
    this.supervisor.unwatch(id);
    try {
      // A stopped workspace's saved port may have been taken meanwhile: settle ports first, exactly as a normal start does.
      const { workspace } = await this.reconcile(id);
      await this.runtime.upgrade(workspace, {
        authPublicKey,
        onStep: (s) => onStep(stepFor(s)),
        onCommit: (image) => this.registry.setImage(id, image),
      });
    } catch (err) {
      if (watched && this.running.has(id)) this.supervisor.watch(id);
      throw err;
    }
    // The core on the new image is up and its port is ours: a normal start brings the front server back and re-watches.
    this.running.add(id);
    await this.start(id, authPublicKey, () => undefined);
  }

  /** Remove one workspace completely: front server, containers, machine, dirs, then the registry entry.
   * The registry entry goes LAST so a failed cleanup stays visible and can be retried; ports free with it. */
  async destroy(id: string): Promise<void> {
    await this.cleanupSettled();
    if (!this.registry.get(id)) return;
    await this.fronts.get(id)?.close();
    this.fronts.delete(id);
    this.running.delete(id);
    this.supervisor.unwatch(id);
    const ws = this.registry.get(id);
    await this.runtime.destroy(id);
    // The default paths were links: remove what they pointed at too, and any copy a move kept.
    if (ws?.storage) removeStorageFolders(ws.storage, id);
    if (ws?.previousStorage) {
      try {
        deletePreviousCopies(ws.previousStorage, id, this.storagePaths(id), undefined);
      } catch {
        // an entry that is not ours is left alone
      }
    }
    this.registry.remove(id);
  }

  // ---- storage location (card 4405bf3b) ----

  storagePaths(id: string): StoragePaths {
    const p = workspacePaths(this.runtime.config, id);
    return { defaultAwd: join(this.runtime.config.homesRoot, id), defaultData: p.data };
  }

  /** Every workspace's real data folders: a destination may never sit inside one. */
  private protectedDirs(): string[] {
    const out: string[] = [this.runtime.config.homesRoot, this.runtime.config.dataRoot];
    for (const w of this.registry.list()) if (w.storage) out.push(w.storage.awd, w.storage.data);
    return out;
  }

  private storageSupported(): boolean {
    return platformFor().id === "darwin";
  }

  /** What the Storage dialog shows for one workspace. */
  storageInfo(id: string): { supported: boolean; location: "default" | "external"; root: string | null; available: boolean; reason: string | null; previous: { paths: string[]; at: string } | null; defaultFreeBytes: number | null; image: { path: string; mounted: boolean; volname: string } | null } {
    const ws = this.registry.get(id);
    if (!ws) throw new Error(`unknown local workspace ${id}`);
    let available = true;
    let reason: string | null = null;
    try {
      assertStorageReady(id, ws.storage, this.storagePaths(id));
    } catch (err) {
      available = false;
      reason = err instanceof Error ? err.message : String(err);
    }
    return {
      supported: this.storageSupported(),
      location: ws.storage ? "external" : "default",
      root: ws.storage?.root ?? null,
      available,
      reason,
      previous: ws.previousStorage ?? null,
      defaultFreeBytes: hostProbes.freeBytes(homedir()),
      image: ws.storage?.image ? { path: ws.storage.image.path, mounted: existsSync(ws.storage.root), volname: basename(ws.storage.image.mountPoint) } : null,
    };
  }

  // ---- APFS disk image on a non-APFS drive (card 4425bf3b) ----

  /** Remount the workspace's disk image when it is not attached. A missing host drive surfaces as the usual unavailable-storage error. */
  async ensureStorageImage(storage: WorkspaceStorage | undefined): Promise<void> {
    if (!storage?.image) return;
    try {
      await ensureImageMounted(storage.image, hostHdiutil.run);
    } catch (err) {
      if (err instanceof ImageUnavailableError) throw new StorageUnavailableError(err.reason, storage.root);
      throw err;
    }
  }

  /** App launch: attach every recorded disk image that is not mounted. Best effort; the start guard reports what is still missing. */
  async mountStorageImages(): Promise<void> {
    if (!this.storageSupported()) return;
    for (const ws of this.registry.list()) {
      try {
        await this.ensureStorageImage(ws.storage);
      } catch {
        // surfaced by the start guard and the Storage dialog
      }
    }
  }

  /** Dry-run of the create form: what the owner would be refused for, without touching the drive. */
  previewStorageImage(req: ImageRequest): { ok: true } | { ok: false; code: string; message: string } {
    if (!this.storageSupported()) return { ok: false, code: "unsupported_platform", message: "Disk images are only available on a Mac." };
    const anc = (() => {
      let cur = dirname(req.path);
      while (!existsSync(cur) && dirname(cur) !== cur) cur = dirname(cur);
      return cur;
    })();
    const problem = validateImageRequest(req, hostProbes.freeBytes(anc));
    if (problem) return { ok: false, code: "invalid_request", message: problem };
    if (existsSync(req.path)) return { ok: false, code: "path_exists", message: "A file already exists at that path. Choose a different file name." };
    return { ok: true };
  }

  createStorageImage(req: ImageRequest): Promise<ImageCreateResult> {
    return createAndMountImage(req, { run: hostHdiutil.run, freeBytes: hostProbes.freeBytes, platform: process.platform });
  }

  /** The disk image behind `root`, as recorded on the workspace (derived here, never taken from the UI). */
  private async imageFor(root: string | null): Promise<WorkspaceStorage["image"]> {
    if (!root) return undefined;
    const a = await imageContaining(root, hostHdiutil.run);
    return a?.mountPoint ? { path: a.path, mountPoint: realpathSync(a.mountPoint) } : undefined;
  }

  /** Workspaces whose data is on the same disk image as `id`'s (they all stop before the image is ejected). */
  workspacesOnImage(id: string): string[] {
    const img = this.registry.get(id)?.storage?.image;
    if (!img) return [];
    return this.registry.list().filter((w) => w.storage?.image?.path === img.path).map((w) => w.id);
  }

  /** Stop every workspace on this workspace's disk image, then eject it. Never forces. */
  async ejectStorageImage(id: string): Promise<{ ok: true } | { ok: false; message: string }> {
    const img = this.registry.get(id)?.storage?.image;
    if (!img) return { ok: false, message: "This workspace is not on a disk image." };
    for (const w of this.workspacesOnImage(id)) await this.stop(w);
    return detachImage(img.mountPoint, hostHdiutil.run);
  }

  /** Cap, stored bytes and shrink floor of the disk image behind `id`'s workspace; null when it is not on a mounted image. */
  async storageImageStats(id: string): Promise<ImageStats | null> {
    const img = this.registry.get(id)?.storage?.image;
    if (!img || !existsSync(img.mountPoint)) return null;
    return imageStats(img, { run: hostHdiutil.run, fs: hostImageFs });
  }

  /** Resize the disk image behind `id`. Stops every workspace on it first, never forces. */
  async resizeStorageImage(id: string, newGb: number, confirmShrink: boolean): Promise<ImageOpResult> {
    const img = this.registry.get(id)?.storage?.image;
    if (!img) return { ok: false, code: "no_image", message: "This workspace is not on a disk image." };
    if (!this.storageSupported()) return { ok: false, code: "unsupported_platform", message: "Disk images are only available on a Mac." };
    if (!existsSync(img.mountPoint)) return { ok: false, code: "not_mounted", message: "The disk image is not mounted. Open the workspace to mount it, then try again." };
    return resizeImage(img, newGb, confirmShrink === true, { run: hostHdiutil.run, fs: hostImageFs }, async () => {
      for (const w of this.workspacesOnImage(id)) await this.stop(w);
    });
  }

  /**
   * Rename the volume of the disk image behind `id` (mounted, nothing on it running). The mount point changes, so the two
   * data links and every recorded path of the workspaces on the image are rewritten; any failure puts the old name back.
   */
  async renameStorageImage(id: string, newName: string): Promise<ImageOpResult> {
    const img = this.registry.get(id)?.storage?.image;
    if (!img) return { ok: false, code: "no_image", message: "This workspace is not on a disk image." };
    if (!this.storageSupported()) return { ok: false, code: "unsupported_platform", message: "Disk images are only available on a Mac." };
    if (!existsSync(img.mountPoint)) return { ok: false, code: "not_mounted", message: "The disk image is not mounted. Open the workspace to mount it, then try again." };
    const members = this.workspacesOnImage(id);
    if (members.some((w) => this.running.has(w))) return { ok: false, code: "running", message: "A workspace on this disk image is running. Stop it first, then rename." };
    const oldMp = img.mountPoint;
    const r = await renameImageVolume(oldMp, newName, hostDiskutil.run);
    if (!r.ok) return r;
    // diskutil may report /Volumes/<name>; the registry keeps the realpath the image reported at attach time.
    const newMp = existsSync(r.mountPoint) ? realpathSync(r.mountPoint) : r.mountPoint;
    const swap = (p: string): string => (p === oldMp ? newMp : p.startsWith(`${oldMp}/`) ? newMp + p.slice(oldMp.length) : p);
    const done: Array<{ id: string; before: WorkspaceStorage }> = [];
    try {
      for (const w of members) {
        const row = this.registry.get(w);
        const st = row?.storage;
        if (!st) continue;
        const next: WorkspaceStorage = { ...st, root: swap(st.root), awd: swap(st.awd), data: swap(st.data), image: st.image ? { ...st.image, mountPoint: newMp } : st.image };
        // Recorded before the first link is touched, so a failure half way through this member is rolled back too.
        done.push({ id: w, before: st });
        const paths = this.storagePaths(w);
        for (const [link, real] of [[paths.defaultAwd, next.awd], [paths.defaultData, next.data]] as const) {
          try {
            unlinkSync(link);
          } catch {
            // missing link: recreated below
          }
          symlinkSync(real, link);
        }
        this.registry.setStorage(w, next, row.previousStorage);
      }
    } catch (err) {
      for (const d of done.reverse()) {
        const paths = this.storagePaths(d.id);
        for (const [link, real] of [[paths.defaultAwd, d.before.awd], [paths.defaultData, d.before.data]] as const) {
          try {
            unlinkSync(link);
          } catch {
            // already gone
          }
          try {
            symlinkSync(real, link);
          } catch {
            // best effort
          }
        }
        this.registry.setStorage(d.id, d.before, this.registry.get(d.id)?.previousStorage);
      }
      await renameImageVolume(newMp, basename(oldMp), hostDiskutil.run, () => false);
      return { ok: false, code: "rename_failed", message: `The disk image was renamed back because its links could not be updated (${(err as NodeJS.ErrnoException).code ?? "error"}).` };
    }
    return { ok: true };
  }

  /** The AW disk image a mounted volume belongs to, for the picker label: its host drive. */
  private async imageLabels(): Promise<Map<string, { hostName: string }>> {
    const out = new Map<string, { hostName: string }>();
    const known = new Set(this.registry.list().map((w) => w.storage?.image?.path).filter((p): p is string => !!p));
    for (const a of await attachedImages(hostHdiutil.run)) {
      if (!a.mountPoint || !a.path.toLowerCase().endsWith(IMAGE_EXT)) continue;
      if (!known.has(a.path) && basename(dirname(a.path)) !== STORAGE_DIR) continue;
      const host = /^\/Volumes\/([^/]+)/.exec(a.path);
      out.set(a.mountPoint, { hostName: host ? host[1]! : "this Mac" });
    }
    return out;
  }

  /** Dry-run of the destination checks (what the picker shows before the owner confirms). */
  async checkStorageTarget(id: string | null, root: string): Promise<TargetResult> {
    const ws = id ? this.registry.get(id) : undefined;
    if (id && !ws) throw new Error(`unknown local workspace ${id}`);
    const sources: string[] = [];
    if (id) {
      const paths = this.storagePaths(id);
      try {
        sources.push(...[paths.defaultAwd, paths.defaultData].map((p) => realpathSync(p)));
      } catch {
        // unavailable source: the move itself reports it
      }
    }
    return checkTarget({ root, id: id ?? "new", platform: process.platform, sources, protectedDirs: this.protectedDirs(), currentRoot: ws?.storage?.root ?? null }, hostProbes);
  }

  /** Mounted volumes under /Volumes with free space and whether they can hold a workspace. */
  async storageVolumes(): Promise<Array<{ name: string; path: string; freeBytes: number | null; fsType: string | null; allowed: boolean; image?: { hostName: string } }>> {
    if (!this.storageSupported()) return [];
    let names: string[] = [];
    try {
      names = readdirSync("/Volumes");
    } catch {
      return [];
    }
    const labels = await this.imageLabels();
    const out = [];
    for (const name of names) {
      const path = join("/Volumes", name);
      const fsType = await hostProbes.fsType(path);
      let image: { hostName: string } | undefined;
      try {
        image = labels.get(realpathSync(path)) ?? labels.get(path);
      } catch {
        image = labels.get(path);
      }
      out.push({ name, path, freeBytes: hostProbes.freeBytes(path), fsType, allowed: isAllowedFs(fsType), ...(image ? { image } : {}) });
    }
    return out;
  }

  /** Set up an empty workspace on `root` before its first start (first-run picker). */
  async prepareStorage(id: string, root: string): Promise<void> {
    const ws = this.registry.get(id);
    if (!ws) throw new Error(`unknown local workspace ${id}`);
    const fresh = await prepareFreshStorage(root, id, this.storagePaths(id), process.platform, this.protectedDirs(), hostProbes);
    const image = await this.imageFor(fresh.root);
    this.registry.setStorage(id, image ? { ...fresh, image } : fresh);
  }

  /** Move ONE workspace's data to `root` (null = back to the default disk). Caller holds the setup slot. Other workspaces are untouched. */
  async moveStorage(id: string, root: string | null, authPublicKey: string, onProgress: (p: { phase: MovePhase; doneBytes?: number; totalBytes?: number }) => void, beforeStop: () => void = () => undefined): Promise<WorkspaceStorage | undefined> {
    await this.cleanupSettled();
    const ws = this.registry.get(id);
    if (!ws) throw new Error(`unknown local workspace ${id}`);
    if (this.shuttingDown) throw new Error("app is quitting");
    const wasRunning = this.running.has(id);
    const image = await this.imageFor(root);
    const watched = this.supervisor.watching(id);
    this.supervisor.unwatch(id);
    const p = (async () => {
      const r = await moveWorkspaceStorage(root, {
        id,
        platform: process.platform,
        paths: this.storagePaths(id),
        storage: ws.storage,
        previous: ws.previousStorage,
        protectedDirs: this.protectedDirs(),
        probes: hostProbes,
        wasRunning,
        stop: async () => {
          beforeStop(); // the checks passed: only now close the workspace window
          // Stop only this workspace's engine, even when it is not in `running` (its VM may still be up).
          this.supervisor.unwatch(id); // the smoke start of a stopped workspace watches it; a deliberate stop must not be "recovered"
          await this.runtime.stop(id);
          await this.fronts.get(id)?.close();
          this.fronts.delete(id);
          this.running.delete(id);
        },
        start: async () => {
          await this.start(id, authPublicKey, () => undefined);
        },
        // The undo path persists the OLD storage object, which must keep its own image record.
        persist: (storage, previous) => this.registry.setStorage(id, storage && storage !== ws.storage && image ? { ...storage, image } : storage, previous),
        onProgress,
      });
      return r.storage && image ? { ...r.storage, image } : r.storage;
    })();
    this.recovering = p;
    try {
      return await p;
    } catch (err) {
      if (watched && this.running.has(id)) this.supervisor.watch(id);
      throw err;
    } finally {
      if (this.recovering === p) this.recovering = null;
    }
  }

  /** Explicit delete of the copies a move left behind. */
  deletePreviousStorage(id: string): number {
    const ws = this.registry.get(id);
    if (!ws?.previousStorage) return 0;
    const n = deletePreviousCopies(ws.previousStorage, id, this.storagePaths(id), ws.storage);
    this.registry.clearPreviousStorage(id);
    return n;
  }

  /** Registers `work` as the in-flight runtime operation so quit (stopAll) waits for all of it. */
  trackOperation<T>(work: () => Promise<T>): Promise<T> {
    const p = work();
    this.recovering = p;
    return p.finally(() => {
      if (this.recovering === p) this.recovering = null;
    });
  }

  /** Stop every running workspace (app quit). Best effort per workspace so one failure does not strand the rest. */
  async stopAll(): Promise<void> {
    this.shuttingDown = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.supervisor.unwatchAll();
    // A recovery already past its checks may be mid `machine start`: wait for it so we stop what it started.
    await this.recovering?.catch(() => undefined);
    // An upgrade may have brought a VM up for a workspace that never entered `running`: stop those too.
    const ids = [...new Set([...this.running, ...this.upgraded])];
    for (const id of ids) {
      try {
        await this.fronts.get(id)?.close();
        this.fronts.delete(id);
        await this.runtime.stop(id);
      } catch {
        // machine may already be gone
      } finally {
        this.running.delete(id);
      }
    }
  }
}

// ---- identity public key (pinned into the container as AW_AUTH_PUBLIC_KEY) ----
const keyFile = () => join(app.getPath("userData"), "identity-public-key.pem");

export async function fetchIdentityPublicKey(fetchFn: typeof fetch = fetch): Promise<string> {
  const res = await fetchFn(`${API_BASE}/api/identity/public-key`);
  if (!res.ok) throw new Error(`public key fetch failed (${res.status})`);
  const pem = (await res.text()).trim();
  if (!pem.includes("BEGIN PUBLIC KEY")) throw new Error("public key response was not a PEM");
  return pem;
}

/** Fresh key when reachable (cached), else the cached copy (offline start). */
export async function identityPublicKey(): Promise<string> {
  try {
    const pem = await fetchIdentityPublicKey();
    mkdirSync(dirname(keyFile()), { recursive: true });
    writeFileSync(keyFile(), pem);
    return pem;
  } catch (err) {
    if (existsSync(keyFile())) return readFileSync(keyFile(), "utf8");
    throw err;
  }
}

/** The cached key, or null. Recovery reads this first so a stalled identity endpoint cannot hold the setup slot. */
export function cachedIdentityPublicKey(): string | null {
  try {
    return existsSync(keyFile()) ? readFileSync(keyFile(), "utf8") : null;
  } catch {
    return null;
  }
}
