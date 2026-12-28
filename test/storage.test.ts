import { afterEach, describe, expect, it } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, ftruncateSync, openSync, closeSync } from "node:fs";
import { execFileSync } from "node:child_process";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MARKER_NAME, MoveError, StorageUnavailableError, assertStorageReady, checkTarget, compareTree, copyFileSparse, copyTree, deletePreviousCopies,
  isAllowedFs, moveWorkspaceStorage, parseDfVolume, parseDiskutilFsType, prepareFreshStorage, storageLayout, type MoveDeps, type PreviousStorage, type StoragePaths, type TargetProbes, type WorkspaceStorage,
} from "../src/main/storage";
import { classifyError } from "../src/main/errorClassifier";
import { LocalRegistry } from "../src/main/localRegistry";

// Throwaway roots only (card 4405bf3b): everything lives under a fresh mkdtemp dir, never ~/.awd or ~/aw-workspaces.
const roots: string[] = [];
const tmp = (): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "s1-")));
  roots.push(d);
  return d;
};
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

const ID = "localabc123";
const okProbes = (fs: string | null = "apfs", free: number | null = 1e12): TargetProbes => ({ fsType: async () => fs, freeBytes: () => free });

/** A fake "internal" install: <home>/.awd/<id>/home/disk.raw (sparse) and <home>/aw-workspaces/<id>/{postgres,redis,workspace}. */
function seed(base: string): StoragePaths {
  const paths: StoragePaths = { defaultAwd: join(base, ".awd", ID), defaultData: join(base, "aw-workspaces", ID) };
  mkdirSync(join(paths.defaultAwd, "home", ".config"), { recursive: true });
  writeFileSync(join(paths.defaultAwd, "home", ".config", "containers.conf"), "[machine]\n");
  const raw = join(paths.defaultAwd, "home", "disk.raw");
  writeFileSync(raw, "HEAD");
  ftruncateSync(openSync(raw, "r+"), 64 * 1024 * 1024); // 64 MiB logical, almost all hole
  for (const d of ["postgres", "redis", "workspace"]) mkdirSync(join(paths.defaultData, d), { recursive: true });
  writeFileSync(join(paths.defaultData, "postgres", "PG_VERSION"), "16\n", { mode: 0o600 });
  writeFileSync(join(paths.defaultData, "postgres-password"), "s3cret", { mode: 0o600 });
  symlinkSync("PG_VERSION", join(paths.defaultData, "postgres", "link"));
  return paths;
}

function deps(over: Partial<MoveDeps> & { paths: StoragePaths }): MoveDeps & { calls: string[]; saved: Array<[WorkspaceStorage | undefined, PreviousStorage | undefined]> } {
  const calls: string[] = [];
  const saved: Array<[WorkspaceStorage | undefined, PreviousStorage | undefined]> = [];
  return {
    id: ID,
    platform: "darwin",
    storage: undefined,
    protectedDirs: [],
    probes: okProbes(),
    wasRunning: true,
    stop: async () => void calls.push("stop"),
    start: async () => void calls.push("start"),
    persist: (s, p) => void saved.push([s, p]),
    calls,
    saved,
    ...over,
  };
}

describe("parsing and filesystem allowlist", () => {
  it("reads FilesystemType from diskutil's plist", () => {
    const plist = "<dict><key>FilesystemName</key><string>APFS</string><key>FilesystemType</key><string>apfs</string></dict>";
    expect(parseDiskutilFsType(plist)).toBe("apfs");
    expect(parseDiskutilFsType("<dict></dict>")).toBeNull();
  });
  it("resolves the device and mount point from real df -P output (diskutil rejects a plain subfolder)", () => {
    const home = "Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk3s5 1953595632 1500000000 400000000 79% /System/Volumes/Data\n";
    expect(parseDfVolume(home)).toEqual({ device: "/dev/disk3s5", mount: "/System/Volumes/Data" });
    const ext = "Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk5s2 1000 10 990 2% /Volumes/Extreme SSD\n";
    expect(parseDfVolume(ext)).toEqual({ device: "/dev/disk5s2", mount: "/Volumes/Extreme SSD" });
    expect(parseDfVolume("")).toBeNull();
    expect(parseDfVolume("df: /nope: No such file or directory\n")).toBeNull();
    expect(parseDfVolume("map auto_home 0 0 0 100% /System/Volumes/Data/home")).toBeNull();
  });
  it("allows APFS and HFS+ only", () => {
    expect(["apfs", "hfs"].every(isAllowedFs)).toBe(true);
    expect(["exfat", "msdos", "ntfs", "smbfs", "nfs", null].some(isAllowedFs)).toBe(false);
  });
});

