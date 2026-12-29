// Per-workspace storage location (card 4405bf3b). Pure logic over node:fs: no electron imports, every host probe is injected.
//
// Design (the choice the card left open): the podman machine disk lives under the workspace's podman HOME
// (<homesRoot>/<id>/home/.local/share/containers/podman/machine/...), and the data dir is shared into the VM at a fixed
// path (<dataRoot>/<id>). Both absolute paths are baked into podman's machine config and the VM's mount, so MOVING them
// would mean rewriting configs inside a VM we cannot safely edit. Instead the two default paths stay exactly as they are
// and become symlinks to the real folders on the chosen volume:
//
//   <homesRoot>/<id>  ->  <root>/aw-desktop/<id>/awd
//   <dataRoot>/<id>   ->  <root>/aw-desktop/<id>/data
//
// podman, the VM mount and the unix socket path (short, macOS caps it at 103 bytes) never see the new location.
// A marker file on the volume proves it is the right volume and mounted; without it the workspace refuses to start, so a
// missing drive can never turn into a fresh empty install on the internal disk.
import { randomBytes } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { promises as fsp } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const STORAGE_DIR = "aw-desktop";
export const MARKER_NAME = ".aw-desktop-storage.json";
/** Headroom kept free on the destination on top of what the copy needs. */
export const DEST_RESERVE_BYTES = 10 * 1024 ** 3;

/** Where a workspace's data lives when it is not on the default (internal) disk. */
export interface WorkspaceStorage {
  /** The folder the owner picked. */
  root: string;
  /** Random token, also written to the marker on the volume. */
  token: string;
  /** Real folder behind `<homesRoot>/<id>`. */
  awd: string;
  /** Real folder behind `<dataRoot>/<id>`. */
  data: string;
  movedAt: string;
  /** Set when `root` is the volume of an APFS disk image kept on another drive: the start guard remounts it. */
  image?: { path: string; mountPoint: string };
}

/** Copies a move left behind. Nothing deletes them but an explicit user action. */
export interface PreviousStorage {
  at: string;
  paths: string[];
}

export interface StorageLayout {
  base: string;
  awd: string;
  data: string;
  marker: string;
}

export const storageLayout = (root: string, id: string): StorageLayout => {
  const base = join(root, STORAGE_DIR, id);
  return { base, awd: join(base, "awd"), data: join(base, "data"), marker: join(base, MARKER_NAME) };
};

export interface MarkerFile {
  v: 1;
  id: string;
  token: string;
}

/** The only error the start guard throws: classifyError maps the token to copy that names the drive problem. */
export class StorageUnavailableError extends Error {
  constructor(public readonly reason: string, public readonly root: string) {
    super(`storage_unavailable: ${reason} (${root})`);
    this.name = "StorageUnavailableError";
  }
}

export interface StoragePaths {
  /** <homesRoot>/<id> and <dataRoot>/<id>: the default paths podman keeps using. */
  defaultAwd: string;
  defaultData: string;
}

// ---------------------------------------------------------------- start guard

const isLink = (p: string): boolean => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * Throws StorageUnavailableError unless the workspace's data is exactly where the registry says. Called before every start,
 * before anything is created. A workspace without `storage` is checked the other way round: its default paths must not be
 * dangling symlinks left by a move that was interrupted.
 */
export function assertStorageReady(id: string, storage: WorkspaceStorage | undefined, paths: StoragePaths): void {
  if (!storage) {
    for (const p of [paths.defaultAwd, paths.defaultData]) {
      if (isLink(p) && !existsSync(p)) throw new StorageUnavailableError("a data link points at a missing folder", p);
    }
    return;
  }
  const lay = storageLayout(storage.root, id);
  if (!existsSync(storage.root)) {
    const reason = !storage.image ? "the drive is not connected" : existsSync(storage.image.path) ? "the AW disk image is not mounted" : "the drive that holds the AW disk image is not connected";
    throw new StorageUnavailableError(reason, storage.root);
  }
  let marker: MarkerFile | null = null;
  try {
    marker = JSON.parse(readFileSync(lay.marker, "utf8")) as MarkerFile;
  } catch {
    marker = null;
  }
  if (!marker || marker.id !== id || marker.token !== storage.token) throw new StorageUnavailableError("the storage folder is missing or is not this workspace's", storage.root);
  for (const [link, real] of [[paths.defaultAwd, storage.awd], [paths.defaultData, storage.data]] as const) {
    if (!isLink(link)) throw new StorageUnavailableError("a data link is missing", link);
    let target: string;
    try {
      target = realpathSync(link);
    } catch {
      throw new StorageUnavailableError("a data folder is missing", real);
    }
    if (target !== realpathSync(real)) throw new StorageUnavailableError("a data link points somewhere else", link);
    if (!statSync(target).isDirectory()) throw new StorageUnavailableError("a data folder is missing", real);
  }
}

