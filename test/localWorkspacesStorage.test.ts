import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("electron", () => ({ app: { getPath: () => "/tmp/aw-test-userdata" } }));

import { LocalWorkspaces, hostProbes } from "../src/main/localWorkspaces";
import { LocalRegistry, fileStore } from "../src/main/localRegistry";
import { LocalRuntime } from "../src/main/localRuntime";
import { storageLayout } from "../src/main/storage";
import { hostDiskutil, hostHdiutil } from "../src/main/diskImage";

// Throwaway roots only: nothing here touches ~/.awd or ~/aw-workspaces.
const dirs: string[] = [];
const mk = (p: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), p)));
  dirs.push(d);
  return d;
};
const realPlatform = process.platform;
beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  vi.spyOn(hostProbes, "fsType").mockResolvedValue("apfs");
  vi.spyOn(hostProbes, "freeBytes").mockReturnValue(1e12);
});
afterEach(() => {
  Object.defineProperty(process, "platform", { value: realPlatform });
  vi.restoreAllMocks();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function setup() {
  const root = mk("s1-lw-");
  const cfg = { podmanPath: "/p", homesRoot: join(root, ".awd"), dataRoot: join(root, "aw-workspaces"), tmpRoot: join(root, "t"), path: "/bin" };
  const calls: string[] = [];
  const runtime = new LocalRuntime(cfg, { run: async (c, args, o) => (c === "/bin/ps" || calls.push(`${o.env["HOME"]}|${args.join(" ")}`), { code: 0, stdout: "", stderr: "" }) });
  const lw = new LocalWorkspaces(() => null, async () => undefined);
  let n = 0;
  const registry = new LocalRegistry({ store: fileStore(join(root, "reg.json")), isPortFree: async () => true, newId: () => `local${++n}` });
  Object.assign(lw, { registry, runtime });
  const a = await registry.create("s", "local-mini");
  const b = await registry.create("s", "other");
  for (const w of [a, b]) {
    runtime.prepare(w.id);
    writeFileSync(join(cfg.dataRoot, w.id, "postgres", "PG_VERSION"), `pg-${w.id}`);
  }
  return { root, cfg, calls, lw, registry, runtime, a, b };
}

describe("LocalWorkspaces storage (per workspace)", () => {
  it("moves ONE workspace: stops only its engine, repoints it, leaves the other one on the default disk", async () => {
    const { cfg, calls, lw, registry, a, b } = await setup();
    const drive = mk("s1-drive-");
    (lw as unknown as { running: Set<string> }).running.add(a.id);
    // The restart is not under test here (it needs a real engine): treat it as stopped-after so only the move runs.
    const phases: string[] = [];
    const startSpy = vi.spyOn(lw, "start").mockResolvedValue(registry.get(a.id)!);
    const st = await lw.moveStorage(a.id, drive, "key", (p) => phases.push(p.phase));
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(phases).toEqual(expect.arrayContaining(["checking", "stopping", "copying", "verifying", "switching", "starting"]));
    // only A's HOME ever saw an engine call
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.startsWith(join(cfg.homesRoot, a.id)))).toBe(true);
    // A is on the drive, through the unchanged default paths
    expect(st?.root).toBe(drive);
    expect(registry.get(a.id)?.storage?.token).toBe(st?.token);
    expect(lstatSync(join(cfg.dataRoot, a.id)).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(cfg.dataRoot, a.id, "postgres", "PG_VERSION"), "utf8")).toBe(`pg-${a.id}`);
    expect(existsSync(storageLayout(drive, a.id).marker)).toBe(true);
    // B untouched
    expect(registry.get(b.id)?.storage).toBeUndefined();
    expect(lstatSync(join(cfg.dataRoot, b.id)).isSymbolicLink()).toBe(false);
    expect(existsSync(storageLayout(drive, b.id).base)).toBe(false);
    // the old copy is kept and listed until explicitly deleted
    const prev = registry.get(a.id)!.previousStorage!;
    expect(prev.paths).toHaveLength(2);
    expect(prev.paths.every(existsSync)).toBe(true);
    expect(lw.storageInfo(a.id)).toMatchObject({ location: "external", root: drive, available: true });
    expect(lw.deletePreviousStorage(a.id)).toBe(2);
    expect(prev.paths.some(existsSync)).toBe(false);
    expect(registry.get(a.id)?.previousStorage).toBeUndefined();
    expect(readFileSync(join(cfg.dataRoot, a.id, "postgres", "PG_VERSION"), "utf8")).toBe(`pg-${a.id}`);
  });

  it("refuses to start when the drive is unplugged, before any engine call and without creating anything on this Mac", async () => {
    const { cfg, calls, lw, registry, a } = await setup();
    const drive = mk("s1-drive-");
    vi.spyOn(lw, "start").mockResolvedValueOnce({} as never); // the smoke boot needs a real engine; stubbed here
    await lw.moveStorage(a.id, drive, "key", () => undefined);
    calls.length = 0;
    rmSync(drive, { recursive: true, force: true });
    await expect(lw.start(a.id, "key", () => undefined)).rejects.toThrow(/storage_unavailable/);
    expect(calls).toEqual([]);
    expect(lw.storageInfo(a.id)).toMatchObject({ available: false });
    // the internal side holds only the link and the kept old copy, no fresh empty install
    expect(lstatSync(join(cfg.dataRoot, a.id)).isSymbolicLink()).toBe(true);
    expect(existsSync(join(cfg.dataRoot, a.id))).toBe(false);
    expect(registry.get(a.id)?.storage).toBeDefined();
  });

  it("destroy removes the workspace's data on the drive and the kept copies, but not another workspace's", async () => {
    const { lw, registry, a, b } = await setup();
    const drive = mk("s1-drive-");
    vi.spyOn(lw, "start").mockResolvedValueOnce({} as never); // the smoke boot needs a real engine; stubbed here
    await lw.moveStorage(a.id, drive, "key", () => undefined);
    vi.spyOn(lw, "start").mockResolvedValueOnce({} as never); // the smoke boot needs a real engine; stubbed here
    await lw.moveStorage(b.id, drive, "key", () => undefined);
    const keptA = registry.get(a.id)!.previousStorage!.paths;
    await lw.destroy(a.id);
    expect(existsSync(storageLayout(drive, a.id).base)).toBe(false);
    expect(keptA.some(existsSync)).toBe(false);
    expect(existsSync(storageLayout(drive, b.id).awd)).toBe(true);
    expect(registry.get(b.id)?.storage).toBeDefined();
  });

  it("checkStorageTarget works for a workspace that does not exist yet (first-run)", async () => {
    const { lw } = await setup();
    const drive = mk("s1-drive-");
    expect(await lw.checkStorageTarget(null, drive)).toMatchObject({ ok: true });
    vi.spyOn(hostProbes, "fsType").mockResolvedValue("exfat");
    expect(await lw.checkStorageTarget(null, drive)).toMatchObject({ ok: false, code: "bad_filesystem" });
  });
});