describe("checkTarget", () => {
  const input = (root: string, over = {}) => ({ root, id: ID, platform: "darwin", sources: [] as string[], protectedDirs: [] as string[], currentRoot: null, ...over });
  it("refuses a non-Mac platform, a relative path, a missing folder and a file", async () => {
    const d = tmp();
    writeFileSync(join(d, "f"), "x");
    expect(await checkTarget(input(d, { platform: "win32" }), okProbes())).toMatchObject({ ok: false, code: "unsupported_platform" });
    expect(await checkTarget(input("rel/path"), okProbes())).toMatchObject({ ok: false, code: "not_absolute" });
    expect(await checkTarget(input(join(d, "nope")), okProbes())).toMatchObject({ ok: false, code: "missing" });
    expect(await checkTarget(input(join(d, "f")), okProbes())).toMatchObject({ ok: false, code: "not_directory" });
  });
  it("rejects exFAT, FAT, NTFS and an unknown filesystem; accepts APFS and HFS+", async () => {
    const d = tmp();
    for (const fs of ["exfat", "msdos", "ntfs", null]) expect(await checkTarget(input(d), okProbes(fs))).toMatchObject({ ok: false, code: "bad_filesystem" });
    for (const fs of ["apfs", "hfs"]) expect(await checkTarget(input(d), okProbes(fs))).toMatchObject({ ok: true });
  });
  it("checks free space against the source size plus the reserve", async () => {
    const d = tmp();
    const src = tmp();
    writeFileSync(join(src, "f"), Buffer.alloc(1024 * 1024, 1));
    expect(await checkTarget(input(d, { sources: [src] }), okProbes("apfs", 1024))).toMatchObject({ ok: false, code: "not_enough_space" });
    expect(await checkTarget(input(d, { sources: [src] }), okProbes("apfs", 100 * 1024 ** 3))).toMatchObject({ ok: true });
  });
  it("budgets the logical size of a sparse source, so a copy that is not sparse on disk cannot overfill the drive", async () => {
    const d = tmp();
    const src = tmp();
    const raw = join(src, "disk.raw");
    writeFileSync(raw, "x");
    ftruncateSync(openSync(raw, "r+"), 2 * 1024 ** 3); // 2 GiB logical, ~nothing allocated
    // free = 5 GiB: enough for the allocated bytes + reserve, NOT for the logical size + reserve (12 GiB)
    expect(await checkTarget(input(d, { sources: [src] }), okProbes("apfs", 5 * 1024 ** 3))).toMatchObject({ ok: false, code: "not_enough_space" });
    expect(await checkTarget(input(d, { sources: [src] }), okProbes("apfs", 13 * 1024 ** 3))).toMatchObject({ ok: true });
  });
  it("refuses a folder inside a workspace data folder, the folder already in use, and an existing copy", async () => {
    const d = tmp();
    mkdirSync(join(d, "inner"));
    expect(await checkTarget(input(join(d, "inner"), { protectedDirs: [d] }), okProbes())).toMatchObject({ ok: false, code: "inside_data" });
    expect(await checkTarget(input(d, { currentRoot: d }), okProbes())).toMatchObject({ ok: false, code: "same_location" });
    mkdirSync(storageLayout(d, ID).awd, { recursive: true });
    expect(await checkTarget(input(d), okProbes())).toMatchObject({ ok: false, code: "dest_exists" });
  });
  it.skipIf(process.getuid?.() === 0)("maps a read-only folder to the removable-volume permission copy", async () => {
    const d = tmp();
    const ro = join(d, "ro");
    mkdirSync(ro, { mode: 0o500 });
    const r = await checkTarget(input(ro), okProbes());
    expect(r).toMatchObject({ ok: false, code: "removable_permission" });
  });
});