// ---------------------------------------------------------------- destination checks

export type TargetCode =
  | "unsupported_platform" | "not_absolute" | "missing" | "not_directory" | "same_location" | "inside_data"
  | "not_writable" | "removable_permission" | "bad_filesystem" | "not_enough_space" | "dest_exists";

export interface TargetOk {
  ok: true;
  freeBytes: number | null;
  fsType: string | null;
  neededBytes: number;
}
export interface TargetBad {
  ok: false;
  code: TargetCode;
  message: string;
}
export type TargetResult = TargetOk | TargetBad;

export interface TargetProbes {
  /** Filesystem type name of the volume holding `path` ("apfs", "hfs", "exfat", ...), lowercase, or null when unknown. */
  fsType(path: string): Promise<string | null>;
  /** Free bytes on the volume holding `path`, or null when unknown. */
  freeBytes(path: string): number | null;
  /** Optional: block until written data has left the page cache (best effort, never throws). */
  flush?(): Promise<void>;
}

/** `diskutil info -plist <path>` -> the FilesystemType value, lowercase. */
export function parseDiskutilFsType(plist: string): string | null {
  const m = /<key>FilesystemType<\/key>\s*<string>([^<]*)<\/string>/.exec(plist);
  return m && m[1] ? m[1].trim().toLowerCase() : null;
}

/** `df -P <path>` -> the device node and mount point of the volume holding it. `diskutil info` only accepts those, never a plain subfolder. */
export function parseDfVolume(out: string): { device: string; mount: string } | null {
  const line = out.split("\n").map((l) => l.trimEnd()).filter(Boolean).pop();
  const m = line ? /^(\/dev\/\S+)\s+\d+\s+\d+\s+\d+\s+\d+%\s+(\/.*)$/.exec(line) : null;
  return m && m[1] && m[2] ? { device: m[1], mount: m[2] } : null;
}

/** APFS and HFS+ only: they keep POSIX modes, ownership, symlinks and sparse files, which postgres and the VM disk need. */
export const isAllowedFs = (t: string | null): boolean => t === "apfs" || t === "hfs";

export const FS_REJECT_COPY = "This drive is formatted in a way that cannot hold workspace data (it needs APFS or Mac OS Extended). Pick another drive, or reformat this one with Disk Utility.";

const bad = (code: TargetCode, message: string): TargetBad => ({ ok: false, code, message });

