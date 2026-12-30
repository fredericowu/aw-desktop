// Per-workspace podman runtime for standalone local workspaces (card 41f5bf3b,
// design v2 + Mac spike run 693a0c89). No electron imports; every process spawn
// goes through an injectable Runner so command construction is unit-testable.
//
// Spike facts this encodes:
//  - podman allows ONE running VM per HOME ("only one VM can be active at a
//    time"), so each workspace gets its own HOME, its own short TMPDIR (macOS
//    unix-socket path limit) and CONTAINERS_MACHINE_PROVIDER. The user's own
//    default machine / HOME is never involved.
//  - `podman unshare chown` does not exist on the remote client and was not
//    needed (virtiofs bind mounts). Nothing here chowns.
//  - core boots healthy with AW_BACKEND_URL / AW_WORKSPACE_HOST_TOKEN unset.
import { execFile } from "node:child_process";
import { darwinPlatform, type EnginePlatform } from "./enginePlatform";
import { get as httpGet } from "node:http";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { machineConfigPath, machineHelperPids, pinMountSources } from "./machineGuard";
import { basename, dirname, join, posix, relative, isAbsolute } from "node:path";
import type { LocalWorkspace } from "./localRegistry";
import { FLOOR_OVERRIDE_FILE, resolveFloor, type Floor, type StorageReading } from "./enginePreflight";

/** Pinned public tag (v0.165.0: ui_changed push + app_revs, required for live menu updates). Not `latest`: the bundled UI must match the core. */
export const WORKSPACE_IMAGE = "ghcr.io/fredericowu/aw-workspace:v0.199.0";
/** Image every workspace created before per-workspace pinning was seeded from. */
export const LEGACY_WORKSPACE_IMAGE = "ghcr.io/fredericowu/aw-workspace:v0.158.0";
// Same pinned digests as aw-remote-host bootstrap/{postgres,redis}/install.sh.
export const POSTGRES_IMAGE =
  "docker.io/pgvector/pgvector@sha256:1d533553fefe4f12e5d80c7b80622ba0c382abb5758856f52983d8789179f0fb";
export const REDIS_IMAGE =
  "docker.io/library/redis@sha256:a8f08480e1f88f2647fed492d1178c06abb0d0c1fbf02c682a61e2f483fb3954";
/** The install preflight's registry probe: docker.io/library/hello-world, pinned by its multi-arch index digest
 * (11 KB index, one layer of a few KB). A digest, never a tag, so the probe can't drift into pulling something big. */
export const TEST_PULL_IMAGE =
  "docker.io/library/hello-world@sha256:1e4c05b897a751332ce85c7e9449da2d93514ea2dea6dbb0e2753c9e949b2bfa";

/** Top-level entries of the core image that an upgrade never overwrites: runtime state (installed apps, secrets,
 * venv under .aw-workspace), the user's own checkouts, and CLI credentials. Mirrors aw-remote-host's
 * syncWorkspaceSource, plus the user-owned directories a local workspace can also hold. */
export const UPGRADE_PRESERVED = new Set([
  ".aw-workspace", "apps", "repos", ".tmp", ".worktrees",
  ".claude", ".claude.json", ".codex", ".copilot", ".cursor",
  ".ssh", ".git-credentials", ".gitconfig",
]);

/** The image a workspace is pinned to (absent pin = created before per-workspace pinning). */
export const pinnedImage = (ws: Pick<LocalWorkspace, "image">): string => ws.image ?? LEGACY_WORKSPACE_IMAGE;

/** True when the workspace runs a different core image than the bundled one. */
export const upgradeAvailable = (ws: Pick<LocalWorkspace, "image">): boolean => pinnedImage(ws) !== WORKSPACE_IMAGE;

type UpgradePhase = "staged" | "stopped" | "dumped" | "swapping" | "core_starting" | "committed" | "rolled_back";
const PHASE_ORDER: UpgradePhase[] = ["staged", "stopped", "dumped", "swapping", "core_starting", "committed", "rolled_back"];

/** Persisted before the first destructive step, so a crash at any point can be undone (or finished) on the next start. */
interface UpgradeJournal {
  v: 1;
  from: string;
  to: string;
  phase: UpgradePhase;
  /** Scratch dir holding the staged tree and the backed-up entries; a sibling of the workspace dir. */
  root: string;
  dump: string;
  replace: string[];
  add: string[];
}