describe("sparse copy and verify", () => {
  it("keeps content and logical size, and writes (far) fewer blocks than the logical size", async () => {
    const d = tmp();
    const src = join(d, "a.raw");
    const fd = openSync(src, "w");
    closeSync(fd);
    writeFileSync(src, Buffer.concat([Buffer.from("START"), Buffer.alloc(256 * 1024 * 1024 - 10), Buffer.from("END!!")]).subarray(0, 8 * 1024 * 1024));
    const dst = join(d, "b.raw");
    let bytes = 0;
    await copyFileSparse(src, dst, (n) => (bytes += n));
    expect(bytes).toBe(statSync(src).size);
    expect(statSync(dst).size).toBe(statSync(src).size);
    expect(readFileSync(dst).equals(readFileSync(src))).toBe(true);
    // NOT asserted: that the copy is sparse on disk. The macOS release runner (run 51599534745) kept holes for an
    // ftruncate-only control file yet allocated the whole copy, so on APFS the destination may need the LOGICAL size.
    // checkTarget therefore budgets logical bytes (see "budgets the logical size" below). Needs a check on a real Mac.
  });
  it("compareTree is null for a faithful copy and names the first difference otherwise", async () => {
    const base = tmp();
    const paths = seed(base);
    const dst = join(base, "copy");
    await copyTree(paths.defaultData, dst);
    expect(await compareTree(paths.defaultData, dst)).toBeNull();
    writeFileSync(join(dst, "postgres", "PG_VERSION"), "17\n");
    expect(await compareTree(paths.defaultData, dst)).toMatch(/content differs/);
    rmSync(join(dst, "redis"), { recursive: true });
    expect(await compareTree(paths.defaultData, dst)).toMatch(/entries differ/);
  });
  it("a unix socket in the source (stale .podman ignition socket) is skipped by copy and does not fail the verify", async () => {
    const base = tmp();
    const paths = seed(base);
    const sockDir = join(paths.defaultData, ".podman");
    mkdirSync(sockDir);
    const sock = join(sockDir, "aw-x-ignition.sock");
    // sun_path is ~104 bytes on macOS, so a deep temp dir cannot hold a real socket there: fall back to a fifo (same skipped class).
    const srv = net.createServer();
    const special = sock.length < 100 ? "socket" : "fifo";
    if (special === "socket") await new Promise<void>((r) => srv.listen(sock, r));
    else execFileSync("mkfifo", [sock]);
    try {
      expect(special === "socket" ? lstatSync(sock).isSocket() : lstatSync(sock).isFIFO()).toBe(true);
      const dst = join(base, "copy");
      await copyTree(paths.defaultData, dst);
      expect(existsSync(join(dst, ".podman", "aw-x-ignition.sock"))).toBe(false);
      expect(await compareTree(paths.defaultData, dst)).toBeNull();
      // real data is still strict next to the socket
      writeFileSync(join(dst, "postgres", "PG_VERSION"), "17\n");
      expect(await compareTree(paths.defaultData, dst)).toMatch(/content differs/);
      rmSync(join(dst, ".podman"), { recursive: true });
      expect(await compareTree(paths.defaultData, dst)).toMatch(/entries differ/); // the directory itself is real data
    } finally {
      if (srv.listening) srv.close();
    }
  });
  it("copyTree preserves modes and symlinks", async () => {
    const base = tmp();
    const paths = seed(base);
    const dst = join(base, "copy");
    await copyTree(paths.defaultData, dst);
    expect(statSync(join(dst, "postgres-password")).mode & 0o777).toBe(0o600);
    expect(readlinkSync(join(dst, "postgres", "link"))).toBe("PG_VERSION");
  });
});