const within = (child: string, parent: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

export interface CheckTargetInput {
  root: string;
  id: string;
  platform: string;
  /** Real source folders (what is copied). */
  sources: string[];
  /** Every folder that belongs to any workspace on this app, so a destination can never sit inside one. */
  protectedDirs: string[];
  currentRoot: string | null;
}

export async function checkTarget(i: CheckTargetInput, probes: TargetProbes): Promise<TargetResult> {
  if (i.platform !== "darwin") return bad("unsupported_platform", "Moving a workspace to another drive is only available on a Mac for now.");
  if (!isAbsolute(i.root)) return bad("not_absolute", "Choose a folder on a connected drive.");
  const root = resolve(i.root);
  if (!existsSync(root)) return bad("missing", "That folder is not available. If it is on an external drive, connect the drive and try again.");
  if (!statSync(root).isDirectory()) return bad("not_directory", "Choose a folder, not a file.");
  const real = realpathSync(root);
  if (i.currentRoot && resolve(i.currentRoot) === root) return bad("same_location", "This workspace is already stored there.");
  for (const p of i.protectedDirs) {
    if (within(real, p)) return bad("inside_data", "Choose a folder outside of the workspaces' own data folders.");
  }
  // Writable, and the macOS "removable volumes" prompt: a denied app gets EPERM/EACCES on the first write.
  const probe = join(real, `.aw-desktop-probe-${randomBytes(4).toString("hex")}`);
  try {
    writeFileSync(probe, "ok");
    unlinkSync(probe);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      return bad("removable_permission", "AW Desktop is not allowed to write to this folder. Open System Settings, Privacy & Security, Files and Folders (or Full Disk Access), allow AW Desktop to use removable volumes, then try again.");
    }
    return bad("not_writable", "AW Desktop cannot write to this folder. Pick another one.");
  }
  const fsType = await probes.fsType(real);
  if (!isAllowedFs(fsType)) {
    return bad("bad_filesystem", fsType ? FS_REJECT_COPY : "AW Desktop could not tell how this drive is formatted, so it will not move data there. It needs APFS or Mac OS Extended.");
  }
  const lay = storageLayout(real, i.id);
  if (existsSync(lay.base) && readdirSync(lay.base).length > 0) {
    return bad("dest_exists", "That folder already holds a copy for this workspace. Pick another folder, or delete the old copy first.");
  }
  // Logical bytes, not allocated: the copy is written sparse, but not every filesystem keeps the holes (the macOS release runner did not),
  // and running out of space half way through an 80 GiB disk image is the failure this check exists to prevent.
  const needed = i.sources.reduce((n, s) => n + treeLogicalBytes(s), 0);
  const free = probes.freeBytes(real);
  if (free !== null && free < needed + DEST_RESERVE_BYTES) {
    const gb = (b: number) => Math.ceil(b / 1024 ** 3);
    return bad("not_enough_space", `Not enough free space there. It needs about ${gb(needed + DEST_RESERVE_BYTES)} GB and has ${gb(free)} GB.`);
  }
  return { ok: true, freeBytes: free, fsType, neededBytes: needed };
}

// ---------------------------------------------------------------- copy and verify

const BLOCK = 64 * 1024;
const CHUNK = 4 * 1024 * 1024;
const ZERO = Buffer.alloc(BLOCK);

/** Copy one regular file and keep it sparse: all-zero 64 KiB blocks are skipped, and the final size is set with ftruncate.
 * Async on purpose: every read/write awaits, so the Electron main process keeps serving IPC, timers and other workspaces. */
export async function copyFileSparse(src: string, dst: string, onBytes: (n: number) => void = () => undefined): Promise<void> {
  const sh = await fsp.open(src, "r");
  try {
    const st = await sh.stat();
    const dh = await fsp.open(dst, "w", st.mode & 0o7777);
    try {
      const buf = Buffer.allocUnsafe(CHUNK);
      await dh.truncate(st.size); // extend first, then write only the data blocks (best chance of keeping the holes)
      let pos = 0;
      while (pos < st.size) {
        const { bytesRead: n } = await sh.read(buf, 0, Math.min(CHUNK, st.size - pos), pos);
        if (n === 0) break;
        for (let off = 0; off < n; off += BLOCK) {
          const len = Math.min(BLOCK, n - off);
          const block = buf.subarray(off, off + len);
          if (!block.equals(len === BLOCK ? ZERO : ZERO.subarray(0, len))) await dh.write(block, 0, len, pos + off);
        }
        pos += n;
        onBytes(n);
      }
      await dh.truncate(st.size);
    } finally {
      await dh.close();
    }
    await fsp.utimes(dst, st.atime, st.mtime);
  } finally {
    await sh.close();
  }
}

/** Recursive copy preserving modes, mtimes, symlinks (as links) and sparseness. Refuses to overwrite: `dst` must not exist. */
export async function copyTree(src: string, dst: string, onBytes: (n: number) => void = () => undefined): Promise<void> {
  const st = await fsp.lstat(src);
  if (st.isSymbolicLink()) {
    await fsp.symlink(await fsp.readlink(src), dst);
  } else if (st.isDirectory()) {
    await fsp.mkdir(dst, { mode: st.mode & 0o7777 });
    for (const name of await fsp.readdir(src)) await copyTree(join(src, name), join(dst, name), onBytes);
    await fsp.chmod(dst, st.mode & 0o7777);
    await fsp.utimes(dst, st.atime, st.mtime);
  } else if (st.isFile()) {
    await copyFileSparse(src, dst, onBytes);
  } else {
    // Sockets and fifos hold no data; a stopped workspace has none worth keeping.
  }
}

