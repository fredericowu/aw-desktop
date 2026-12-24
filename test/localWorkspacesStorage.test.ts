import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("electron", () => ({ app: { getPath: () => "/tmp/aw-test-userdata" } }));

import { LocalWorkspaces, hostProbes } from "../src/main/localWorkspaces";
import { LocalRegistry, fileStore } from "../src/main/localRegistry";
import { LocalRuntime } from "../src/main/localRuntime";
import { storageLayout } from "../src/main/storage";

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
  const runtime = new LocalRuntime(cfg, { run: async (_c, args, o) => (calls.push(`${o.env["HOME"]}|${args.join(" ")}`), { code: 0, stdout: "", stderr: "" }) });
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
    await lw.moveStorage(a.id, drive, "key", () => undefined);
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