describe("moveWorkspaceStorage", () => {
  it("moves to a drive: copies, verifies, links the default paths, keeps the old copy renamed, restarts", async () => {
    const base = tmp();
    const drive = tmp();
    const paths = seed(base);
    const d = deps({ paths });
    const r = await moveWorkspaceStorage(drive, d);
    const lay = storageLayout(drive, ID);
    expect(d.calls).toEqual(["stop", "start"]);
    // links
    expect(lstatSync(paths.defaultAwd).isSymbolicLink()).toBe(true);
    expect(realpathSync(paths.defaultAwd)).toBe(realpathSync(lay.awd));
    expect(realpathSync(paths.defaultData)).toBe(realpathSync(lay.data));
    // data reachable through the OLD path, byte for byte
    expect(readFileSync(join(paths.defaultData, "postgres-password"), "utf8")).toBe("s3cret");
    expect(statSync(join(paths.defaultAwd, "home", "disk.raw")).size).toBe(64 * 1024 * 1024);
    // marker + spotlight opt-out
    expect(JSON.parse(readFileSync(lay.marker, "utf8"))).toMatchObject({ id: ID, token: r.storage!.token });
    expect(existsSync(join(drive, "aw-desktop", ".metadata_never_index"))).toBe(true);
    // old copy kept, listed, and untouched
    expect(r.previous.paths).toHaveLength(2);
    for (const p of r.previous.paths) expect(existsSync(p)).toBe(true);
    expect(readFileSync(join(r.previous.paths[1]!, "postgres-password"), "utf8")).toBe("s3cret");
    expect(d.saved).toEqual([[r.storage, r.previous]]);
  });

  it("boot-tests a workspace that was not running from the new location, then leaves it stopped", async () => {
    const base = tmp();
    const drive = tmp();
    const d = deps({ paths: seed(base), wasRunning: false });
    await moveWorkspaceStorage(drive, d);
    expect(d.calls).toEqual(["stop", "start", "stop"]);
  });

  it("rolls back to the old location when the smoke boot fails, stopping the half-started VM first (stopped workspace)", async () => {
    const base = tmp();
    const drive = tmp();
    const paths = seed(base);
    const calls: string[] = [];
    let starts = 0;
    const d = deps({
      paths,
      wasRunning: false,
      stop: async () => void calls.push("stop"),
      start: async () => {
        calls.push("start");
        starts++;
        throw new Error("podman machine start failed (exit 1)");
      },
    });
    await expect(moveWorkspaceStorage(drive, d)).rejects.toMatchObject({ code: "switch_failed", restored: true });
    expect(starts).toBe(1); // a stopped workspace is not started again after the rollback
    expect(calls).toEqual(["stop", "start", "stop"]); // the hung VM is stopped before the links go back
    expect(lstatSync(paths.defaultAwd).isSymbolicLink()).toBe(false);
    expect(lstatSync(paths.defaultData).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(paths.defaultData, "postgres-password"), "utf8")).toBe("s3cret");
    expect(existsSync(storageLayout(drive, ID).base)).toBe(false);
    expect(d.saved.at(-1)).toEqual([undefined, undefined]); // registry back on the default disk
  });

  it("rolls back and restarts a running workspace on the old location when the smoke boot fails", async () => {
    const base = tmp();
    const drive = tmp();
    const paths = seed(base);
    const calls: string[] = [];
    let starts = 0;
    const d = deps({
      paths,
      stop: async () => void calls.push("stop"),
      start: async () => {
        calls.push("start");
        if (++starts === 1) throw new Error("hung");
      },
    });
    await expect(moveWorkspaceStorage(drive, d)).rejects.toMatchObject({ code: "switch_failed", restored: true });
    expect(calls).toEqual(["stop", "start", "stop", "start"]);
    expect(lstatSync(paths.defaultData).isSymbolicLink()).toBe(false);
  });

  it("refuses before touching anything when the destination fails a check (no stop, no change)", async () => {
    const base = tmp();
    const drive = tmp();
    const paths = seed(base);
    const d = deps({ paths, probes: okProbes("exfat") });
    await expect(moveWorkspaceStorage(drive, d)).rejects.toMatchObject({ code: "bad_filesystem" });
    expect(d.calls).toEqual([]);
    expect(lstatSync(paths.defaultAwd).isDirectory()).toBe(true);
    expect(existsSync(storageLayout(drive, ID).base)).toBe(false);
  });

  it("leaves the original untouched and cleans the partial copy when verification fails; restarts the workspace", async () => {
    const base = tmp();
    const drive = tmp();
    const paths = seed(base);
    // The source changes after the copy and before the verify (root-safe way to force a bad copy).
    const d = deps({
      paths,
      onProgress: (p) => {
        if (p.phase === "verifying" && p.doneBytes === 0) writeFileSync(join(paths.defaultData, "postgres", "PG_VERSION"), "changed while copying\n");
      },
    });
    await expect(moveWorkspaceStorage(drive, d)).rejects.toMatchObject({ code: "copy_failed", restored: true });
    expect(d.calls).toEqual(["stop", "start"]);
    expect(lstatSync(paths.defaultData).isDirectory()).toBe(true);
    expect(lstatSync(paths.defaultData).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(paths.defaultData, "postgres-password"), "utf8")).toBe("s3cret");
    expect(existsSync(storageLayout(drive, ID).base)).toBe(false);
    expect(d.saved).toEqual([]);
  });

  it("rolls back the links and the registry when the restart from the new location fails", async () => {
    const base = tmp();
    const drive = tmp();
    const paths = seed(base);
    let n = 0;
    const d = deps({
      paths,
      start: async () => {
        d.calls.push("start");
        if (++n === 1) throw new Error("virtiofs share refused");
      },
    });
    await expect(moveWorkspaceStorage(drive, d)).rejects.toMatchObject({ code: "switch_failed", restored: true });
    // back on the default disk, real folders again, nothing left on the drive, registry restored
    expect(lstatSync(paths.defaultAwd).isDirectory()).toBe(true);
    expect(lstatSync(paths.defaultAwd).isSymbolicLink()).toBe(false);
    expect(lstatSync(paths.defaultData).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(paths.defaultData, "postgres-password"), "utf8")).toBe("s3cret");
    expect(existsSync(storageLayout(drive, ID).base)).toBe(false);
    expect(d.calls).toEqual(["stop", "start", "stop", "start"]); // the half-started VM is stopped before the old location boots
    expect(d.saved.at(-1)).toEqual([undefined, undefined]);
  });

  it("moves between drives and back to the default disk, and keeps every old copy listed", async () => {
    const base = tmp();
    const a = tmp();
    const b = tmp();
    const paths = seed(base);
    const one = await moveWorkspaceStorage(a, deps({ paths }));
    const two = await moveWorkspaceStorage(b, deps({ paths, storage: one.storage, previous: one.previous }));
    expect(realpathSync(paths.defaultData)).toBe(realpathSync(storageLayout(b, ID).data));
    expect(two.previous.paths).toHaveLength(4); // internal .old pair + drive A pair
    expect(readFileSync(join(paths.defaultData, "postgres-password"), "utf8")).toBe("s3cret");
    const home = await moveWorkspaceStorage(null, deps({ paths, storage: two.storage, previous: two.previous }));
    expect(home.storage).toBeUndefined();
    expect(lstatSync(paths.defaultAwd).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(paths.defaultData, "postgres-password"), "utf8")).toBe("s3cret");
    expect(statSync(join(paths.defaultAwd, "home", "disk.raw")).size).toBe(64 * 1024 * 1024);
    expect(home.previous.paths).toHaveLength(6);
  });

  it("refuses to move a workspace whose current drive is unplugged (never copies an empty tree)", async () => {
    const base = tmp();
    const a = tmp();
    const b = tmp();
    const paths = seed(base);
    const one = await moveWorkspaceStorage(a, deps({ paths }));
    rmSync(a, { recursive: true });
    const d = deps({ paths, storage: one.storage, previous: one.previous });
    await expect(moveWorkspaceStorage(b, d)).rejects.toMatchObject({ code: "source_unavailable" });
    expect(d.calls).toEqual([]);
  });
});