/** Logical bytes of regular files in a tree (symlinks not followed): the progress denominator. */
export function treeLogicalBytes(dir: string): number {
  const st = lstatSync(dir);
  if (st.isSymbolicLink()) return 0;
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;
  return readdirSync(dir).reduce((n, name) => n + treeLogicalBytes(join(dir, name)), 0);
}

async function sameContent(a: string, b: string, onBytes: (n: number) => void): Promise<boolean> {
  const fa = await fsp.open(a, "r");
  const fb = await fsp.open(b, "r");
  try {
    const sa = (await fa.stat()).size;
    if (sa !== (await fb.stat()).size) return false;
    const ba = Buffer.allocUnsafe(CHUNK);
    const bb = Buffer.allocUnsafe(CHUNK);
    let pos = 0;
    while (pos < sa) {
      const want = Math.min(CHUNK, sa - pos);
      const { bytesRead: na } = await fa.read(ba, 0, want, pos);
      const { bytesRead: nb } = await fb.read(bb, 0, want, pos);
      if (na !== nb || !ba.subarray(0, na).equals(bb.subarray(0, nb))) return false;
      if (na === 0) break;
      pos += na;
      onBytes(na);
    }
    return true;
  } finally {
    await fa.close();
    await fb.close();
  }
}

/** Names in `dir` that copyTree carries over. Sockets, fifos and devices are runtime-only (e.g. .podman/*-ignition.sock) and are
 * never copied, so the verify must not count them either: listing them made every workspace with a stale socket fail with
 * "entries differ". Regular files, directories and symlinks (all the real data) are still compared strictly. */
async function copyableNames(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of (await fsp.readdir(dir)).sort()) {
    const st = await fsp.lstat(join(dir, name));
    if (st.isSymbolicLink() || st.isDirectory() || st.isFile()) out.push(name);
  }
  return out;
}

/** First difference between two trees (names, types, link targets, sizes, content), or null when identical. */
export async function compareTree(a: string, b: string, onBytes: (n: number) => void = () => undefined): Promise<string | null> {
  const sa = await fsp.lstat(a);
  if (!sa.isSymbolicLink() && !sa.isDirectory() && !sa.isFile()) return null; // runtime-only entry, not copied (see copyableNames)
  let sb;
  try {
    sb = await fsp.lstat(b);
  } catch {
    return `missing: ${b}`;
  }
  if (sa.isSymbolicLink() !== sb.isSymbolicLink() || sa.isDirectory() !== sb.isDirectory() || sa.isFile() !== sb.isFile()) return `type differs: ${a}`;
  if (sa.isSymbolicLink()) return (await fsp.readlink(a)) === (await fsp.readlink(b)) ? null : `link differs: ${a}`;
  if (sa.isFile()) return (await sameContent(a, b, onBytes)) ? null : `content differs: ${a}`;
  if (!sa.isDirectory()) return null;
  const na = await copyableNames(a);
  const nb = await copyableNames(b);
  if (na.join("\0") !== nb.join("\0")) return `entries differ: ${a}`;
  for (const name of na) {
    const d = await compareTree(join(a, name), join(b, name), onBytes);
    if (d) return d;
  }
  return null;
}

// ---------------------------------------------------------------- the move

export type MovePhase = "checking" | "stopping" | "copying" | "verifying" | "switching" | "starting";

export interface MoveDeps {
  id: string;
  platform: string;
  paths: StoragePaths;
  storage: WorkspaceStorage | undefined;
  /** Copies an earlier move kept; they stay listed (never forgotten) when this move adds more. */
  previous?: PreviousStorage | undefined;
  /** Every workspace data folder of this app (for the "inside" check). */
  protectedDirs: string[];
  probes: TargetProbes;
  wasRunning: boolean;
  stop(): Promise<void>;
  start(): Promise<void>;
  /** Persist the new location and the kept copies (authoritative). `storage` undefined = back on the default disk. Throws to abort the switch. */
  persist(storage: WorkspaceStorage | undefined, previous: PreviousStorage | undefined): void;
  onProgress?(p: { phase: MovePhase; doneBytes?: number; totalBytes?: number }): void;
  now?(): Date;
}