export class UpgradeFailedError extends Error {
  constructor(
    public readonly cause: unknown,
    /** True when the previous core is running again (or was never touched). False: needs attention, a retry resumes the rollback. */
    public readonly rolledBack: boolean,
  ) {
    super(`upgrade failed (${rolledBack ? "rolled back" : "NOT rolled back"}): ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "UpgradeFailedError";
  }
}

export interface UpgradeOptions {
  authPublicKey?: string;
  onStep?: (step: string) => void;
  healthTimeoutMs?: number;
  /** Image to move to. Defaults to the bundled WORKSPACE_IMAGE. */
  targetImage?: string;
  /** Called once the new core is healthy, BEFORE the old container is discarded: persist the new pin here. */
  onCommit?: (image: string) => void;
}

/** wsl.exe's generic failure code, returned when it cannot start a command in a distro that is up a moment later. */
const TRANSIENT_WSL = /exit status 0xffffffff/i;
const SSH_ATTEMPTS = 4;
/** `machine start` tries for a guest whose sshd was not reachable in time, and the pause between them. */
const START_ATTEMPTS = 3;
const START_RETRY_DELAY_MS = 20_000;
const SSH_NOT_READY = /not listening on ssh port|did not transition into running state/i;
const CONTAINER_WORKDIR = "/opt/aw-workspace";
const CONTAINER_HOME = "/home/ubuntu";
const CONTAINER_SOCK = "/run/podman.sock";
const CORE_PORT = 9030; // port INSIDE the container; the host side is apiPort

export interface RunOpts {
  /** The COMPLETE environment for the child: nothing is inherited. */
  env: Record<string, string>;
  timeoutMs?: number;
}
export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type Runner = (cmd: string, args: string[], opts: RunOpts) => Promise<RunResult>;

export class PodmanCommandError extends Error {
  constructor(
    public readonly args: string[],
    public readonly result: RunResult,
  ) {
    super(`podman ${args.slice(0, 4).join(" ")} failed (exit ${result.code}): ${result.stderr.trim() || result.stdout.trim()}`);
    this.name = "PodmanCommandError";
  }
}

/** A published host port is already taken (all WSL distros share ONE network namespace, W0 Q3, so a port held by
 * another distro or by aw-ubuntu is invisible to the Windows-side probe). The caller bumps the port and retries. */
export class PortConflictError extends Error {
  constructor(
    public readonly port: number,
    public readonly cause: unknown,
  ) {
    super(`host port ${port} is already in use`);
    this.name = "PortConflictError";
  }
}
const PORT_IN_USE = /address already in use|port is already allocated|bind: address/i;

type ExecFileFn = typeof execFile;
const killTreeWin = (pid: number) => {
  // execFile's own timeout kills podman.exe only; wsl.exe and the proxy helpers would survive it.
  execFile("taskkill", ["/PID", String(pid), "/T", "/F"], () => undefined);
};

/** Runner for one platform. Darwin: plain execFile, timeout only when the caller gave one (unchanged).
 * Windows: a default timeout, and on expiry the whole process tree is killed. */
export function makeExecRunner(
  platform: EnginePlatform = darwinPlatform,
  exec: ExecFileFn = execFile,
  killTree: (pid: number) => void = killTreeWin,
): Runner {
  return (cmd, args, opts) =>
    new Promise((resolve) => {
      const timeoutMs = opts.timeoutMs ?? platform.defaultTimeoutMs;
      const own = platform.treeKill && timeoutMs > 0; // we own the timer so we can kill the tree
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (r: RunResult) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(r);
      };
      const child = exec(
        cmd,
        args,
        { env: opts.env, timeout: own ? 0 : timeoutMs, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout, stderr) => {
          const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
          settle({ code, stdout: String(stdout), stderr: err && !stderr ? String(err.message) : String(stderr) });
        },
      );
      if (own) {
        timer = setTimeout(() => {
          // Settle AT the deadline: a helper holding the output pipe open can delay (or fake a success
          // for) execFile's own callback, so the result must not wait for it. Cleanup runs independently.
          settle({ code: 1, stdout: "", stderr: `timed out after ${Math.round(timeoutMs / 1000)}s` });
          if (child.pid !== undefined) killTree(child.pid);
          child.kill();
        }, timeoutMs);
      }
    });
}

export const execRunner: Runner = makeExecRunner();

export interface FsOps {
  mkdirp(p: string): void;
  writeFile(p: string, data: string, mode?: number): void;
  readFile(p: string): string | null;
  isEmptyDir(p: string): boolean;
  /** Recursive, forced delete; a missing path is not an error. */
  rmrf(p: string): void;
  /** Atomic move on one filesystem. Throws when `from` is missing. */
  rename(from: string, to: string): void;
  /** Entry names of a directory; [] when it does not exist. */
  listDir(p: string): string[];
  exists(p: string): boolean;
}
export const realFs: FsOps = {
  mkdirp: (p) => void mkdirSync(p, { recursive: true }),
  writeFile: (p, d, mode) => writeFileSync(p, d, mode ? { mode } : undefined),
  readFile: (p) => (existsSync(p) ? readFileSync(p, "utf8") : null),
  isEmptyDir: (p) => {
    try {
      return readdirSync(p).length === 0;
    } catch (err) {
      // Only a genuinely absent path counts as empty; EACCES etc. must not look like "nothing here".
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return true;
      throw err;
    }
  },
  rmrf: (p) => rmSync(p, { recursive: true, force: true }),
  rename: (from, to) => renameSync(from, to),
  listDir: (p) => {
    try {
      return readdirSync(p);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return [];
      throw err;
    }
  },
  exists: (p) => existsSync(p),
};

export interface RuntimeConfig {
  /** Absolute path of the podman binary (vendored or system). */
  podmanPath: string;
  /** App data dir: per-workspace podman HOMEs live under <homesRoot>/<id>/home. */
  homesRoot: string;
  /** Workspace data root, e.g. ~/aw-workspaces. Must be under the real $HOME or shared into the VM. */
  dataRoot: string;
  /** Short dir for TMPDIR (default: the platform's, /tmp on macOS). Per workspace: <tmpRoot>/aw-<id>. */
  tmpRoot?: string;
  /** PATH handed to podman (gvproxy/vfkit/krunkit live next to it). */
  path: string;
  /** Platform seam; absent means macOS, the pre-seam behaviour. */
  platform?: EnginePlatform;
  arch?: string;
  image?: string;
  workers?: number;
  machine?: { cpus?: number; memoryMiB?: number; diskGiB?: number };
}

export interface RuntimeDeps {
  run?: Runner;
  fs?: FsOps;
  /** HTTP status of GET url, or 0 on connection failure. */
  httpStatus?: (url: string) => Promise<number>;
  sleep?: (ms: number) => Promise<void>;
  newSecret?: () => string;
  now?: () => number;
  /** Free bytes of the host filesystem holding `dir`, or null when unknown. On Windows the distro's own df
   * shows the virtual disk's ceiling, not what is really left. (QA saw one ext4.vhdx per workspace home, so the
   * old "all distros share one VHDX" note is not what was measured.) */
  hostFreeBytes?: (dir: string) => number | null;
  /** Allocated bytes of THIS workspace's own WSL disk file (ext4.vhdx), found under its own `home` only, or null when
   * it is not found exactly once. Windows only. Null means no credit for space free inside the file. */
  diskFileBytes?: (home: string) => number | null;
  /** Logical (apparent) bytes of THIS machine's raw disk image under its own `home`, or null when it is not found exactly once.
   * `podman machine set --disk-size` truncates this file before it saves the new size, so after a half-done resize the
   * file can be larger than the saved setting. macOS only. */
  machineDiskBytes?: (home: string, machine: string) => number | null;
  /** Resolves symlinks (default fs.realpathSync); injected so tests need no real links. */
  realpath?: (p: string) => string;
  /** SIGKILL a pid (default process.kill); injected so tests never signal a real process. */
  kill?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
}

/** The one `<machine>*.raw` image under `home` (bounded walk, symlinks not followed), its logical size; null on zero or several. */
export function findMachineDiskBytes(home: string, machine: string): number | null {
  const found: number[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 12 || found.length > 1) return;
    let ents;
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (e.isSymbolicLink()) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && e.name.startsWith(machine) && e.name.endsWith(".raw")) {
        try {
          found.push(statSync(p).size);
        } catch {
          found.push(-1);
        }
      }
    }
  };
  walk(home, 0);
  return found.length === 1 && found[0] >= 0 ? found[0] : null;
}

/** Bytes the Windows disk file holds beyond the guest's "used" (filesystem journal and tables), subtracted from the
 * credit so a fresh workspace gets about none. [W0-unverified] a starting value: measure on a fixture and correct. */
export const WINDOWS_DISK_OVERHEAD_BYTES = 512 * 1024 ** 2;
const DISK_FILE_NAME = "ext4.vhdx";

/** Physical bytes of a file. Windows reports no block count (libuv leaves it 0) and a WSL vhdx is not sparse, so its size
 * is what is allocated. Elsewhere `blocks` is authoritative INCLUDING a measured zero (a sparse file); a missing count is
 * unknown (-1, so the caller grants no credit). */
export function allocatedBytes(st: { size: number; blocks?: number }, platform: string): number {
  if (platform === "win32") return st.size;
  return typeof st.blocks === "number" ? st.blocks * 512 : -1;
}

/** The one disk file named ext4.vhdx under `home` (bounded walk, symlinks not followed), its allocated size; null on zero or several. */
export function findDiskFileBytes(home: string, platform: string = process.platform): number | null {
  const found: number[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 12 || found.length > 1) return;
    let ents;
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (e.isSymbolicLink()) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && e.name.toLowerCase() === DISK_FILE_NAME) {
        try {
          const st = statSync(p);
          found.push(allocatedBytes(st, platform));
        } catch {
          found.push(-1);
        }
      }
    }
  };
  walk(home, 0);
  return found.length === 1 && found[0] >= 0 ? found[0] : null;
}

const GIB = 1024 ** 3;
/** Largest disk the picker may ask for. */
export const MAX_DISK_GIB = 2048;
/** Free space the host keeps beyond the growth itself, so a full guest disk never leaves the Mac without room. */
export const DISK_GROW_HOST_RESERVE_BYTES = 10 * GIB;

export type GrowDiskCode =
  | "unsupported" | "invalid_size" | "unknown_current" | "not_larger" | "host_space_unknown" | "host_space" | "set_failed" | "verify_failed"
  // shrink and previous disk
  | "not_smaller" | "below_min" | "engine_unreachable" | "storage_unknown" | "named_volumes" | "previous_exists" | "previous_missing"
  | "upgrade_in_progress" | "resize_pending" | "registry_unreachable" | "images_missing" | "check_failed" | "shrink_failed";

/** Smallest disk a shrink may target: the space in use plus the install floor, rounded up to a multiple of 10 GiB. */
export function minDiskGiB(usedBytes: number, floorBytes: number): number {
  return Math.ceil((usedBytes + floorBytes) / GIB / 10) * 10;
}

type ResizePhase = "begin" | "renamed" | "committed" | "swapping";
/** Persisted before the first rename of a shrink or a restore, so a crash at any point ends on the old or the new machine. */
interface ResizeJournal {
  v: 1;
  phase: ResizePhase;
  /** Size of the disk now in `home` (committed) or being built (begin, renamed). */
  target_gib: number;
  /** Size of the disk kept in `home.prev` once committed. */
  previous_gib: number;
  cpus: number;
  memory_mib: number;
  /** Image archive file names inside the workspace's home root; removed on commit and on rollback. */
  tars: string[];
  /** swapping only: the sizes once the swap is done, to tell "not started" from "done" when the swap dir is gone. */
  after?: { target_gib: number; previous_gib: number };
}
const RESIZE_PHASES: ResizePhase[] = ["begin", "renamed", "committed", "swapping"];
const RESIZE_TARS = ["images.tar", "images-0.tar", "images-1.tar", "images-2.tar"];

/** CPUs and memory (MiB) from `podman machine inspect`, null when absent. */
export function parseMachineResources(stdout: string): { cpus: number; memoryMiB: number } | null {
  try {
    const r = (JSON.parse(stdout) as Array<{ Resources?: { CPUs?: unknown; Memory?: unknown } }>)?.[0]?.Resources;
    const cpus = r?.CPUs;
    const mem = r?.Memory;
    return typeof cpus === "number" && cpus > 0 && typeof mem === "number" && mem > 0 ? { cpus, memoryMiB: mem } : null;
  } catch {
    return null;
  }
}

export interface ShrinkReading {
  supported: boolean;
  reason?: string;
  blockers: string[];
  previous: { size_gib: number | null; bytes_on_host: number | null } | null;
}

/** A refusal or failure of a disk grow; `message` is shown to the user as is. */
export class GrowDiskError extends Error {
  constructor(readonly code: GrowDiskCode, message: string, readonly cause?: unknown) {
    super(message);
    this.name = "GrowDiskError";
  }
}

/** DiskSize (GiB) from `podman machine inspect` JSON, or null when absent or unparseable. */
export function parseMachineDiskGiB(stdout: string): number | null {
  try {
    const d = (JSON.parse(stdout) as Array<{ Resources?: { DiskSize?: unknown } }>)?.[0]?.Resources?.DiskSize;
    return typeof d === "number" && Number.isFinite(d) && d > 0 ? d : null;
  } catch {
    return null;
  }
}

export const machineName = (id: string) => `aw-${id}`;
export const networkName = (id: string) => `aw-${id}`;
export const containerNames = (id: string) => ({
  postgres: `aw-${id}-postgres`,
  redis: `aw-${id}-redis`,
  workspace: `aw-${id}-workspace`,
});

export interface WorkspacePaths {
  home: string; // podman HOME (NOT the user's)
  tmp: string;
  data: string;
  workspace: string;
  homeData: string;
  postgres: string;
  redis: string;
  passwordFile: string;
}

/** Per-workspace data root INSIDE the distro (dataLayout "distro" only). */
export const distroRoot = (plat: EnginePlatform, id: string): string => posix.join(plat.distroDataRoot, id);

export function workspacePaths(cfg: RuntimeConfig, id: string): WorkspacePaths {
  const plat = cfg.platform ?? darwinPlatform;
  const data = join(cfg.dataRoot, id);
  // `data` and the password file stay on the host (the password must be readable without the VM running).
  // On a "distro" layout the four bind-mount sources are POSIX paths inside the machine, not host paths.
  const inDistro = plat.dataLayout === "distro";
  const droot = distroRoot(plat, id);
  return {
    home: join(cfg.homesRoot, id, "home"),
    tmp: join(cfg.tmpRoot ?? plat.tmpRoot(cfg.homesRoot), `aw-${id}`),
    data,
    workspace: inDistro ? posix.join(droot, "workspace") : join(data, "workspace"),
    homeData: inDistro ? posix.join(droot, "home") : join(data, "home"),
    postgres: inDistro ? posix.join(droot, "postgres") : join(data, "postgres"),
    redis: inDistro ? posix.join(droot, "redis") : join(data, "redis"),
    passwordFile: join(data, "postgres-password"),
  };
}

/** Linux interface names are capped at 15 bytes; the shared netns (W0 Q3) means two distros' bridges would
 * otherwise both be called podman1. */
export const bridgeName = (id: string): string => `aw${id}`.slice(0, 15);

const SUBNET_FIRST = 16; // 10.89.0.0/24 is the default podman1 bridge (W0 Q3); stay clear of the low range
const SUBNET_LAST = 250;
/** First free 10.89.N.0/24 given the machine's `ip -4 route` output (which, in the shared netns, lists every distro's
 * bridge, ours or not) and the subnets our other workspaces already hold. `seed` spreads the starting point. */
export function pickSubnet(routeOutput: string, seed: string, held: ReadonlySet<string> = new Set()): string {
  const used = new Set<string>(held);
  // Every destination in the table, with its real prefix length: a /17 covers many /24s, not just the first.
  const routes: Array<[number, number]> = []; // [network, prefix length]
  for (const m of routeOutput.matchAll(/^\s*(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?/gm)) {
    const ip = ((+m[1]! << 24) | (+m[2]! << 16) | (+m[3]! << 8) | +m[4]!) >>> 0;
    routes.push([ip, m[5] === undefined ? 32 : +m[5]]);
  }
  const overlaps = (n: number): boolean => {
    const cand = ((10 << 24) | (89 << 16) | (n << 8)) >>> 0;
    return routes.some(([net, len]) => {
      if (len === 0) return false; // the default route covers everything; it is not a taken subnet
      const l = Math.min(len, 24); // two prefixes overlap iff they agree on the shorter one
      const m2 = (~0 << (32 - l)) >>> 0;
      return ((net & m2) >>> 0) === ((cand & m2) >>> 0);
    });
  };
  const span = SUBNET_LAST - SUBNET_FIRST + 1;
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  for (let i = 0; i < span; i++) {
    const n = SUBNET_FIRST + ((h + i) % span);
    const cand = `10.89.${n}.0/24`;
    if (!used.has(cand) && !overlaps(n)) return cand;
  }
  throw new Error("no free 10.89.x.0/24 subnet left for the workspace network");
}

export function machineProvider(arch: string = process.arch): string {
  return darwinPlatform.provider(arch);
}

/** The ONLY env podman ever sees: own HOME, short TMPDIR, provider, and the bundled helper dir.
 * Nothing inherited (no CONTAINER_HOST etc.). CONTAINERS_HELPER_BINARY_DIR makes podman take
 * gvproxy/vfkit/krunkit from the signed engine next to it; without it podman searches its default
 * helper dirs first (Homebrew's), so a Mac with brew podman would boot the VM with unbundled helpers. */
export function podmanEnv(cfg: RuntimeConfig, id: string): Record<string, string> {
  const p = workspacePaths(cfg, id);
  const plat = cfg.platform ?? darwinPlatform;
  return plat.env({
    home: p.home,
    tmp: p.tmp,
    path: cfg.path,
    provider: plat.provider(cfg.arch ?? process.arch),
    helperDir: dirname(cfg.podmanPath),
  });
}

export function containersConf(cfg: RuntimeConfig): string {
  return `[machine]\nprovider = "${(cfg.platform ?? darwinPlatform).provider(cfg.arch ?? process.arch)}"\n`;
}

// ---- pure argument builders (no connection prefix; LocalRuntime adds it) ----

export function machineInitArgs(cfg: RuntimeConfig, id: string, sizing?: { cpus?: number; memoryMiB?: number; diskGiB?: number }): string[] {
  const m = { ...(cfg.machine ?? {}), ...(sizing ?? {}) };
  const p = workspacePaths(cfg, id);
  return [
    "machine", "init", machineName(id),
    ...(cfg.platform ?? darwinPlatform).machineInitFlags(p.data, m),
    "--now=false",
  ];
}

export function postgresRunArgs(id: string, password: string, dataDir: string, extra: string[] = []): string[] {
  const n = containerNames(id);
  return [
    "run", "-d", ...extra, "--name", n.postgres, "--network", networkName(id),
    "-e", `POSTGRES_PASSWORD=${password}`,
    "-v", `${dataDir}:/var/lib/postgresql/data`,
    POSTGRES_IMAGE,
  ];
}

export function redisRunArgs(id: string, dataDir: string, extra: string[] = []): string[] {
  const n = containerNames(id);
  return [
    "run", "-d", ...extra, "--name", n.redis, "--network", networkName(id),
    "-v", `${dataDir}:/data`,
    REDIS_IMAGE, "redis-server", "--appendonly", "yes",
  ];
}

export interface WorkspaceRunInput {
  ws: Pick<LocalWorkspace, "id" | "apiPort">;
  paths: Pick<WorkspacePaths, "workspace" | "homeData">;
  password: string;
  socketPath: string;
  image: string;
  workers: number;
  authPublicKey?: string;
  /** Platform container flags (EnginePlatform.containerFlags), e.g. --pids-limit 0 on Windows. */
  extraFlags?: string[];
}

export function workspaceEnvVars(i: WorkspaceRunInput): string[] {
  const n = containerNames(i.ws.id);
  const db = `postgresql+psycopg://postgres:${i.password}@${n.postgres}:5432/aw_workspace`;
  const vars: Record<string, string> = {
    AW_WORKSPACE: i.ws.id,
    AW_WORKSPACE_SCHEMA: `workspace_${i.ws.id}`,
    AWSERV_DB_URL: db,
    AW_WORKSPACE_DB_URL: db,
    AW_REDIS_URL: `redis://${n.redis}:6379/0`,
    AW_WORKSPACE_HOST_DIR: i.paths.workspace,
    AW_WORKSPACE_CONTAINER_DIR: CONTAINER_WORKDIR,
    AW_WORKSPACE_HOME_HOST_DIR: i.paths.homeData,
    AW_CONTAINER_SOCKET: CONTAINER_SOCK,
    AW_CONTAINER_NETWORK: networkName(i.ws.id),
    AW_WORKSPACE_WORKERS: String(i.workers),
  };
  // Standalone: AW_BACKEND_URL and AW_WORKSPACE_HOST_TOKEN are deliberately never set.
  if (i.authPublicKey) vars.AW_AUTH_PUBLIC_KEY = i.authPublicKey;
  return Object.entries(vars).map(([k, v]) => `${k}=${v}`);
}

export function workspaceRunArgs(i: WorkspaceRunInput): string[] {
  const n = containerNames(i.ws.id);
  const args = [
    "run", "-d", "--pull=never", ...(i.extraFlags ?? []), "--name", n.workspace, "--network", networkName(i.ws.id),
    "--restart=always", "--init", "--ulimit", "core=0",
    // Loopback only, never 0.0.0.0.
    "-p", `127.0.0.1:${i.ws.apiPort}:${CORE_PORT}`,
    "-v", `${i.paths.workspace}:${CONTAINER_WORKDIR}`,
    "-v", `${i.paths.homeData}:${CONTAINER_HOME}`,
    "-v", `${i.socketPath}:${CONTAINER_SOCK}`,
    "--security-opt", "label=disable",
  ];
  for (const e of workspaceEnvVars(i)) args.push("-e", e);
  args.push(i.image);
  return args;
}

const defaultStatus = (url: string): Promise<number> =>
  new Promise((resolve) => {
    const req = httpGet(url, { timeout: 3000 }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", () => resolve(0));
    req.on("timeout", () => (req.destroy(), resolve(0)));
  });

export interface StartOptions {
  authPublicKey?: string;
  /** Called with a short step name as bring-up progresses. */
  onStep?: (step: string) => void;
  healthTimeoutMs?: number;
  /** Supervisor recovery (ADR 0001, decision 3). A normal start leaves a running container alone;
   * recovery restarts a running-but-unhealthy core, and treats a VM that reports running while its
   * engine does not answer as dead. Never removes or re-creates a VM. */
  recover?: boolean;
}

export class LocalRuntime {
  private readonly run: Runner;
  /** Workspaces already restarted once in this process to pick up the cgroup patch. */
  private readonly controllerRestarted = new Set<string>();
  private readonly fs: FsOps;
  /** Workspaces whose shrink or restore THIS process is running: start() must not 'recover' those. */
  private readonly activeResize = new Set<string>();
  private readonly status: (url: string) => Promise<number>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly secret: () => string;
  private readonly clock: () => number;
  private readonly hostFree: (dir: string) => number | null;
  private readonly diskFile: (home: string) => number | null;
  private readonly machineDisk: (home: string, machine: string) => number | null;
  private readonly realpath: (p: string) => string;
  private readonly kill: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;

  /** The roots this runtime was built with (read-only view for the storage code). */
  get config(): Readonly<RuntimeConfig> {
    return this.cfg;
  }

  constructor(
    private readonly cfg: RuntimeConfig,
    deps: RuntimeDeps = {},
  ) {
    this.run = deps.run ?? (cfg.platform ? makeExecRunner(cfg.platform) : execRunner);
    this.fs = deps.fs ?? realFs;
    this.status = deps.httpStatus ?? defaultStatus;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.secret = deps.newSecret ?? (() => randomBytes(18).toString("hex"));
    this.clock = deps.now ?? Date.now;
    this.hostFree =
      deps.hostFreeBytes ??
      ((dir) => {
        try {
          const f = statfsSync(dir);
          return f.bavail * f.bsize;
        } catch {
          return null;
        }
      });
    this.diskFile = deps.diskFileBytes ?? findDiskFileBytes;
    this.machineDisk = deps.machineDiskBytes ?? findMachineDiskBytes;
    this.realpath = deps.realpath ?? realpathSync;
    this.kill = deps.kill ?? ((pid, signal) => void process.kill(pid, signal));
  }

  private get plat(): EnginePlatform {
    return this.cfg.platform ?? darwinPlatform;
  }
  private get extraFlags(): string[] {
    return this.plat.containerFlags();
  }
  /** A shell script inside the workspace's machine (`machine ssh`). Throws on non-zero. */
  private inDistro(id: string, script: string, timeoutMs = 60_000): Promise<RunResult> {
    return this.machineSsh(id, script, timeoutMs);
  }
  /** `machine ssh` with a bounded retry on wsl.exe's transient "exit status 0xffffffff" (seen on the Surface right after a
   * heavy image pull with the VM under memory pressure: the distro and socket were fine seconds later). Every script run
   * through here is idempotent, so repeating one is safe; any other failure is thrown on the first attempt. */
  private async machineSsh(id: string, script: string, timeoutMs = 120_000): Promise<RunResult> {
    // One budget for all attempts plus backoff, so a flaky wsl.exe cannot stretch the call to several timeouts.
    const deadline = this.clock() + timeoutMs;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.machineCmd(id, ["machine", "ssh", machineName(id), script], Math.max(1, deadline - this.clock()));
      } catch (err) {
        const transient = err instanceof PodmanCommandError && TRANSIENT_WSL.test(`${err.result.stderr}\n${err.result.stdout}`);
        const backoff = 2000 * attempt;
        if (!transient || attempt >= SSH_ATTEMPTS || this.clock() + backoff >= deadline) throw err;
        await this.sleep(backoff);
      }
    }
  }

  /** HTTP status of the core's health URL on `apiPort` (0 when it does not answer). */
  healthStatus(apiPort: number): Promise<number> {
    return this.status(`http://127.0.0.1:${apiPort}/api/health`);
  }

  /** Raw podman call under this workspace's isolated env. Resolves with the result whatever the exit code. */
  private raw(id: string, args: string[], timeoutMs?: number): Promise<RunResult> {
    return this.run(this.cfg.podmanPath, args, { env: podmanEnv(this.cfg, id), timeoutMs });
  }
  /** Container-engine call: explicit --connection, throws on non-zero (nothing is swallowed). */
  private async pm(id: string, args: string[], timeoutMs?: number): Promise<RunResult> {
    const full = ["--connection", machineName(id), ...args];
    const r = await this.raw(id, full, timeoutMs);
    if (r.code !== 0) throw new PodmanCommandError(full, r);
    return r;
  }
  /** Exit-code-as-answer probe (`container exists`, `network exists`): 0 = yes, 1 = no, anything else is an error. */
  private async exists(id: string, args: string[]): Promise<boolean> {
    const full = ["--connection", machineName(id), ...args];
    const r = await this.raw(id, full);
    if (r.code === 0) return true;
    if (r.code === 1) return false;
    throw new PodmanCommandError(full, r);
  }
  private async machineCmd(id: string, args: string[], timeoutMs?: number): Promise<RunResult> {
    const r = await this.raw(id, args, timeoutMs);
    if (r.code !== 0) throw new PodmanCommandError(args, r);
    return r;
  }

  /** Create the isolated HOME/TMPDIR/data dirs and the per-HOME containers.conf. Idempotent. */
  prepare(id: string): WorkspacePaths {
    const p = workspacePaths(this.cfg, id);
    // On a "distro" layout the four data dirs are paths inside the machine: ensureDistroDirs creates them once it is up.
    const hostDirs = this.plat.dataLayout === "distro" ? [p.home, p.tmp, p.data] : [p.home, p.tmp, p.data, p.workspace, p.homeData, p.postgres, p.redis];
    for (const d of hostDirs) this.fs.mkdirp(d);
    const confDir = join(p.home, ".config", "containers");
    this.fs.mkdirp(confDir);
    this.fs.writeFile(join(confDir, "containers.conf"), containersConf(this.cfg));
    return p;
  }

  // ---- machine lifecycle ----
  /** Raw `podman machine inspect` stdout for the About bridge. Throws on a non-zero exit. */
  async machineInspect(id: string): Promise<string> {
    return (await this.machineCmd(id, ["machine", "inspect", machineName(id)], 15_000)).stdout;
  }
  async machineExists(id: string): Promise<boolean> {
    const r = await this.machineCmd(id, ["machine", "list", "--format", "{{.Name}}"]);
    return r.stdout.split("\n").some((l) => l.trim().replace(/\*$/, "") === machineName(id));
  }
  async machineRunning(id: string): Promise<boolean> {
    const r = await this.machineCmd(id, ["machine", "list", "--format", "{{.Name}} {{.Running}}"]);
    return r.stdout.split("\n").some((l) => {
      const [n, running] = l.trim().split(/\s+/);
      return n?.replace(/\*$/, "") === machineName(id) && running === "true";
    });
  }
  async machineInit(id: string, sizing?: { cpus?: number; memoryMiB?: number; diskGiB?: number }): Promise<void> {
    this.prepare(id);
    await this.machineCmd(id, machineInitArgs(this.cfg, id, sizing), 600_000);
  }
  /** Name of the WSL distro podman created for this workspace's machine. */
  private distroName(id: string): string {
    return `podman-${machineName(id)}`;
  }
  /** Windows: replace podman's /root/bootstrap in the (stopped or running) distro so systemd gets a cgroup with
   * controllers (EnginePlatform.distroBootstrap). Idempotent and never fatal: if it cannot be applied the machine
   * still starts and only limits are affected. Reaches the distro with wsl.exe because `machine ssh` needs it up. */
  async patchDistroBootstrap(id: string): Promise<boolean> {
    const script = this.plat.distroBootstrap;
    if (!script) return false;
    const env = podmanEnv(this.cfg, id);
    const root = env["SystemRoot"] ?? env["windir"] ?? "C:\\Windows";
    const b64 = Buffer.from(script, "utf8").toString("base64");
    const cmd = `echo ${b64} | base64 -d > /root/bootstrap.new && chmod 755 /root/bootstrap.new && mv /root/bootstrap.new /root/bootstrap`;
    try {
      const r = await this.run(`${root}\\System32\\wsl.exe`, ["-d", this.distroName(id), "-u", "root", "--", "sh", "-c", cmd], { env, timeoutMs: 60_000 });
      return r.code === 0;
    } catch {
      return false;
    }
  }
  /** True when the running engine reports memory and pids control (rootless podman `info`). Unknown (engine not
   * answering) reads as true: only a positive "controllers missing" answer justifies a restart. */
  async engineHasControllers(id: string): Promise<boolean> {
    try {
      const r = await this.pm(id, ["info", "--format", "{{.Host.CgroupControllers}}"], 30_000);
      const out = r.stdout.trim();
      return /memory/.test(out) && /pids/.test(out);
    } catch {
      return true;
    }
  }
  async machineStart(id: string): Promise<void> {
    const p = this.prepare(id); // /tmp is wiped on reboot: TMPDIR must exist at every start
    // gvproxy >= 0.9.0 no longer removes a leftover socket before listening, so a socket left by a
    // killed or crashed VM (or by an older gvproxy's stop) makes `machine start` fail with "unable to
    // connect to gvproxy socket". Callers only reach here when the VM is not running; the dir is this
    // workspace's own TMPDIR, so only its own sockets are touched.
    const n = machineName(id);
    for (const sock of [`${n}-gvproxy.sock`, `${n}-api.sock`, `${n}.sock`]) this.fs.rmrf(join(p.tmp, "podman", sock));
    const patched = await this.patchDistroBootstrap(id);
    this.pinMountSources(id);
    for (let attempt = 1; ; attempt++) {
      try {
        await this.machineCmd(id, ["machine", "start", machineName(id)], 300_000);
        break;
      } catch (err) {
        // Keep what the failed boot left behind BEFORE the helpers are killed and the next start overwrites the logs: without it a
        // boot that failed on an external volume can never be told apart afterwards (the Mac mini AW Disk move, card 4455bf3b).
        if (this.plat.dataLayout === "host") await this.captureBootFailure(id, attempt, err).catch(() => undefined);
        // A guest that hangs while booting leaves krunkit and gvproxy running after podman gave up: nothing else would ever stop them.
        if (this.plat.dataLayout === "host") await this.killMachineHelpers(id).catch(() => false);
        // The guest was too slow to open sshd before gvproxy's own deadline, which is what a VM disk on a busy or slow-to-answer
        // volume (the AW Disk right after a big copy: measured, the guest needed >100s to find /boot) looks like. The VM itself is
        // fine, and it boots in ~15s once the volume is quiet, so the same start is worth repeating before giving up.
        if (attempt >= START_ATTEMPTS || this.plat.dataLayout !== "host" || !SSH_NOT_READY.test(String(err))) throw err;
        console.warn(`[localRuntime] ${machineName(id)}: start ${attempt} did not reach ssh in time (${String(err).slice(0, 200)}); trying again`);
        await this.sleep(START_RETRY_DELAY_MS);
        for (const sock of [`${machineName(id)}-gvproxy.sock`, `${machineName(id)}-api.sock`, `${machineName(id)}.sock`]) this.fs.rmrf(join(p.tmp, "podman", sock));
      }
    }
    await this.fillGuestDisk(id);
    // The bootstrap runs systemd in the plain cgroup if the move fails (the workspace still starts, by design), so say so.
    if (this.plat.distroBootstrap && !(await this.engineHasControllers(id))) {
      console.warn(`[localRuntime] ${machineName(id)}: engine has no memory/pids control after start (bootstrap patched: ${patched}); container limits will not be enforced`);
    }
  }
  /**
   * `machine set --disk-size` grows the image only: CoreOS extends the root partition on FIRST boot, never again, so after a grow
   * the guest keeps its old size (measured on podman 6.0.2 / libkrun: vda 60G, vda4 and XFS still 39.5G). Extend the partition
   * and the filesystem under /var. Idempotent (a no-op when full), best-effort: a failure here never stops the workspace.
   */
  async fillGuestDisk(id: string): Promise<void> {
    if (!this.canGrowDisk()) return;
    const script =
      'src=$(findmnt -no SOURCE /var | sed "s/\\[.*//"); disk=${src%%[0-9]*}; part=${src##*[!0-9]}; ' +
      'sudo growpart "$disk" "$part" >/dev/null 2>&1; sudo xfs_growfs /var >/dev/null 2>&1; true';
    try {
      await this.machineSsh(id, script, 60_000);
    } catch (err) {
      console.warn(`[localRuntime] ${machineName(id)}: could not extend the guest filesystem to the disk size: ${String(err)}`);
    }
  }
  /** Copy the VM console log, gvproxy log, the helper processes and the load into `<tmp>/boot-failures/<stamp>-attemptN/`.
   * Best effort and never throws: it is evidence, not a step. */
  private async captureBootFailure(id: string, attempt: number, err: unknown): Promise<void> {
    const p = this.prepare(id);
    const dir = join(p.tmp, "boot-failures", `${new Date().toISOString().replace(/[:.]/g, "-")}-attempt${attempt}`);
    this.fs.mkdirp(dir);
    this.fs.writeFile(join(dir, "error.txt"), String(err));
    for (const f of [`${machineName(id)}.log`, "gvproxy.log"]) {
      const text = this.fs.readFile(join(p.tmp, "podman", f));
      if (text !== null) this.fs.writeFile(join(dir, f), text);
    }
    const env = { PATH: "/bin:/usr/bin" };
    const ps = await this.run("/bin/ps", ["-axo", "pid=,etime=,command="], { env, timeoutMs: 15_000 });
    const helpers = ps.stdout.split("\n").filter((l) => /krunkit|gvproxy|vfkit/.test(l));
    const up = await this.run("/usr/bin/uptime", [], { env, timeoutMs: 5_000 }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
    this.fs.writeFile(join(dir, "processes.txt"), `${up.stdout}\n${helpers.join("\n")}\n`);
    console.warn(`[localRuntime] ${machineName(id)}: start ${attempt} failed; logs kept in ${dir}`);
  }
  /** macOS: keep the virtio-fs Source of the machine's mounts at the real path (see machineGuard.ts). Best effort: a missing
   * config (machine not created yet) or an unresolvable target changes nothing, and the start reports the real problem. */
  private pinMountSources(id: string): void {
    if (this.plat.dataLayout !== "host") return;
    const file = machineConfigPath(workspacePaths(this.cfg, id).home, this.plat.provider(this.cfg.arch ?? process.arch), machineName(id));
    try {
      const raw = this.fs.readFile(file);
      if (raw === null) return;
      const r = pinMountSources(raw, this.realpath);
      if (r.changed.length > 0) {
        this.fs.writeFile(file, r.json);
        console.warn(`[localRuntime] ${machineName(id)}: pointed the shared folder at its real path (${r.changed.join(", ")})`);
      }
    } catch (err) {
      console.warn(`[localRuntime] ${machineName(id)}: could not check the machine's shared folder path: ${String(err)}`);
    }
  }
  /** `machine stop` first; when it fails or times out (a guest that never answers cannot be stopped politely), kill this machine's
   * helpers. Throws only when nothing was left to kill, so a real stop error is still reported. */
  async machineStop(id: string): Promise<void> {
    try {
      await this.machineCmd(id, ["machine", "stop", machineName(id)], 120_000);
    } catch (err) {
      if (this.plat.dataLayout !== "host" || !(await this.killMachineHelpers(id))) throw err;
      console.error(`[localRuntime] ${machineName(id)}: stop did not finish (${String(err)}); asked the machine's helper processes to exit, killed what stayed`);
    }
  }
  /** Ask this machine's krunkit/gvproxy/vfkit to exit (SIGTERM, so a slow but healthy VM can flush), wait up to `graceMs`, then SIGKILL
   * whatever is left. True when at least one was found and signalled. */
  private async killMachineHelpers(id: string, graceMs = 15_000): Promise<boolean> {
    const find = async (): Promise<number[]> => {
      const ps = await this.run("/bin/ps", ["-axo", "pid=,command="], { env: { PATH: "/bin:/usr/bin" }, timeoutMs: 15_000 });
      return machineHelperPids(ps.stdout, machineName(id), process.pid);
    };
    const send = (pids: number[], signal: "SIGTERM" | "SIGKILL"): void => {
      for (const pid of pids) {
        try {
          this.kill(pid, signal);
        } catch {
          // already gone
        }
      }
    };
    const pids = await find();
    if (pids.length === 0) return false;
    send(pids, "SIGTERM");
    const deadline = this.clock() + graceMs;
    let left = pids;
    while (left.length > 0 && this.clock() < deadline) {
      await this.sleep(1000);
      left = await find();
    }
    send(left, "SIGKILL");
    return true;
  }
  async machineRemove(id: string): Promise<void> {
    await this.machineCmd(id, ["machine", "rm", "--force", machineName(id)], 120_000);
  }

  // ---- containers ----
  /** Podman API socket path INSIDE the VM; the machine name is a parameter, never podman-machine-default. */
  async vmSocketPath(id: string): Promise<string> {
    const script = 'sock="/run/user/$(id -u)/podman/podman.sock"; test -S "$sock" && printf %s "$sock"';
    const r = await this.machineSsh(id, script);
    const sock = r.stdout.trim();
    if (!sock) throw new Error(`podman socket not found inside machine ${machineName(id)}`);
    return sock;
  }

  // ---- storage (card 4265bf3b) ----
  /** True when the engine inside this workspace's VM answers. */
  engineAnswers(id: string): Promise<boolean> {
    return this.engineReachable(id);
  }

  /** The workspace's floor: the default, raised by the override file in ITS OWN data dir (read on every call, never cached). */
  engineFloor(id: string): Floor {
    let raw: string | null = null;
    try {
      raw = this.fs.readFile(join(workspacePaths(this.cfg, id).data, FLOOR_OVERRIDE_FILE));
    } catch {
      raw = null;
    }
    return resolveFloor(raw);
  }

  /** Free and total bytes of the store that holds this workspace's images, plus what the engine calls reclaimable.
   * The VM's disk is a sparse file on the host volume (macOS and Windows alike), so
   * free space is the smaller of the engine's `df` on its graph root and the host volume that holds it. */
  async engineStorage(id: string): Promise<StorageReading> {
    const script = 'df -B1 --output=size,avail,used "$(podman info --format "{{.Store.GraphRoot}}")" | tail -1';
    const df = parseDfBytes((await this.machineSsh(id, script, 30_000)).stdout);
    if (!df) throw new Error(`could not read storage of machine ${machineName(id)}`);
    let freeBytes = df.avail;
    // The VM disk is a sparse file on the host volume on both platforms, so the host volume caps what is really free.
    const host = this.hostFree(workspacePaths(this.cfg, id).home);
    if (host !== null) {
      // Windows: freeing space inside the workspace's disk file never shrinks the file, so the host drive does not move.
      // What the file already occupies beyond what the guest uses is space an install reuses before the file grows.
      let credit = 0;
      if (this.plat.dataLayout === "distro" && df.used !== null) {
        const file = this.diskFile(workspacePaths(this.cfg, id).home);
        if (file !== null) credit = Math.max(0, file - df.used - WINDOWS_DISK_OVERHEAD_BYTES);
      }
      freeBytes = Math.min(freeBytes, host + credit);
    }
    let reclaimableBytes: number | null = null;
    try {
      reclaimableBytes = parseReclaimableImages((await this.pm(id, ["system", "df", "--format", "json"], 30_000)).stdout);
    } catch {
      reclaimableBytes = null;
    }
    return { totalBytes: df.size, freeBytes, reclaimableBytes, usedBytes: df.used };
  }

  /** Size and use of the filesystem that holds the engine's store, from one `df`. Only when the machine is up and
   * answers within a few seconds: Settings reads this on every open, so a stopped or wedged machine must not stall it. */
  async engineDisk(id: string): Promise<{ sizeBytes: number; usedBytes: number | null } | null> {
    if (!(await this.machineRunning(id))) return null;
    const script = 'df -B1 --output=size,avail,used "$(podman info --format "{{.Store.GraphRoot}}")" | tail -1';
    const df = parseDfBytes((await this.machineSsh(id, script, 8_000)).stdout);
    return df ? { sizeBytes: df.size, usedBytes: df.used } : null;
  }

  /** Bytes the engine's store uses, for the disk size floor. */
  async engineUsedBytes(id: string): Promise<number | null> {
    return (await this.engineDisk(id))?.usedBytes ?? null;
  }

  /** Engine and API version and whether it runs rootless, for Settings > About. Null fields when it could not say. */
  async engineFacts(id: string): Promise<{ version: string | null; apiVersion: string | null; rootless: boolean | null }> {
    try {
      const j = JSON.parse((await this.pm(id, ["info", "--format", "json"], 30_000)).stdout) as {
        version?: { Version?: string; APIVersion?: string };
        host?: { security?: { rootless?: boolean } };
      };
      return { version: j.version?.Version ?? null, apiVersion: j.version?.APIVersion ?? null, rootless: j.host?.security?.rootless ?? null };
    } catch {
      return { version: null, apiVersion: null, rootless: null };
    }
  }

  /** Pull the tiny digest-pinned probe image with policy=always, so a copy already on disk cannot hide a dead registry. */
  async testPull(id: string): Promise<boolean> {
    return (await this.raw(id, ["--connection", machineName(id), "pull", "--policy=always", "--quiet", TEST_PULL_IMAGE], 120_000)).code === 0;
  }

  /**
   * Free up space in ONE workspace: `image prune --all --force` on this workspace's own connection. That removes only
   * images no container uses. "In use" counts stopped containers too (measured on engine 6.0.2: an installed but stopped
   * app's image is in the ACTIVE row of `system df` and `images` lists it with Containers=1), so an installed app keeps
   * its image and starts without a re-pull. Never volumes (no `volume`/`system prune`), never `--external`, never the VM.
   */
  async reclaimImages(id: string): Promise<{ removedImages: number; freedBytes: number; freeBytes: number | null }> {
    const before = await this.engineStorage(id);
    const r = await this.pm(id, ["image", "prune", "--all", "--force"], 600_000);
    const removedImages = r.stdout.split("\n").filter((l) => /^[0-9a-f]{12,64}$/i.test(l.trim())).length;
    let freedBytes = 0;
    let freeBytes: number | null = null;
    try {
      freeBytes = (await this.engineStorage(id)).freeBytes;
      freedBytes = Math.max(0, freeBytes - before.freeBytes);
    } catch {
      freedBytes = 0;
    }
    return { removedImages, freedBytes, freeBytes };
  }

  /** Free bytes of the host volume that holds this workspace's VM disk, or null when unknown. */
  hostFreeFor(id: string): number | null {
    return this.hostFree(workspacePaths(this.cfg, id).home);
  }

  /**
   * The disk size to grow FROM: the larger of the saved setting and the image file's real size. Podman 6 truncates the image to
   * the new length before it saves the setting, so a `machine set` that failed half way leaves a file bigger than the setting;
   * growing "to" a size under the file would then cut it and drop what the guest wrote beyond. Null when the setting is unreadable.
   */
  async currentDiskGiB(id: string): Promise<number | null> {
    const saved = parseMachineDiskGiB(await this.machineInspect(id));
    if (saved === null) return null;
    const file = this.machineDisk(workspacePaths(this.cfg, id).home, machineName(id));
    return file === null ? saved : Math.max(saved, Math.ceil(file / GIB));
  }

  /** False where the disk size is not enforced (Windows/WSL: the distro grows on its own), so a grow would only be refused. */
  canGrowDisk(): boolean {
    return this.plat.dataLayout === "host";
  }

  /**
   * Check that growing this workspace's VM disk to `targetGiB` is allowed, and say how it stands. Pure reads.
   * Refuses (GrowDiskError) when the platform cannot resize, the size is not strictly larger than the current one
   * (podman only grows: this is the no-shrink, no-data-loss guard), is past the cap, or the host volume cannot hold
   * the growth plus a reserve. The disk is a sparse file, but the guest may fill all of it, so the host must be able to.
   */
  async planDiskGrow(id: string, targetGiB: number): Promise<{ currentGiB: number; hostFreeBytes: number }> {
    if (!this.canGrowDisk()) throw new GrowDiskError("unsupported", "Growing the disk is not available on this platform yet.");
    if (!Number.isInteger(targetGiB) || targetGiB <= 0) throw new GrowDiskError("invalid_size", "Pick a whole number of GiB.");
    if (targetGiB > MAX_DISK_GIB) throw new GrowDiskError("invalid_size", `The disk cannot be larger than ${MAX_DISK_GIB} GiB.`);
    const currentGiB = await this.currentDiskGiB(id);
    if (currentGiB === null) throw new GrowDiskError("unknown_current", "Could not read the current disk size, so nothing was changed.");
    if (targetGiB <= currentGiB) {
      throw new GrowDiskError("not_larger", `The disk is already ${currentGiB} GiB. Choose a larger size; a disk cannot be made smaller.`);
    }
    const hostFreeBytes = this.hostFree(workspacePaths(this.cfg, id).home);
    if (hostFreeBytes === null) throw new GrowDiskError("host_space_unknown", "Could not read the free space on this computer, so nothing was changed.");
    const needBytes = (targetGiB - currentGiB) * GIB + DISK_GROW_HOST_RESERVE_BYTES;
    if (hostFreeBytes < needBytes) {
      throw new GrowDiskError(
        "host_space",
        `Not enough free space on this computer: growing to ${targetGiB} GiB needs about ${Math.ceil(needBytes / GIB)} GiB free and ${Math.floor(hostFreeBytes / GIB)} GiB is free.`,
      );
    }
    return { currentGiB, hostFreeBytes };
  }

  /**
   * Grow the VM disk of ONE workspace: re-check, stop the workspace containers and the machine, `machine set --disk-size`,
   * confirm the new size. Growing only: the guest filesystem is extended by CoreOS on the next boot, so nothing on the disk
   * is rewritten. The caller starts the workspace again (also after a failure, so a refused or failed grow never strands it).
   */
  async growDisk(id: string, targetGiB: number): Promise<{ previousGiB: number; newGiB: number }> {
    const { currentGiB } = await this.planDiskGrow(id, targetGiB);
    await this.stop(id);
    try {
      await this.machineCmd(id, ["machine", "set", "--disk-size", String(targetGiB), machineName(id)], 120_000);
    } catch (err) {
      // A failed set can still have extended the image, so re-read what is really there instead of promising "nothing changed".
      const after = await this.currentDiskGiB(id).catch(() => null);
      const partial = after !== null && after > currentGiB;
      throw new GrowDiskError(
        "set_failed",
        partial
          ? `The disk resize stopped part way: the disk file is now ${after} GiB. It was not shrunk, and the workspace will be started again. Later grows are checked against the real size.`
          : "The disk could not be resized. Nothing was changed and the workspace will be started again.",
        err,
      );
    }
    const now = parseMachineDiskGiB(await this.machineInspect(id));
    if (now !== targetGiB) {
      throw new GrowDiskError("verify_failed", `The disk size reads ${now ?? "unknown"} GiB after resizing, not ${targetGiB} GiB.`);
    }
    return { previousGiB: currentGiB, newGiB: now };
  }


  // ---- shrinking the VM disk by rebuilding it beside the old one (card 43d5bf3b) ----
  private resizePaths(id: string): { root: string; home: string; prev: string; swap: string; journal: string } {
    this.ownedDirs(id); // validates the id and that every owned dir sits inside its root
    const home = workspacePaths(this.cfg, id).home;
    const root = dirname(home);
    return { root, home, prev: `${home}.prev`, swap: `${home}.swap`, journal: join(root, "resize.json") };
  }
  /** No journal = nothing in flight. One that exists but cannot be read is NOT "none": the start is refused instead of guessing. */
  private readResizeJournal(id: string): ResizeJournal | null {
    const file = this.resizePaths(id).journal;
    const raw = this.fs.readFile(file);
    if (raw === null) return null;
    try {
      const j = JSON.parse(raw) as ResizeJournal;
      if (j && j.v === 1 && RESIZE_PHASES.includes(j.phase) && Number.isFinite(j.target_gib) && Number.isFinite(j.previous_gib) && Array.isArray(j.tars)) return j;
    } catch {
      // fall through
    }
    throw new Error(`resize journal ${file} is unreadable; refusing to guess the workspace state`);
  }
  /** Write-then-rename, like the upgrade journal. */
  private writeResizeJournal(id: string, j: ResizeJournal): void {
    const file = this.resizePaths(id).journal;
    this.fs.writeFile(`${file}.tmp`, JSON.stringify(j));
    this.fs.rename(`${file}.tmp`, file);
  }
  private cleanupResizeFiles(id: string): void {
    const rp = this.resizePaths(id);
    for (const t of RESIZE_TARS) this.fs.rmrf(join(rp.root, t));
    this.fs.rmrf(rp.journal);
    this.fs.rmrf(`${rp.journal}.tmp`);
  }

  /** The disk a shrink kept, or null. A `home.prev` with no journal (hand-made, half-deleted) still counts, size unknown. */
  previousDisk(id: string): { size_gib: number | null; bytes_on_host: number | null } | null {
    const rp = this.resizePaths(id);
    if (!this.fs.exists(rp.prev)) return null;
    let sizeGiB: number | null = null;
    try {
      const j = this.readResizeJournal(id);
      // Mid-shrink or mid-swap, `home.prev` is the machine recoverResize rolls back to, not a kept disk.
      if (j && j.phase !== "committed") return null;
      if (j) sizeGiB = j.previous_gib;
    } catch {
      return null;
    }
    return { size_gib: sizeGiB, bytes_on_host: null };
  }

  /** What Settings shows about shrinking: whether it is on offer, what blocks it (plain sentences) and the kept disk. Cheap reads only. */
  async shrinkState(id: string): Promise<ShrinkReading> {
    const previous = this.previousDisk(id);
    if (!this.canGrowDisk()) return { supported: false, blockers: [], previous };
    const blockers: string[] = [];
    try {
      this.readResizeJournal(id); // throws when unreadable: say so, instead of a silent "no previous disk"
    } catch {
      return { supported: false, reason: "Shrinking is not available right now.", blockers: ["The record of the last disk change is unreadable, so the kept disk cannot be restored or deleted from here. Contact support before changing it."], previous };
    }
    try {
      if (previous) blockers.push("A previous disk is kept. Delete it or restore it first.");
      if (this.readResizeJournal(id) && !previous) blockers.push("A disk change is unfinished. Start the workspace to finish it.");
      if (this.readJournal(workspacePaths(this.cfg, id))) blockers.push("A workspace upgrade is unfinished.");
      if (!(await this.engineAnswers(id))) blockers.push("The workspace engine is not answering. Start the workspace first.");
      else blockers.push(...(await this.namedVolumes(id)).map((v) => `The volume "${v}" would be lost by a shrink.`));
    } catch {
      blockers.push("Shrinking could not be checked right now.");
    }
    return blockers.length ? { supported: false, reason: "Shrinking is not available right now.", blockers, previous } : { supported: true, blockers, previous };
  }

  private async namedVolumes(id: string): Promise<string[]> {
    return (await this.pm(id, ["volume", "ls", "--format", "{{.Name}}"], 30_000)).stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  }

  /**
   * Check that shrinking this workspace's VM disk to `targetGiB` is allowed. Pure reads; any read that fails refuses (never a guess).
   * Refuses when: the platform cannot resize, the engine does not answer, the target is not smaller or is under the minimum
   * (space in use + install floor, up to 10 GiB), a named volume exists (named), a previous disk is already kept, an upgrade or
   * an earlier resize is unfinished, the registry cannot be reached (the images are downloaded again), or the host cannot hold both disks.
   */
  async planDiskShrink(id: string, targetGiB: number): Promise<{ currentGiB: number; usedBytes: number; hostFreeBytes: number }> {
    const refuse = (code: GrowDiskCode, msg: string) => new GrowDiskError(code, msg);
    try {
      if (!this.canGrowDisk()) throw refuse("unsupported", "Shrinking the disk is not available on this platform.");
      if (!Number.isInteger(targetGiB) || targetGiB <= 0) throw refuse("invalid_size", "Pick a whole number of GiB.");
      const currentGiB = await this.currentDiskGiB(id);
      if (currentGiB === null) throw refuse("unknown_current", "Could not read the current disk size, so nothing was changed.");
      if (targetGiB >= currentGiB) throw refuse("not_smaller", `The disk is ${currentGiB} GiB. Choose a smaller size.`);
      if (!(await this.engineAnswers(id))) throw refuse("engine_unreachable", "The workspace engine is not answering, so the space in use cannot be read. Start the workspace and try again.");
      const storage = await this.engineStorage(id);
      if (storage.usedBytes === null || storage.usedBytes === undefined) throw refuse("storage_unknown", "Could not read the space in use, so nothing was changed.");
      const minGiB = minDiskGiB(storage.usedBytes, this.engineFloor(id).bytes);
      if (targetGiB < minGiB) throw refuse("below_min", `The workspace needs at least ${minGiB} GiB (space in use plus room to install apps). Choose ${minGiB} GiB or more.`);
      const volumes = await this.namedVolumes(id);
      if (volumes.length > 0) throw refuse("named_volumes", `A shrink would lose the data in ${volumes.length === 1 ? "this volume" : "these volumes"}: ${volumes.join(", ")}. Nothing was changed.`);
      const rp = this.resizePaths(id);
      if (this.fs.exists(rp.prev)) throw refuse("previous_exists", "A previous disk is already kept. Delete it or restore it first.");
      if (this.readResizeJournal(id)) throw refuse("resize_pending", "A disk change is unfinished. Start the workspace to finish it first.");
      if (this.readJournal(workspacePaths(this.cfg, id))) throw refuse("upgrade_in_progress", "A workspace upgrade is unfinished. Finish it first.");
      if (!(await this.testPull(id))) throw refuse("registry_unreachable", "The image registry cannot be reached, and a shrink downloads the app images again. Check the connection and try again.");
      const hostFreeBytes = this.hostFree(rp.home);
      if (hostFreeBytes === null) throw refuse("host_space_unknown", "Could not read the free space on this computer, so nothing was changed.");
      const need = storage.usedBytes + DISK_GROW_HOST_RESERVE_BYTES;
      if (hostFreeBytes < need) {
        throw refuse("host_space", `Not enough free space on this computer: both disks exist during a shrink, so about ${Math.ceil(need / GIB)} GiB must be free and ${Math.floor(hostFreeBytes / GIB)} GiB is free.`);
      }
      return { currentGiB, usedBytes: storage.usedBytes, hostFreeBytes };
    } catch (err) {
      if (err instanceof GrowDiskError) throw err;
      throw new GrowDiskError("check_failed", "The disk could not be checked, so nothing was changed.", err);
    }
  }

  /** Save the three base images to archives under the workspace's home root: one archive, else one per image. */
  private async saveImages(id: string, images: string[], root: string): Promise<string[]> {
    const one = join(root, "images.tar");
    const multi = await this.raw(id, ["--connection", machineName(id), "save", "--multi-image-archive", "-o", one, ...images], 900_000);
    if (multi.code === 0) return [one];
    this.fs.rmrf(one);
    const tars: string[] = [];
    for (let i = 0; i < images.length; i++) {
      const t = join(root, `images-${i}.tar`);
      await this.pm(id, ["save", "-o", t, images[i]!], 900_000);
      tars.push(t);
    }
    return tars;
  }

  /**
   * Shrink ONE workspace's VM disk by building a smaller machine beside the old one. Everything the workspace owns (Postgres,
   * Redis, the workspace tree, home) is a host bind that the new machine mounts again, so no data is copied. Order: check, save the
   * three base images, stop, journal, rename `home` to `home.prev` (the old machine lives entirely under it), init a machine at
   * the target size with the old CPU and RAM, start it, load the images. Any failure after the rename puts the old machine back.
   * The caller then runs the normal restart and calls `commitShrink` once the workspace is healthy (or `rollbackShrink`).
   */
  async shrinkDisk(id: string, targetGiB: number, image: string): Promise<{ previousGiB: number; newGiB: number }> {
    const plan = await this.planDiskShrink(id, targetGiB);
    const res = parseMachineResources(await this.machineInspect(id));
    if (!res) throw new GrowDiskError("check_failed", "Could not read the machine's CPU and memory, so nothing was changed.");
    const images = [POSTGRES_IMAGE, REDIS_IMAGE, image];
    for (const img of images) {
      if (!(await this.exists(id, ["image", "exists", img]))) throw new GrowDiskError("images_missing", "An image the workspace needs is not on its disk, so nothing was changed.");
    }
    const rp = this.resizePaths(id);
    const journal: ResizeJournal = { v: 1, phase: "begin", target_gib: targetGiB, previous_gib: plan.currentGiB, cpus: res.cpus, memory_mib: res.memoryMiB, tars: RESIZE_TARS };
    this.activeResize.add(id);
    let renamed = false;
    try {
      this.writeResizeJournal(id, journal);
      const tars = await this.saveImages(id, images, rp.root);
      await this.stop(id);
      this.fs.rename(rp.home, rp.prev);
      renamed = true;
      this.writeResizeJournal(id, { ...journal, phase: "renamed" });
      await this.machineInit(id, { cpus: res.cpus, memoryMiB: res.memoryMiB, diskGiB: targetGiB });
      await this.machineStart(id);
      for (const t of tars) await this.pm(id, ["load", "-i", t], 900_000);
      return { previousGiB: plan.currentGiB, newGiB: targetGiB };
    } catch (err) {
      try {
        await this.undoResize(id, renamed);
      } catch (undoErr) {
        throw new GrowDiskError("shrink_failed", "The disk could not be shrunk and the previous disk could not be put back automatically. Start the workspace again to finish undoing it.", undoErr);
      } finally {
        this.activeResize.delete(id);
      }
      if (err instanceof GrowDiskError) throw err;
      throw new GrowDiskError("shrink_failed", "The disk could not be shrunk. The previous disk is back and the workspace will be started again.", err);
    }
  }

  /** Put the old machine back: remove the new one and its home, rename `home.prev` home, drop the archives and the journal. Idempotent. */
  private async undoResize(id: string, _renamedHint?: boolean): Promise<void> {
    const rp = this.resizePaths(id);
    if (this.fs.exists(rp.prev)) {
      // The new machine (if it got that far) lives under `home`; stop and remove it before deleting, so no VM process keeps its disk open.
      try {
        if (this.fs.exists(rp.home) && (await this.machineExists(id))) await this.machineRemove(id);
      } catch {
        // rm --force of a half-built machine can fail; the directory removal below is what counts
      }
      this.fs.rmrf(rp.home);
      this.fs.rename(rp.prev, rp.home);
    }
    this.cleanupResizeFiles(id);
  }

  /** Public rollback for the caller whose restart failed after a good shrink. */
  async rollbackShrink(id: string): Promise<void> {
    try {
      await this.undoResize(id);
      try {
        await this.machineStop(id);
      } catch {
        // the old machine is stopped already
      }
    } finally {
      this.activeResize.delete(id);
    }
  }

  /** The workspace is healthy on the smaller machine: keep the old disk as the previous one and drop the archives. */
  commitShrink(id: string): void {
    try {
      const j = this.readResizeJournal(id);
      if (!j) throw new Error("no resize in flight");
      const rp = this.resizePaths(id);
      this.writeResizeJournal(id, { ...j, phase: "committed" });
      for (const t of RESIZE_TARS) this.fs.rmrf(join(rp.root, t));
    } finally {
      this.activeResize.delete(id);
    }
  }

  /** Three renames that exchange `home` and `home.prev`. A crash between them is finished or undone by recoverResize. */
  private swapHomes(id: string): void {
    const rp = this.resizePaths(id);
    this.fs.rename(rp.home, rp.swap);
    this.fs.rename(rp.prev, rp.home);
    this.fs.rename(rp.swap, rp.prev);
  }
  private journalSwap(id: string, j: ResizeJournal): void {
    const after = { target_gib: j.previous_gib, previous_gib: j.target_gib };
    this.writeResizeJournal(id, { ...j, phase: "swapping", after });
    this.swapHomes(id);
    this.writeResizeJournal(id, { ...j, phase: "committed", target_gib: after.target_gib, previous_gib: after.previous_gib, after: undefined });
  }

  /**
   * Go back to the previous disk: stop, exchange the directories, start. The disk that was current is kept as the previous one.
   * When the machine does not start, the directories are exchanged back. The caller runs the normal restart afterwards.
   */
  async restorePreviousDisk(id: string): Promise<{ restoredGiB: number | null }> {
    const rp = this.resizePaths(id);
    const j = this.readResizeJournal(id);
    if (!j || j.phase !== "committed" || !this.fs.exists(rp.prev) || this.fs.exists(rp.swap)) {
      throw new GrowDiskError("previous_missing", "There is no previous disk to restore.");
    }
    this.activeResize.add(id);
    try {
      await this.stop(id);
      this.journalSwap(id, j);
      try {
        await this.machineStart(id);
      } catch (err) {
        try {
          await this.machineStop(id);
        } catch {
          // not running
        }
        const now = this.readResizeJournal(id)!;
        this.journalSwap(id, now);
        throw new GrowDiskError("shrink_failed", "The previous disk did not start. The current disk is back and the workspace will be started again.", err);
      }
      return { restoredGiB: j.previous_gib };
    } finally {
      this.activeResize.delete(id);
    }
  }

  /** Delete the kept disk. Only ever removes `<homes>/<id>/home.prev`, after the containment check of ownedDirs. */
  deletePreviousDisk(id: string): void {
    const rp = this.resizePaths(id);
    if (!this.fs.exists(rp.prev) || !this.previousDisk(id)) throw new GrowDiskError("previous_missing", "There is no previous disk to delete.");
    const rel = relative(this.cfg.homesRoot, rp.prev);
    if (!rel || rel.startsWith("..") || isAbsolute(rel) || basename(rp.prev) !== "home.prev") throw new Error(`refusing to remove ${rp.prev}`);
    this.fs.rmrf(rp.prev);
    this.fs.rmrf(rp.journal);
    this.fs.rmrf(`${rp.journal}.tmp`);
  }

  /**
   * Run at the top of start(): undo an unfinished shrink or restore left by a crash (the old machine goes back), or finish a
   * half-done swap. Skips a workspace this process is itself resizing. Throws on an unreadable journal, so the start stops.
   */
  async recoverResize(id: string): Promise<void> {
    if (this.activeResize.has(id)) return;
    const rp = this.resizePaths(id);
    const j = this.readResizeJournal(id);
    if (this.fs.exists(rp.swap)) {
      // A swap stopped part way: `home` missing = after the first rename (put it back); `home` present = after the second (finish).
      if (this.fs.exists(rp.home)) this.fs.rename(rp.swap, rp.prev);
      else this.fs.rename(rp.swap, rp.home);
    }
    if (!j) return;
    if (j.phase === "swapping" && j.after) {
      const now = await this.currentDiskGiB(id);
      if (now === null) return; // cannot tell which side of the swap finished: keep the journal and decide on the next start
      const done = now === j.after.target_gib;
      const sizes = done ? j.after : { target_gib: j.target_gib, previous_gib: j.previous_gib };
      this.writeResizeJournal(id, { ...j, phase: "committed", target_gib: sizes.target_gib, previous_gib: sizes.previous_gib, after: undefined });
      return;
    }
    if (j.phase === "committed") return;
    await this.undoResize(id);
  }

  /** Create the in-distro data dirs (no-op on a host layout). Idempotent; needs the machine running. */
  private async ensureDistroDirs(id: string, paths: WorkspacePaths): Promise<void> {
    if (this.plat.dataLayout !== "distro") return;
    const q = (d: string) => `'${d}'`; // paths are built from [a-z0-9] ids and constant roots, never user text
    await this.inDistro(id, `mkdir -p ${[paths.workspace, paths.homeData, paths.postgres, paths.redis].map(q).join(" ")}`);
  }

  private async password(paths: WorkspacePaths): Promise<string> {
    const cur = this.fs.readFile(paths.passwordFile)?.trim();
    if (cur) return cur;
    const pw = this.secret();
    this.fs.writeFile(paths.passwordFile, pw, 0o600);
    return pw;
  }

  private async ensureNetwork(id: string): Promise<void> {
    if (await this.exists(id, ["network", "exists", networkName(id)])) return;
    if (this.plat.dataLayout !== "distro") {
      await this.pm(id, ["network", "create", networkName(id)]);
      return;
    }
    // Every distro shares one network namespace (W0 Q3): an auto-picked subnet and bridge name would be the
    // same in each workspace and collide. Pick a subnet nobody in the namespace holds, and a unique bridge name.
    // [W0-unverified] `network create --subnet/--interface-name` was never run on the Surface.
    const routes = await this.inDistro(id, "ip -4 route");
    const subnet = pickSubnet(routes.stdout, id);
    await this.pm(id, ["network", "create", "--subnet", subnet, "--interface-name", bridgeName(id), networkName(id)]);
  }
  private async pullIfMissing(id: string, image: string): Promise<void> {
    if (!(await this.exists(id, ["image", "exists", image]))) await this.pm(id, ["pull", image], 1_800_000);
  }
  /** Start an existing container or create it. */
  private async ensureContainer(id: string, name: string, runArgs: string[]): Promise<void> {
    if (await this.exists(id, ["container", "exists", name])) {
      const st = await this.pm(id, ["inspect", name, "--format", "{{.State.Running}}"]);
      if (st.stdout.trim() !== "true") await this.pm(id, ["start", name]);
    } else {
      await this.pm(id, runArgs);
    }
  }
  /** True when the engine inside the VM answers. */
  private async engineReachable(id: string): Promise<boolean> {
    return (await this.raw(id, ["--connection", machineName(id), "info"], 30_000)).code === 0;
  }
  private async containerRunning(id: string, name: string): Promise<boolean> {
    if (!(await this.exists(id, ["container", "exists", name]))) return false;
    return (await this.pm(id, ["inspect", name, "--format", "{{.State.Running}}"])).stdout.trim() === "true";
  }
  private async waitFor(what: string, probe: () => Promise<boolean>, timeoutMs: number): Promise<void> {
    const end = this.clock() + timeoutMs;
    for (;;) {
      if (await probe()) return;
      if (this.clock() >= end) throw new Error(`${what}: not ready after ${Math.round(timeoutMs / 1000)}s`);
      await this.sleep(1000);
    }
  }

  async seedWorkspaceDir(id: string, image: string, paths: WorkspacePaths): Promise<boolean> {
    if (this.plat.dataLayout === "distro") {
      // `podman cp` writes to a CLIENT-side path, which on Windows is not the distro's. A one-shot container
      // copies the image tree into the bind-mount source inside the distro instead.
      const empty = await this.inDistro(id, `if [ -d '${paths.workspace}' ] && [ -n "$(ls -A '${paths.workspace}')" ]; then echo full; else echo empty; fi`);
      if (empty.stdout.trim() !== "empty") return false;
      const seed = `aw-${id}-seed`;
      await this.raw(id, ["--connection", machineName(id), "rm", "-f", seed]); // stale one from a killed attempt
      try {
        await this.pm(
          id,
          ["run", "--rm", "--pull=never", ...this.extraFlags, "--name", seed, "--security-opt", "label=disable",
            // Stage beside the workspace dir and publish by rename, so an interrupted copy never leaves a partial
            // tree that the next start would take for a seeded one.
            // Runs as root: the machine is rootless, so the dirs made over `machine ssh` belong to the machine user, which
            // the image's own (non-root) user cannot write to. Root here maps to that machine user, so it can create the
            // tree, and chown (before the publishing rename, so a failure leaves nothing that looks seeded) hands workspace + home to the image user's uid (read from the image, not hard-coded).
            "-v", `${posix.dirname(paths.workspace)}:/seed`, "--user", "0", "--entrypoint", "sh", image, "-c",
            `set -e; own=$(stat -c %u:%g ${CONTAINER_HOME} 2>/dev/null || echo 1001:1001); rm -rf /seed/workspace.seeding; cp -a ${CONTAINER_WORKDIR}/. /seed/workspace.seeding/; chown -R "$own" /seed/workspace.seeding /seed/home; rm -rf /seed/workspace; mv /seed/workspace.seeding /seed/workspace`],
          1_800_000,
        );
      } catch (err) {
        await this.raw(id, ["--connection", machineName(id), "rm", "-f", seed]);
        throw err;
      }
      return true;
    }
    if (!this.fs.isEmptyDir(paths.workspace)) return false;
    const seed = `aw-${id}-seed`;
    await this.pm(id, ["create", "--pull=never", "--name", seed, image]);
    try {
      await this.pm(id, ["cp", `${seed}:${CONTAINER_WORKDIR}/.`, paths.workspace]);
    } finally {
      await this.pm(id, ["rm", "-f", seed]);
    }
    return true;
  }

  /** Network, images, postgres (password + database + extension) and redis: everything the core needs besides itself.
   * Idempotent; shared by a normal start and an upgrade. Returns the postgres password. */
  private async ensureBackends(id: string, paths: WorkspacePaths, images: string[], step: (s: string) => void): Promise<string> {
    const names = containerNames(id);
    step("image");
    await this.ensureNetwork(id);
    for (const img of images) await this.pullIfMissing(id, img);

    const password = await this.password(paths);

    step("postgres");
    await this.ensureContainer(id, names.postgres, postgresRunArgs(id, password, paths.postgres, this.extraFlags));
    await this.waitFor(
      "postgres",
      async () => (await this.raw(id, ["--connection", machineName(id), "exec", names.postgres, "psql", "-h", "127.0.0.1", "-U", "postgres", "-c", "select 1"])).code === 0,
      90_000,
    );
    // Password is only applied on first init; re-apply so a lost password file self-corrects.
    await this.pm(id, ["exec", names.postgres, "psql", "-h", "127.0.0.1", "-U", "postgres", "-c", `ALTER USER postgres WITH PASSWORD '${password}';`]);
    const hasDb = await this.pm(id, ["exec", names.postgres, "psql", "-h", "127.0.0.1", "-U", "postgres", "-tAc", "SELECT 1 FROM pg_database WHERE datname='aw_workspace'"]);
    if (hasDb.stdout.trim() !== "1") {
      await this.pm(id, ["exec", names.postgres, "psql", "-h", "127.0.0.1", "-U", "postgres", "-c", "CREATE DATABASE aw_workspace;"]);
    }
    await this.pm(id, ["exec", names.postgres, "psql", "-h", "127.0.0.1", "-U", "postgres", "-d", "aw_workspace", "-c", "CREATE EXTENSION IF NOT EXISTS vector;"]);

    step("redis");
    await this.ensureContainer(id, names.redis, redisRunArgs(id, paths.redis, this.extraFlags));
    return password;
  }

  /** Bring everything up in order: machine, network, postgres, redis, core, health. Surfaces every failure. */
  async start(ws: LocalWorkspace, opts: StartOptions = {}): Promise<void> {
    const id = ws.id;
    const step = opts.onStep ?? (() => undefined);
    const image = this.cfg.image ?? ws.image ?? LEGACY_WORKSPACE_IMAGE;
    const paths = this.prepare(id);
    const names = containerNames(id);

    // An unfinished shrink or restore is undone BEFORE the machine step looks at what is there. An unreadable journal throws.
    await this.recoverResize(id);

    step("machine");
    if (!(await this.machineExists(id))) await this.machineInit(id);
    let running = await this.machineRunning(id);
    if (running && opts.recover && !(await this.engineReachable(id))) {
      // The VM process died but its state still says running: stop it cleanly, then start below.
      try {
        await this.machineStop(id);
      } catch {
        // an already-dead VM can fail to stop; machineStart reports the real failure if it is still broken
      }
      running = false;
    }
    if (running && this.plat.distroBootstrap && !this.controllerRestarted.has(id) && !(await this.engineHasControllers(id))) {
      // A machine started before the cgroup patch has systemd in a controller-less cgroup: one stop/start picks it up.
      // Only when the patch is confirmed installed (the distro is up, so wsl.exe can reach it), and at most once per
      // process, so a failed patch or a start that still lacks controllers never turns into a restart loop.
      this.controllerRestarted.add(id);
      if (await this.patchDistroBootstrap(id)) {
        try {
          await this.machineStop(id);
          running = false;
        } catch {
          // could not stop it: carry on with the engine as it is (limits stay unenforced) rather than block the workspace
        }
      }
    }
    if (!running) await this.machineStart(id);
    await this.ensureDistroDirs(id, paths);

    const password = await this.ensureBackends(id, paths, [POSTGRES_IMAGE, REDIS_IMAGE, image], step);
    // An upgrade that was interrupted (app quit, crash, power loss) is rolled back before anything else touches the core.
    await this.recoverUpgrade(ws, paths, password);

    step("workspace");
    await this.seedWorkspaceDir(id, image, paths);
    const socketPath = await this.vmSocketPath(id);
    const input: WorkspaceRunInput = {
      ws,
      paths,
      password,
      socketPath,
      image,
      workers: this.cfg.workers ?? 2,
      authPublicKey: opts.authPublicKey,
      extraFlags: this.extraFlags,
    };
    const url = `http://127.0.0.1:${ws.apiPort}/api/health`;
    const wasRunning = opts.recover ? await this.containerRunning(id, names.workspace) : false;
    await this.ensureWorkspaceContainer(id, input);
    // A core that was already running but does not answer is hung: waiting on it would time out untouched.
    if (wasRunning && (await this.status(url)) !== 200) await this.pm(id, ["restart", names.workspace]);

    step("health");
    await this.waitFor("workspace health", async () => (await this.status(url)) === 200, opts.healthTimeoutMs ?? 180_000);
    step("running");
  }

  /** Recreate when the published API port changed (publish is fixed at creation; data is on bind mounts). */
  private async ensureWorkspaceContainer(id: string, input: WorkspaceRunInput): Promise<void> {
    const name = containerNames(id).workspace;
    try {
      if (await this.exists(id, ["container", "exists", name])) {
        const ports = await this.pm(id, ["inspect", name, "--format", "{{json .HostConfig.PortBindings}}"]);
        if (!ports.stdout.includes(`"HostPort":"${input.ws.apiPort}"`)) {
          await this.pm(id, ["rm", "-f", name]);
          await this.pm(id, workspaceRunArgs(input));
          return;
        }
      }
      await this.ensureContainer(id, name, workspaceRunArgs(input));
    } catch (err) {
      if (err instanceof PodmanCommandError && PORT_IN_USE.test(`${err.result.stderr}\n${err.result.stdout}`)) {
        // The creation never completed, so nothing is half-started under this name.
        await this.raw(id, ["--connection", machineName(id), "rm", "-f", name]);
        throw new PortConflictError(input.ws.apiPort, err);
      }
      throw err;
    }
  }

  // ---- in-place core upgrade ----
  private journalPath(paths: WorkspacePaths): string {
    return join(paths.data, "upgrade.json");
  }
  /** No journal = no upgrade in flight. A journal that exists but cannot be read is NOT "none": guessing could pair the old
   * core with the new source, so it is surfaced and the workspace stays in needs-attention until it is resolved by hand. */
  private readJournal(paths: WorkspacePaths): UpgradeJournal | null {
    const raw = this.fs.readFile(this.journalPath(paths));
    if (raw === null) return null;
    try {
      const j = JSON.parse(raw) as UpgradeJournal;
      if (j && j.v === 1 && PHASE_ORDER.includes(j.phase)) return j;
    } catch {
      // fall through
    }
    throw new Error(`upgrade journal ${this.journalPath(paths)} is unreadable; refusing to guess the workspace state`);
  }
  /** Write-then-rename: a crash leaves either the previous journal or the new one, never a truncated file. */
  private writeJournal(paths: WorkspacePaths, j: UpgradeJournal): void {
    const file = this.journalPath(paths);
    this.fs.writeFile(`${file}.tmp`, JSON.stringify(j));
    this.fs.rename(`${file}.tmp`, file);
  }
  private async pgExec(id: string, args: string[], timeoutMs?: number): Promise<RunResult> {
    return this.pm(id, ["exec", containerNames(id).postgres, ...args], timeoutMs);
  }

  /**
   * Move ONE existing workspace to another core image in place. The core's source tree is a bind mount seeded from
   * the image at creation, so the image pin alone changes nothing: this also swaps the image-owned entries of that
   * tree (never UPGRADE_PRESERVED: installed apps, secrets, user checkouts) and keeps the database, redis and the
   * data dir untouched. Order: pull, stage the new tree, stop the core, dump the DB, swap the tree by rename (old
   * entries kept), recreate the core (old container kept, renamed), wait healthy, commit. Any failure after the
   * core is stopped runs the exact reverse; a crash leaves a journal that start() finishes. Never uses
   * bootstrap-workspace --force or unlink, and never removes the VM, postgres or redis.
   */
  async upgrade(ws: LocalWorkspace, opts: UpgradeOptions = {}): Promise<{ upgraded: boolean }> {
    if (!this.plat.supportsUpgrade) throw new UpgradeFailedError(new Error("in-place upgrade is not available on this platform"), true);
    const id = ws.id;
    const step = opts.onStep ?? (() => undefined);
    const target = opts.targetImage ?? WORKSPACE_IMAGE;
    const from = pinnedImage(ws);
    const paths = this.prepare(id);
    const names = containerNames(id);
    const prev = `${names.workspace}-prev`;
    let journal: UpgradeJournal | null = null;
    let scratch: string | null = null;
    let pinned = false;
    let password = "";
    try {
      step("machine");
      if (!(await this.machineExists(id))) throw new Error(`no machine for workspace ${id}`);
      if (!(await this.machineRunning(id))) await this.machineStart(id);
      password = await this.ensureBackends(id, paths, [POSTGRES_IMAGE, REDIS_IMAGE, target], step);
      // A leftover from an interrupted attempt is resolved first (rolled back, or its cleanup finished).
      await this.recoverUpgrade(ws, paths, password);
      if (from === target) return { upgraded: false };

      // 1. Stage the new tree beside the workspace dir, while the old core is still serving.
      const stamp = String(this.clock());
      const root = join(paths.data, `upgrade-${stamp}`);
      scratch = root;
      const stage = join(root, "stage");
      const backup = join(root, "backup");
      this.fs.mkdirp(stage);
      this.fs.mkdirp(backup);
      const seed = `aw-${id}-upgrade-seed`;
      await this.raw(id, ["--connection", machineName(id), "rm", "-f", seed]); // stale seed from a killed attempt: ignore the result
      await this.pm(id, ["create", "--pull=never", "--name", seed, target]);
      try {
        await this.pm(id, ["cp", `${seed}:${CONTAINER_WORKDIR}/.`, stage], 1_800_000);
      } finally {
        await this.raw(id, ["--connection", machineName(id), "rm", "-f", seed]);
      }
      const shipped = this.fs.listDir(stage).filter((n) => !UPGRADE_PRESERVED.has(n));
      if (shipped.length === 0) throw new Error("the new core image shipped no source tree");
      const replace = shipped.filter((n) => this.fs.exists(join(paths.workspace, n)));
      const add = shipped.filter((n) => !replace.includes(n));
      journal = { v: 1, from, to: target, phase: "staged", root, dump: `aw-upgrade-${stamp}.dump`, replace, add };
      this.writeJournal(paths, journal);

      // 2. Stop the old core (kept, not removed) and take a consistent DB dump: the new core migrates it forward.
      step("workspace");
      if (await this.exists(id, ["container", "exists", names.workspace])) {
        await this.raw(id, ["--connection", machineName(id), "rm", "-f", prev]);
        await this.pm(id, ["stop", names.workspace], 120_000);
      }
      journal = this.advanceJournal(paths, journal, "stopped");
      await this.pgExec(id, ["pg_dump", "-h", "127.0.0.1", "-U", "postgres", "-Fc", "-f", `/var/lib/postgresql/data/${journal.dump}`, "aw_workspace"], 1_800_000);
      journal = this.advanceJournal(paths, journal, "dumped");

      // 3. Swap the image-owned entries by rename (same filesystem): old ones are parked in backup/, never copied or deleted.
      journal = this.advanceJournal(paths, journal, "swapping");
      for (const n of replace) this.fs.rename(join(paths.workspace, n), join(backup, n));
      for (const n of shipped) this.fs.rename(join(stage, n), join(paths.workspace, n));

      // 4. Recreate the core on the new image; the old container stays, renamed, for rollback.
      if (await this.exists(id, ["container", "exists", names.workspace])) await this.pm(id, ["rename", names.workspace, prev]);
      const socketPath = await this.vmSocketPath(id);
      const input: WorkspaceRunInput = { ws, paths, password, socketPath, image: target, workers: this.cfg.workers ?? 2, authPublicKey: opts.authPublicKey };
      journal = this.advanceJournal(paths, journal, "core_starting");
      await this.pm(id, workspaceRunArgs(input));
      step("health");
      // strict=1: a core that answers 200 but reports a component down ("degraded") must not pass the commit gate.
      const url = `http://127.0.0.1:${ws.apiPort}/api/health?strict=1`;
      await this.waitFor("workspace health", async () => (await this.status(url)) === 200, opts.healthTimeoutMs ?? 300_000);

      // 5. Commit: persist the new pin first. From here the upgrade is DONE: nothing below may roll it back
      // (recovery resolves the boundary by the persisted pin), only best-effort bookkeeping remains.
      opts.onCommit?.(target);
      pinned = true;
      try {
        journal = this.advanceJournal(paths, journal, "committed");
        step("running");
        await this.finishUpgradeCleanup(id, paths, journal);
      } catch {
        // journal/cleanup leftovers are resolved forward by the next start (pin === journal.to)
      }
      return { upgraded: true };
    } catch (err) {
      if (!journal) {
        // Nothing destructive ran (pull/stage failed): the old core was never stopped. Drop the scratch dir, if any.
        if (scratch) this.fs.rmrf(scratch);
        throw new UpgradeFailedError(err, true);
      }
      if (pinned) return { upgraded: true };
      let rolledBack = false;
      try {
        await this.rollbackUpgrade(ws, paths, password, journal);
        rolledBack = true;
      } catch {
        // journal stays on disk: the next start() retries the rollback
      }
      throw new UpgradeFailedError(err, rolledBack);
    }
  }

  private advanceJournal(paths: WorkspacePaths, j: UpgradeJournal, phase: UpgradePhase): UpgradeJournal {
    const next = { ...j, phase };
    this.writeJournal(paths, next);
    return next;
  }

  /** Called at start/upgrade entry: finish or undo an upgrade that never reached its end. No-op without a journal. */
  async recoverUpgrade(ws: LocalWorkspace, paths: WorkspacePaths, password: string): Promise<void> {
    const j = this.readJournal(paths);
    if (!j) return;
    // The persisted pin is the commit point (it is saved before the journal says "committed"): a pin equal to the
    // target means the new core was verified healthy, so resolve FORWARD even if the journal write never landed.
    // "rolled_back" means the restore finished and only cleanup was interrupted: never replay the restore.
    if (j.phase === "committed" || j.phase === "rolled_back" || pinnedImage(ws) === j.to) {
      await this.finishUpgradeCleanup(ws.id, paths, j);
      return;
    }
    await this.rollbackUpgrade(ws, paths, password, j);
  }

  /** The exact reverse of upgrade(); idempotent, so it can resume a rollback that itself was interrupted. */
  private async rollbackUpgrade(ws: LocalWorkspace, paths: WorkspacePaths, password: string, j: UpgradeJournal): Promise<void> {
    const id = ws.id;
    const names = containerNames(id);
    const prev = `${names.workspace}-prev`;
    const reached = (p: UpgradePhase) => PHASE_ORDER.indexOf(j.phase) >= PHASE_ORDER.indexOf(p);
    const backup = join(j.root, "backup");

    // a. The new core (if it was ever created) goes first: it holds the DB and the ports.
    if (reached("core_starting")) await this.raw(id, ["--connection", machineName(id), "rm", "-f", names.workspace]);
    // b. A core that ran against the DB may have migrated it forward: put the pre-upgrade dump back.
    if (reached("core_starting")) {
      const file = `/var/lib/postgresql/data/${j.dump}`;
      const psql = ["psql", "-h", "127.0.0.1", "-U", "postgres", "-d", "postgres", "-c"];
      await this.pgExec(id, [...psql, "DROP DATABASE IF EXISTS aw_workspace WITH (FORCE)"]);
      await this.pgExec(id, [...psql, "CREATE DATABASE aw_workspace"]);
      await this.pgExec(id, ["pg_restore", "-h", "127.0.0.1", "-U", "postgres", "-d", "aw_workspace", file], 1_800_000);
    }
    // c. Source tree: put parked entries back, drop entries that did not exist before.
    if (reached("swapping")) {
      for (const n of j.replace) {
        if (this.fs.exists(join(backup, n))) {
          this.fs.rmrf(join(paths.workspace, n));
          this.fs.rename(join(backup, n), join(paths.workspace, n));
        }
      }
      for (const n of j.add) this.fs.rmrf(join(paths.workspace, n));
    }
    // d. The old core container back under its own name, running, on its own image.
    const hasMain = await this.exists(id, ["container", "exists", names.workspace]);
    if (!hasMain && (await this.exists(id, ["container", "exists", prev]))) await this.pm(id, ["rename", prev, names.workspace]);
    const socketPath = await this.vmSocketPath(id);
    const input: WorkspaceRunInput = { ws, paths, password, socketPath, image: j.from, workers: this.cfg.workers ?? 2 };
    // Port-aware: recreates the old core when its published port is no longer the workspace's (reconciled) port.
    await this.ensureWorkspaceContainer(id, input);
    const url = `http://127.0.0.1:${ws.apiPort}/api/health`;
    await this.waitFor("restored workspace health", async () => (await this.status(url)) === 200, 180_000);
    // Terminal marker BEFORE the dump is deleted: a crash during cleanup must never replay the DB restore without it.
    this.writeJournal(paths, { ...j, phase: "rolled_back" });
    await this.finishUpgradeCleanup(id, paths, j);
  }

  /** Discard what an upgrade leaves behind. Best effort: garbage left here costs disk, never correctness. */
  private async finishUpgradeCleanup(id: string, paths: WorkspacePaths, j: UpgradeJournal): Promise<void> {
    const names = containerNames(id);
    for (const task of [
      () => this.raw(id, ["--connection", machineName(id), "rm", "-f", `${names.workspace}-prev`]),
      () => this.raw(id, ["--connection", machineName(id), "rm", "-f", `aw-${id}-upgrade-seed`]),
      () => this.pgExec(id, ["rm", "-f", `/var/lib/postgresql/data/${j.dump}`]),
      async () => this.fs.rmrf(j.root),
    ]) {
      try {
        await task();
      } catch {
        // see above
      }
    }
    this.fs.rmrf(this.journalPath(paths));
  }

  /** Stop the three containers (best effort is NOT used: failures throw) then the machine. */
  async stop(id: string): Promise<void> {
    const n = containerNames(id);
    if (await this.machineRunning(id)) {
      for (const c of [n.workspace, n.redis, n.postgres]) {
        if (await this.exists(id, ["container", "exists", c])) await this.pm(id, ["stop", c]);
      }
      await this.machineStop(id);
    } else if (this.plat.dataLayout === "host") {
      // Not running as far as podman says, but a VM that never finished booting still holds its helpers.
      await this.killMachineHelpers(id).catch(() => false);
    }
  }

  /**
   * Full cleanup of ONE workspace: containers, network, the podman machine, then every
   * directory this workspace id owns (data, podman HOME, TMPDIR). Touches nothing else:
   * the id is validated and each path must resolve under its configured root, so the
   * default podman machine, the user's HOME and the live :9030 workspace are out of reach.
   * A machine-remove failure throws BEFORE any directory is deleted, so a retry still
   * has everything it needs; a workspace that never got a machine (half-created) is fine.
   */
  async destroy(id: string): Promise<void> {
    const paths = this.ownedDirs(id);
    if (await this.machineKnownToExist(id)) {
      if (await this.machineRunning(id)) {
        const n = containerNames(id);
        for (const c of [n.workspace, n.redis, n.postgres]) {
          try {
            await this.raw(id, ["--connection", machineName(id), "rm", "-f", c]);
          } catch {
            // the machine removal below takes the containers with it
          }
        }
        try {
          await this.raw(id, ["--connection", machineName(id), "network", "rm", "-f", networkName(id)]);
        } catch {
          // same: removed with the machine
        }
      }
      await this.machineRemove(id);
      if (await this.machineExists(id)) throw new Error(`could not remove machine ${machineName(id)}`);
    }
    for (const d of paths) this.fs.rmrf(d);
  }

  /**
   * Whether `id` may own a machine. Normally asks podman; when podman cannot answer (binary
   * missing, bootstrap died before it was usable) the answer comes from disk instead: a machine
   * lives entirely under this workspace's own podman HOME, so no machine artifacts there means
   * no VM was ever created. Artifacts present + podman unreachable is uncertain, so the error
   * is rethrown and data/registry are preserved for a retry.
   */
  private async machineKnownToExist(id: string): Promise<boolean> {
    try {
      return await this.machineExists(id);
    } catch (err) {
      const home = workspacePaths(this.cfg, id).home;
      const artifacts = [join(home, ".local", "share", "containers", "podman", "machine"), join(home, ".config", "containers", "podman", "machine")];
      let present: boolean;
      try {
        present = artifacts.some((d) => !this.fs.isEmptyDir(d));
      } catch {
        present = true; // unreadable artifact path: VM presence is uncertain
      }
      if (present) throw err;
      return false;
    }
  }

  /** The directories owned by `id`, each verified to sit strictly inside its configured root. */
  private ownedDirs(id: string): string[] {
    if (!/^[a-z0-9]+$/.test(id)) throw new Error(`refusing to clean up invalid workspace id "${id}"`);
    const p = workspacePaths(this.cfg, id);
    const dirs: Array<[string, string]> = [
      [p.data, this.cfg.dataRoot],
      [join(this.cfg.homesRoot, id), this.cfg.homesRoot],
      [p.tmp, this.cfg.tmpRoot ?? (this.cfg.platform ?? darwinPlatform).tmpRoot(this.cfg.homesRoot)],
    ];
    for (const [dir, root] of dirs) {
      const rel = relative(root, dir);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`refusing to remove ${dir}: outside ${root}`);
    }
    return dirs.map(([d]) => d);
  }
}

/** `df -B1 --output=size,avail,used` data line: "<size> <avail> <used>" (used absent on a two-column line). */
export function parseDfBytes(out: string): { size: number; avail: number; used: number | null } | null {
  const m = /^\s*(\d+)\s+(\d+)(?:\s+(\d+))?\s*$/m.exec(out);
  return m ? { size: Number(m[1]), avail: Number(m[2]), used: m[3] === undefined ? null : Number(m[3]) } : null;
}

/** `podman system df --format json`: the Images row's RawReclaimable. */
export function parseReclaimableImages(stdout: string): number | null {
  try {
    const rows = JSON.parse(stdout) as Array<{ Type?: string; RawReclaimable?: number }>;
    const v = rows.find((r) => r.Type === "Images")?.RawReclaimable;
    return typeof v === "number" && v >= 0 ? v : null;
  } catch {
    return null;
  }
}