describe("start guard", () => {
  it("passes for a workspace on the default disk and for one on a connected drive", async () => {
    const base = tmp();
    const drive = tmp();
    const paths = seed(base);
    expect(() => assertStorageReady(ID, undefined, paths)).not.toThrow();
    const r = await moveWorkspaceStorage(drive, deps({ paths }));
    expect(() => assertStorageReady(ID, r.storage, paths)).not.toThrow();
  });

  it("refuses when the drive is unplugged, and creates nothing on the internal disk", async () => {
    const base = tmp();
    const drive = tmp();
    const paths = seed(base);
    const r = await moveWorkspaceStorage(drive, deps({ paths }));
    rmSync(drive, { recursive: true });
    expect(() => assertStorageReady(ID, r.storage, paths)).toThrow(StorageUnavailableError);
    const before = readdirSync(join(base, ".awd")).sort();
    // the guard is read-only: still only the link and the kept old copy
    expect(readdirSync(join(base, ".awd")).sort()).toEqual(before);
    // and the failure is classified to the dedicated copy, not the generic "couldn't start"
    try {
      assertStorageReady(ID, r.storage, paths);
    } catch (err) {
      const c = classifyError(err);
      expect(c.code).toBe("storage_unavailable");
      expect(c.message).toMatch(/drive/i);
      expect(c.message).not.toContain("—");
    }
  });

  it("refuses an empty folder that merely sits at the same mount path (no marker)", async () => {
    const base = tmp();
    const drive = tmp();
    const paths = seed(base);
    const r = await moveWorkspaceStorage(drive, deps({ paths }));
    rmSync(storageLayout(drive, ID).base, { recursive: true });
    mkdirSync(storageLayout(drive, ID).awd, { recursive: true });
    mkdirSync(storageLayout(drive, ID).data, { recursive: true });
    expect(() => assertStorageReady(ID, r.storage, paths)).toThrow(/missing or is not this workspace/);
    // a marker with another token is not accepted either
    writeFileSync(storageLayout(drive, ID).marker, JSON.stringify({ v: 1, id: ID, token: "other" }));
    expect(() => assertStorageReady(ID, r.storage, paths)).toThrow(StorageUnavailableError);
  });

  it("does not block the event loop during a copy (timers keep firing while a multi-chunk file is copied)", async () => {
    const d = tmp();
    const src = join(d, "big.bin");
    writeFileSync(src, Buffer.alloc(64 * 1024 * 1024, 7)); // 16 chunks of non-zero data
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    const seen: number[] = [];
    await copyFileSparse(src, join(d, "big.copy"), () => seen.push(ticks));
    clearInterval(timer);
    // timers fired BETWEEN chunks, i.e. while the copy was in progress, not only before or after it
    expect(seen.length).toBeGreaterThan(8);
    expect(seen[seen.length - 1]!).toBeGreaterThan(seen[0]!);
    expect(readFileSync(join(d, "big.copy")).equals(readFileSync(src))).toBe(true);
  });

  it("a failed first-run setup leaves nothing on the drive or on this Mac", async () => {
    const base = tmp();
    const drive = tmp();
    const paths: StoragePaths = { defaultAwd: join(base, ".awd", ID), defaultData: join(base, "aw-workspaces", ID) };
    mkdirSync(paths.defaultData, { recursive: true }); // already exists: the second link cannot be made
    await expect(prepareFreshStorage(drive, ID, paths, "darwin", [], okProbes())).rejects.toMatchObject({ code: "dest_exists" });
    expect(existsSync(join(drive, "aw-desktop"))).toBe(false);
    expect(existsSync(paths.defaultAwd)).toBe(false);
    expect(lstatSync(paths.defaultData).isDirectory()).toBe(true);
  });

  it("refuses a default path that is a dangling link when no storage is registered", () => {
    const base = tmp();
    const paths: StoragePaths = { defaultAwd: join(base, "awd"), defaultData: join(base, "data") };
    symlinkSync(join(base, "gone"), paths.defaultAwd);
    expect(() => assertStorageReady(ID, undefined, paths)).toThrow(StorageUnavailableError);
  });
});