export class MoveError extends Error {
  constructor(public readonly code: string, message: string, /** true when the workspace is running again where it was. */ public readonly restored: boolean) {
    super(message);
    this.name = "MoveError";
  }
}

const stampOf = (d: Date): string => d.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);

/**
 * Move one workspace's awd + data folders to `root` (a folder on the target volume), or back to the default disk when `root`
 * is null. Order: validate, stop, copy, verify, switch the two links, restart. The old folders are renamed, never deleted.
 */
export async function moveWorkspaceStorage(root: string | null, d: MoveDeps): Promise<{ storage: WorkspaceStorage | undefined; previous: PreviousStorage }> {
  const emit = (phase: MovePhase, doneBytes?: number, totalBytes?: number) => d.onProgress?.({ phase, ...(doneBytes === undefined ? {} : { doneBytes, totalBytes }) });
  const now = d.now ?? (() => new Date());
  const { defaultAwd, defaultData } = d.paths;
  emit("checking");

  try {
    assertStorageReady(d.id, d.storage, d.paths);
  } catch (err) {
    throw new MoveError("source_unavailable", err instanceof Error ? err.message : String(err), !d.wasRunning);
  }
  const srcAwd = realpathSync(defaultAwd);
  const srcData = realpathSync(defaultData);

  // Destination folders (real) and the staging names used when the destination IS the default location.
  let destAwd: string;
  let destData: string;
  let lay: StorageLayout | null = null;
  if (root === null) {
    if (!d.storage) throw new MoveError("same_location", "This workspace is already on the default disk.", !d.wasRunning);
    destAwd = `${defaultAwd}.moving`;
    destData = `${defaultData}.moving`;
    if (existsSync(destAwd) || existsSync(destData)) throw new MoveError("dest_exists", "A previous move left a partial copy on the default disk. Remove it and try again.", !d.wasRunning);
    const free = d.probes.freeBytes(dirname(defaultAwd));
    const need = treeLogicalBytes(srcAwd) + treeLogicalBytes(srcData);
    if (free !== null && free < need + DEST_RESERVE_BYTES) throw new MoveError("not_enough_space", "Not enough free space on this Mac to move the workspace back.", !d.wasRunning);
  } else {
    const t = await checkTarget({ root, id: d.id, platform: d.platform, sources: [srcAwd, srcData], protectedDirs: d.protectedDirs, currentRoot: d.storage?.root ?? null }, d.probes);
    if (!t.ok) throw new MoveError(t.code, t.message, !d.wasRunning);
    lay = storageLayout(realpathSync(root), d.id);
    destAwd = lay.awd;
    destData = lay.data;
  }

  const totalBytes = treeLogicalBytes(srcAwd) + treeLogicalBytes(srcData);
  const created: string[] = [];
  const cleanupPartial = () => {
    for (const p of created.reverse()) rmSync(p, { recursive: true, force: true });
    if (lay) {
      try {
        rmdirSync(lay.base);
        rmdirSync(dirname(lay.base));
      } catch {
        // not empty (other workspaces) or already gone
      }
    }
  };
  const restartAfterFailure = async (): Promise<boolean> => {
    if (!d.wasRunning) return true;
    try {
      await d.start();
      return true;
    } catch {
      return false;
    }
  };

  emit("stopping");
  try {
    await d.stop();
  } catch (err) {
    throw new MoveError("stop_failed", `The workspace could not be stopped: ${err instanceof Error ? err.message : String(err)}`, false);
  }

  // Copy then verify. Nothing at the default paths changes until both pass.
  try {
    let done = 0;
    const tick = (n: number) => {
      done += n;
      emit("copying", done, totalBytes);
    };
    if (lay) {
      mkdirSync(dirname(lay.base), { recursive: true });
      mkdirSync(lay.base);
      created.push(lay.base);
    }
    emit("copying", 0, totalBytes);
    await copyTree(srcAwd, destAwd, tick);
    if (!lay) created.push(destAwd);
    await copyTree(srcData, destData, tick);
    if (!lay) created.push(destData);
    let vdone = 0;
    const vtick = (n: number) => {
      vdone += n;
      emit("verifying", vdone, totalBytes);
    };
    emit("verifying", 0, totalBytes);
    const diff = (await compareTree(srcAwd, destAwd, vtick)) ?? (await compareTree(srcData, destData, vtick));
    if (diff) throw new Error(`the copy did not match the original (${diff})`);
  } catch (err) {
    cleanupPartial();
    const restored = await restartAfterFailure();
    const code = (err as NodeJS.ErrnoException).code === "ENOSPC" ? "not_enough_space" : "copy_failed";
    throw new MoveError(code, code === "not_enough_space" ? "The destination ran out of space. Nothing was changed." : `The copy failed and nothing was changed: ${err instanceof Error ? err.message : String(err)}`, restored);
  }

  // Marker (and Spotlight opt-out) on the volume, then the switch.
  const token = randomBytes(16).toString("hex");
  const storage: WorkspaceStorage | undefined = lay
    ? { root: realpathSync(root as string), token, awd: lay.awd, data: lay.data, movedAt: now().toISOString() }
    : undefined;
  const stamp = stampOf(now());
  const undo: Array<() => void> = [];
  const rollback = () => {
    for (const u of undo.reverse()) {
      try {
        u();
      } catch {
        // best effort; the old copy is untouched either way
      }
    }
  };
  const keptPaths: string[] = [];
  try {
    emit("switching");
    if (lay) {
      const m: MarkerFile = { v: 1, id: d.id, token };
      writeFileSync(lay.marker, JSON.stringify(m));
      undo.push(() => rmSync(lay!.marker, { force: true }));
      // Best effort: keep Spotlight out of the database and VM disk.
      try {
        writeFileSync(join(lay.base, ".metadata_never_index"), "");
        writeFileSync(join(dirname(lay.base), ".metadata_never_index"), "");
      } catch {
        // not fatal
      }
    }
    for (const [def, dest, src] of [[defaultAwd, destAwd, srcAwd], [defaultData, destData, srcData]] as const) {
      if (isLink(def)) {
        const prevTarget = readlinkSync(def);
        unlinkSync(def);
        undo.push(() => symlinkSync(prevTarget, def));
        keptPaths.push(src);
      } else {
        const old = `${def}.old-${stamp}`;
        renameSync(def, old);
        undo.push(() => renameSync(old, def));
        keptPaths.push(old);
      }
      if (lay) {
        symlinkSync(dest, def);
        undo.push(() => unlinkSync(def));
      } else {
        renameSync(dest, def);
        undo.push(() => renameSync(def, dest));
      }
    }
    const previous: PreviousStorage = { at: now().toISOString(), paths: [...(d.previous?.paths ?? []), ...keptPaths] };
    d.persist(storage, previous);
    undo.push(() => d.persist(d.storage, d.previous));
    // Boot smoke test: the workspace must actually start from the new location before the switch is kept, running or not.
    // (The copy verify alone cannot see a VM that hangs on its shared folder or disk: card 4445bf3b.)
    emit("starting");
    assertStorageReady(d.id, storage, d.paths);
    // Push the copy out of the page cache and the disk image's own write-back first: a guest booted while the volume is still
    // draining ~60 GB cannot read /boot in time and never opens sshd (measured on the Mac mini, fskit exFAT under the image).
    await d.probes.flush?.();
    await d.start();
    if (!d.wasRunning) await d.stop();
    return { storage, previous };
  } catch (err) {
    // A VM that half-started from the new location must be gone before the links go back and the old location boots.
    try {
      await d.stop();
    } catch {
      // best effort; the restart below reports a VM that is still stuck
    }
    rollback();
    cleanupPartial();
    const restored = await restartAfterFailure();
    throw new MoveError("switch_failed", `The workspace could not start from the new location, so it was put back where it was${restored ? "" : ", but it did not restart. Use Retry"}. (${err instanceof Error ? err.message : String(err)})`, restored);
  }
}