describe("LocalWorkspaces on an APFS disk image (card 4425bf3b; hdiutil mocked, throwaway dirs)", () => {
  const infoFor = (img: string, mp: string | null) =>
    `<plist version="1.0"><dict><key>images</key><array>${img ? `<dict><key>image-path</key><string>${img}</string><key>system-entities</key><array>${mp ? `<dict><key>mount-point</key><string>${mp}</string></dict>` : ""}</array></dict>` : ""}</array></dict></plist>`;

  it("a move onto a mounted image records the image, and the start guard remounts it after an eject", async () => {
    const { calls, lw, registry, a } = await setup();
    const hostDrive = mk("img-host-");
    const mount = mk("img-mount-"); // stands in for /Volumes/AW Disk
    const imagePath = join(hostDrive, "aw-disk.sparseimage");
    writeFileSync(imagePath, "x");
    let attached = true;
    const hd: string[][] = [];
    vi.spyOn(hostHdiutil, "run").mockImplementation(async (args) => {
      hd.push(args);
      if (args[0] === "info") return { code: 0, stdout: infoFor(attached ? imagePath : "", attached ? mount : null), stderr: "" };
      if (args[0] === "attach") {
        attached = true;
        return { code: 0, stdout: `<plist version="1.0"><dict><key>system-entities</key><array><dict><key>mount-point</key><string>${mount}</string></dict></array></dict></plist>`, stderr: "" };
      }
      if (args[0] === "detach") {
        attached = false;
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    });
    vi.spyOn(lw, "start").mockResolvedValueOnce({} as never); // the smoke boot needs a real engine; stubbed here
    const st = await lw.moveStorage(a.id, mount, "key", () => undefined);
    expect(st?.image).toEqual({ path: imagePath, mountPoint: mount });
    expect(registry.get(a.id)?.storage?.image).toEqual({ path: imagePath, mountPoint: mount });
    expect(lw.storageInfo(a.id)).toMatchObject({ available: true, image: { path: imagePath, mounted: true } });
    expect(lw.workspacesOnImage(a.id)).toEqual([a.id]);

    // Eject: the (not running) workspace is stopped, the image detached, the guard now names the image.
    expect(await lw.ejectStorageImage(a.id)).toEqual({ ok: true });
    expect(hd.some((c) => c[0] === "detach" && c[1] === mount)).toBe(true);
    // simulate macOS removing the mount folder on detach
    const markerDir = storageLayout(mount, a.id).base;
    const saved = mount + ".away";
    require("node:fs").renameSync(mount, saved);
    expect(lw.storageInfo(a.id)).toMatchObject({ available: false, reason: expect.stringMatching(/AW disk image is not mounted/), image: { mounted: false } });
    // Starting remounts first (attach is called), then the normal guard passes. The engine start itself is not under test.
    require("node:fs").renameSync(saved, mount);
    calls.length = 0;
    attached = false;
    hd.length = 0;
    await lw.ensureStorageImage(registry.get(a.id)!.storage);
    expect(hd.map((c) => c[0])).toEqual(["info", "attach"]);
    expect(existsSync(markerDir)).toBe(true);
  });

  it("rename: a failure while updating a workspace puts its links, the registry and the volume name back", async () => {
    const { lw, registry, cfg, a } = await setup();
    const hostDrive = mk("img-host-");
    const mount = mk("img-mount-");
    const imagePath = join(hostDrive, "aw-disk.sparseimage");
    writeFileSync(imagePath, "x");
    vi.spyOn(hostHdiutil, "run").mockImplementation(async (args) => {
      if (args[0] === "info") return { code: 0, stdout: infoFor(imagePath, mount), stderr: "" };
      return { code: 1, stdout: "", stderr: "unexpected" };
    });
    vi.spyOn(lw, "start").mockResolvedValueOnce({} as never); // the smoke boot needs a real engine; stubbed here
    await lw.moveStorage(a.id, mount, "key", () => undefined);
    const before = registry.get(a.id)!.storage!;
    const linkBefore = require("node:fs").readlinkSync(join(cfg.dataRoot, a.id));
    const renames: string[][] = [];
    vi.spyOn(hostDiskutil, "run").mockImplementation(async (args) => (renames.push(args), { code: 0, stdout: "", stderr: "" }));
    const realSet = registry.setStorage.bind(registry);
    let calls = 0;
    vi.spyOn(registry, "setStorage").mockImplementation((...args) => {
      if (++calls === 1) throw Object.assign(new Error("boom"), { code: "EACCES" });
      return realSet(...args);
    });
    const r = await lw.renameStorageImage(a.id, "Renamed Zz");
    expect(r).toMatchObject({ ok: false, code: "rename_failed" });
    // both data links are back on the old mount, the registry still has the old paths, the volume was renamed back
    expect(require("node:fs").readlinkSync(join(cfg.dataRoot, a.id))).toBe(linkBefore);
    expect(require("node:fs").readlinkSync(join(cfg.homesRoot, a.id))).toBe(before.awd);
    expect(registry.get(a.id)!.storage).toEqual(before);
    expect(renames.map((c) => c[2])).toEqual(["Renamed Zz", require("node:path").basename(mount)]);
  });

  it("host drive unplugged: start is refused with storage_unavailable naming the drive, before any engine call", async () => {
    const { calls, lw, registry, a } = await setup();
    const hostDrive = mk("img-host-");
    const mount = mk("img-mount-");
    const imagePath = join(hostDrive, "aw-disk.sparseimage");
    writeFileSync(imagePath, "x");
    vi.spyOn(hostHdiutil, "run").mockImplementation(async (args) =>
      args[0] === "info" ? { code: 0, stdout: infoFor(imagePath, mount), stderr: "" } : { code: 0, stdout: "", stderr: "" });
    vi.spyOn(lw, "start").mockResolvedValueOnce({} as never); // the smoke boot needs a real engine; stubbed here
    await lw.moveStorage(a.id, mount, "key", () => undefined);
    // image detached and the host drive gone
    vi.spyOn(hostHdiutil, "run").mockImplementation(async (args) => ({ code: 0, stdout: args[0] === "info" ? infoFor("", null) : "", stderr: "" }));
    rmSync(hostDrive, { recursive: true, force: true });
    rmSync(mount, { recursive: true, force: true });
    calls.length = 0;
    await expect(lw.start(a.id, "key", () => undefined)).rejects.toThrow(/storage_unavailable: the drive that holds the AW disk image is not connected/);
    expect(calls).toEqual([]);
    expect(registry.get(a.id)?.storage?.image).toBeDefined();
  });

  it("a plain folder (no image behind it) records no image", async () => {
    const { lw, registry, a } = await setup();
    vi.spyOn(hostHdiutil, "run").mockResolvedValue({ code: 0, stdout: infoFor("", null), stderr: "" });
    const drive = mk("s1-drive-");
    vi.spyOn(lw, "start").mockResolvedValueOnce({} as never); // the smoke boot needs a real engine; stubbed here
    await lw.moveStorage(a.id, drive, "key", () => undefined);
    expect(registry.get(a.id)?.storage?.image).toBeUndefined();
    expect(lw.storageInfo(a.id).image).toBeNull();
  });
});