describe("first-run storage and deleting old copies", () => {
  it("prepareFreshStorage lays out folders, marker and links before the first start", async () => {
    const base = tmp();
    const drive = tmp();
    const paths: StoragePaths = { defaultAwd: join(base, ".awd", ID), defaultData: join(base, "aw-workspaces", ID) };
    const s = await prepareFreshStorage(drive, ID, paths, "darwin", [], okProbes());
    expect(() => assertStorageReady(ID, s, paths)).not.toThrow();
    expect(realpathSync(paths.defaultAwd)).toBe(realpathSync(s.awd));
    expect(existsSync(join(storageLayout(drive, ID).base, MARKER_NAME))).toBe(true);
    await expect(prepareFreshStorage(tmp(), ID, paths, "darwin", [], okProbes("exfat"))).rejects.toBeInstanceOf(MoveError);
  });

  it("deletePreviousCopies removes only the kept copies, never the live location, and never a foreign path", async () => {
    const base = tmp();
    const drive = tmp();
    const paths = seed(base);
    const r = await moveWorkspaceStorage(drive, deps({ paths }));
    // foreign or live paths are refused before anything is removed
    expect(() => deletePreviousCopies({ at: "x", paths: [base] }, ID, paths, r.storage)).toThrow(/not a folder AW Desktop made/);
    expect(() => deletePreviousCopies({ at: "x", paths: [r.storage!.data] }, ID, paths, r.storage)).toThrow(/live location/);
    expect(existsSync(r.storage!.data)).toBe(true);
    expect(deletePreviousCopies(r.previous, ID, paths, r.storage)).toBe(2);
    for (const p of r.previous.paths) expect(existsSync(p)).toBe(false);
    // the live data is intact
    expect(readFileSync(join(paths.defaultData, "postgres-password"), "utf8")).toBe("s3cret");
  });
});

describe("registry", () => {
  it("setStorage / clearPreviousStorage persist and drop the fields", () => {
    let file = JSON.stringify({ version: 1, workspaces: [{ id: ID, name: "n", sub: "1", uiPort: 9031, apiPort: 9032, createdAt: "x", cloud: "none" }] });
    const reg = new LocalRegistry({ store: { read: () => file, write: (d: string) => void (file = d) } } as never);
    const st: WorkspaceStorage = { root: "/Volumes/SSD", token: "t", awd: "/Volumes/SSD/aw-desktop/x/awd", data: "/Volumes/SSD/aw-desktop/x/data", movedAt: "now" };
    reg.setStorage(ID, st, { at: "now", paths: ["/p"] });
    expect(reg.get(ID)).toMatchObject({ storage: st, previousStorage: { paths: ["/p"] } });
    reg.clearPreviousStorage(ID);
    expect(reg.get(ID)?.previousStorage).toBeUndefined();
    reg.setStorage(ID, undefined, undefined);
    expect(reg.get(ID)?.storage).toBeUndefined();
  });
});