// ---------------------------------------------------------------- first-run: create links to a fresh location

/** Set up an EMPTY workspace on `root`: the folders, the marker and the two links. Used when the owner picks a drive at creation. */
export async function prepareFreshStorage(root: string, id: string, paths: StoragePaths, platform: string, protectedDirs: string[], probes: TargetProbes, now: () => Date = () => new Date()): Promise<WorkspaceStorage> {
  const t = await checkTarget({ root, id, platform, sources: [], protectedDirs, currentRoot: null }, probes);
  if (!t.ok) throw new MoveError(t.code, t.message, true);
  const real = realpathSync(root);
  const lay = storageLayout(real, id);
  const madeLinks: string[] = [];
  try {
    mkdirSync(lay.awd, { recursive: true });
    mkdirSync(lay.data, { recursive: true });
    const token = randomBytes(16).toString("hex");
    writeFileSync(lay.marker, JSON.stringify({ v: 1, id, token } satisfies MarkerFile));
    try {
      writeFileSync(join(dirname(lay.base), ".metadata_never_index"), "");
      writeFileSync(join(lay.base, ".metadata_never_index"), "");
    } catch {
      // not fatal
    }
    for (const [def, real2] of [[paths.defaultAwd, lay.awd], [paths.defaultData, lay.data]] as const) {
      mkdirSync(dirname(def), { recursive: true });
      if (existsSync(def) || isLink(def)) throw new MoveError("dest_exists", `${basename(def)} already exists on this Mac.`, true);
      symlinkSync(real2, def);
      madeLinks.push(def);
    }
    return { root: real, token, awd: lay.awd, data: lay.data, movedAt: now().toISOString() };
  } catch (err) {
    // Undo what this call made so a refused create leaves nothing on the drive or on this Mac.
    for (const l of madeLinks) rmSync(l, { force: true });
    rmSync(lay.base, { recursive: true, force: true });
    try {
      const top = dirname(lay.base);
      if (readdirSync(top).every((n) => n === ".metadata_never_index")) rmSync(top, { recursive: true, force: true });
    } catch {
      // other workspaces keep data there
    }
    if (err instanceof MoveError) throw err;
    throw new MoveError("storage_failed", `Could not set up that location: ${(err as NodeJS.ErrnoException).code ?? "unknown error"}.`, true);
  }
}

// ---------------------------------------------------------------- deleting the old copy

const OLD_NAME = /\.old-\d{14}$/;

/** True for a folder this module made: `<default>.old-<stamp>` or `<root>/aw-desktop/<id>/(awd|data)`. */
export function isDeletableCopy(p: string, id: string, paths: StoragePaths): boolean {
  if (!isAbsolute(p)) return false;
  if (OLD_NAME.test(p) && (p.startsWith(`${paths.defaultAwd}.old-`) || p.startsWith(`${paths.defaultData}.old-`))) return true;
  const parts = p.split(sep);
  const n = parts.length;
  return n >= 4 && (parts[n - 1] === "awd" || parts[n - 1] === "data") && parts[n - 2] === id && parts[n - 3] === STORAGE_DIR;
}

/** Delete the copies a move left behind. Refuses anything that is not one of ours or that is the live location. */
export function deletePreviousCopies(previous: PreviousStorage, id: string, paths: StoragePaths, live: WorkspaceStorage | undefined): number {
  const liveReal = new Set<string>();
  for (const p of [paths.defaultAwd, paths.defaultData, live?.awd, live?.data]) {
    if (!p) continue;
    liveReal.add(resolve(p));
    try {
      liveReal.add(realpathSync(p));
    } catch {
      // dangling
    }
  }
  let removed = 0;
  for (const p of previous.paths) {
    if (!isDeletableCopy(p, id, paths)) throw new Error(`refusing to delete ${p}: not a folder AW Desktop made`);
    if (liveReal.has(resolve(p))) throw new Error(`refusing to delete ${p}: it is the live location`);
  }
  for (const p of previous.paths) {
    if (existsSync(p)) {
      rmSync(p, { recursive: true, force: true });
      removed++;
    }
    // Drop the now-empty <root>/aw-desktop/<id> folder and its marker.
    const base = dirname(p);
    if (basename(base) === id && basename(dirname(base)) === STORAGE_DIR) {
      try {
        if (readdirSync(base).every((n) => n === MARKER_NAME || n === ".metadata_never_index")) rmSync(base, { recursive: true, force: true });
        rmdirSync(dirname(base));
      } catch {
        // others remain
      }
    }
  }
  return removed;
}
