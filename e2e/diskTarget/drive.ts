// Real-machine run of the single "type a size" disk control: the REAL LocalRuntime + the REAL DiskGrower (wired as index.ts wires it)
// behind the REAL front-server bridge, driven over HTTP exactly as Settings > AW Desktop drives it. No electron, no login.
// Bundle: npx esbuild e2e/diskTarget/drive.ts --bundle --platform=node --format=esm --outfile=<out>/drive.mjs
// Usage:  node drive.mjs <throwaway-root> <apiPort> <uiPort> [grow=80] [shrink=60] [staticDir]
// Needs the bundled engine (AW_E2E_PODMAN or AW_E2E_APP). Use a SHORT root (unix socket path limit), e.g. /tmp/e2e-disk.
// NEVER point <throwaway-root> at ~/.awd or ~/aw-workspaces, and never run it while another AW Desktop instance is open on the host.
// Steps: create at 40, markers in each host bind; POST grow, poll like the UI, assert machine + guest size and markers;
// POST shrink without then with confirm, poll, assert; markers intact; delete the kept disk; destroy.
import { DiskGrower } from "../../src/main/diskGrow";
import { createFrontServer } from "../../src/main/frontServer";
import { DISK_GROW_HOST_RESERVE_BYTES, LocalRuntime, WORKSPACE_IMAGE, minDiskGiB, machineName, pinnedImage, podmanEnv, workspacePaths, type RuntimeConfig } from "../../src/main/localRuntime";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [root, api, ui, growArg, shrinkArg, staticArg] = process.argv.slice(2);
if (!root || !api || !ui) throw new Error("usage: drive.mjs <throwaway-root> <apiPort> <uiPort> [grow=80] [shrink=60] [staticDir]");
if (/\.awd|aw-workspaces\/?$/.test(root)) throw new Error("refusing to use a real AW Desktop directory");
const GROW = Number(growArg ?? 80);
const SHRINK = Number(shrinkArg ?? 60);
const podman = process.env.AW_E2E_PODMAN ?? join(process.env.AW_E2E_APP ?? "/Applications/AW Desktop.app", "Contents", "Resources", "engine", "bin", "podman");
const cfg: RuntimeConfig = {
  podmanPath: podman,
  homesRoot: join(root, "local-runtimes"),
  dataRoot: join(root, "aw-workspaces"),
  tmpRoot: "/tmp",
  path: `${dirname(podman)}:/usr/bin:/bin:/usr/sbin:/sbin`,
  arch: process.arch,
  machine: { diskGiB: 40 },
};
const rt = new LocalRuntime(cfg);
const id = "disktarget" + Math.floor(Math.random() * 1e6).toString(36).replace(/[^a-z0-9]/g, "a");
const ws = { id, name: id, sub: "e2e", uiPort: Number(ui), apiPort: Number(api), createdAt: new Date().toISOString(), cloud: "none" as const };
const p = workspacePaths(cfg, id);
const t0 = Date.now();
const log = (m: string) => console.log(`[${Math.round((Date.now() - t0) / 1000)}s] ${m}`);
const must = (cond: unknown, what: string) => { if (!cond) throw new Error(`ASSERT FAILED: ${what}`); log(`ok: ${what}`); };
const guestGiB = () => Number(execFileSync(podman, ["machine", "ssh", machineName(id), "df -B1 --output=size /var | tail -1"], { env: podmanEnv(cfg, id), encoding: "utf8" }).trim()) / 1024 ** 3;
const image = () => (pinnedImage(ws) === "" ? WORKSPACE_IMAGE : pinnedImage(ws));

// Same wiring as src/main/index.ts, with the registry/setup-slot/supervisor replaced by the minimum they do here.
let slot = false;
const grower = new DiskGrower(
  {
    plan: (i, g) => rt.planDiskGrow(i, g),
    track: (work) => work(),
    grow: (i, g) => rt.growDisk(i, g),
    shrink: {
      plan: (i, g) => rt.planDiskShrink(i, g),
      run: (i, g) => rt.shrinkDisk(i, g, image()),
      rollback: (i) => rt.rollbackShrink(i),
      commit: (i) => rt.commitShrink(i),
    },
    previous: { exists: (i) => rt.previousDisk(i) !== null, restore: (i) => rt.restorePreviousDisk(i), delete: (i) => rt.deletePreviousDisk(i) },
    shrinkState: (i) => rt.shrinkState(i),
    restart: async (i) => { try { await rt.start(ws, { onStep: (s) => log("step " + s) }); return true; } catch (e) { log("restart failed: " + String(e)); return false; } },
    read: async (i, light) => {
      const currentGiB = await rt.currentDiskGiB(i).catch(() => null);
      let usedBytes: number | null = null;
      let fsBytes: number | null = null;
      let minGiB: number | null = null;
      try {
        if (light) throw new Error("not needed");
        const disk = await rt.engineDisk(i);
        usedBytes = disk?.usedBytes ?? null;
        fsBytes = disk?.sizeBytes ?? null;
        if (usedBytes !== null) minGiB = minDiskGiB(usedBytes, rt.engineFloor(i).bytes);
      } catch { usedBytes = null; fsBytes = null; }
      return { currentGiB, hostFreeBytes: rt.hostFreeFor(i), usedBytes, fsBytes, minGiB };
    },
    supported: () => rt.canGrowDisk(),
    claim: () => (slot ? false : (slot = true)),
    release: () => { slot = false; },
  },
  DISK_GROW_HOST_RESERVE_BYTES,
);
const front = createFrontServer({
  uiPort: Number(ui),
  apiPort: Number(api),
  staticDir: staticArg ?? join(root, "static"),
  desktop: {
    about: async () => ({}),
    requestUpgrade: () => ({ status: 409, body: {} }),
    diskInfo: async () => ({ ...(await grower.options(id)), status: grower.current(id) }),
    growDisk: (gib, opts) => grower.start(id, gib, opts),
    previousDisk: (a) => grower.startPrevious(id, a),
  },
});
const base = `http://127.0.0.1:${ui}`;
const get = async () => (await (await fetch(`${base}/desktop/v1/engine/disk`)).json()) as Record<string, any>;
const post = async (body: Record<string, unknown>) => {
  const r = await fetch(`${base}/desktop/v1/engine/disk`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ confirm: true, ...body }) });
  return { status: r.status, body: (await r.json()) as Record<string, any> };
};
/** Poll like the UI (every 3 s) until the status leaves "running". Logs every distinct (state, phase, current_gib) seen. */
async function settle(what: string): Promise<Record<string, any>> {
  let last = "";
  for (let i = 0; i < 400; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const d = await get().catch((e) => ({ error: String(e) }) as Record<string, any>);
    const key = JSON.stringify([d.status?.state, d.status?.phase, d.current_gib, d.error]);
    if (key !== last) { log(`${what}: ${key}`); last = key; }
    if (d.status && d.status.state !== "running") return d;
  }
  throw new Error(`${what}: still running after 20 minutes`);
}

const binds: Record<string, string> = { workspace: p.workspace, home: p.homeData, postgres: p.postgres, redis: p.redis };
const markers: Record<string, string> = {};
const intact = (when: string) => { for (const [f, v] of Object.entries(markers)) must(readFileSync(f, "utf8") === v, `marker intact ${when}: ${f}`); };
mkdirSync(join(root, "static"), { recursive: true });
try {
  await front.listen();
  await rt.start(ws, { onStep: (s) => log("step " + s) });
  must((await rt.currentDiskGiB(id)) === 40, "machine created at 40 GiB");
  for (const [k, dir] of Object.entries(binds)) {
    mkdirSync(dir, { recursive: true });
    const f = join(dir, "disk-marker.txt");
    markers[f] = `marker-${k}-${Math.random()}`;
    writeFileSync(f, markers[f]!);
  }
  const before = await get();
  log(`INFO before: ${JSON.stringify({ ...before, status: undefined })}`);
  const guest0 = guestGiB();
  log(`guest /var before: ${guest0.toFixed(1)} GiB`);

  // 1. grow by typing a size
  log(`POST grow to ${GROW}`);
  const g = await post({ disk_gib: GROW });
  log(`grow answer: ${g.status} ${JSON.stringify(g.body)}`);
  must(g.status === 202, "grow accepted (202)");
  const afterGrow = await settle("grow");
  log(`INFO after grow: ${JSON.stringify(afterGrow)}`);
  must(afterGrow.status.state === "done", `grow finished done (${afterGrow.status.message ?? ""})`);
  must(afterGrow.current_gib === GROW, `bridge reports ${GROW} GiB`);
  must((await rt.currentDiskGiB(id)) === GROW, `machine setting is ${GROW} GiB`);
  const guest1 = guestGiB();
  log(`guest /var after grow: ${guest1.toFixed(1)} GiB`);
  must(guest1 > GROW - 2, `guest filesystem is about ${GROW} GiB (${guest1.toFixed(1)})`);
  intact("after grow");

  // 2. shrink through the same control
  log(`POST shrink to ${SHRINK} without confirm_shrink`);
  const s0 = await post({ disk_gib: SHRINK });
  log(`shrink w/o confirm: ${s0.status} ${JSON.stringify(s0.body)}`);
  must(s0.status === 400 && s0.body.error === "shrink_confirm_required", "shrink without its own confirmation is refused");
  log(`POST shrink to ${SHRINK} with confirm_shrink`);
  const s1 = await post({ disk_gib: SHRINK, confirm_shrink: true });
  log(`shrink answer: ${s1.status} ${JSON.stringify(s1.body)}`);
  must(s1.status === 202, "shrink accepted (202)");
  const afterShrink = await settle("shrink");
  log(`INFO after shrink: ${JSON.stringify(afterShrink)}`);
  must(afterShrink.status.state === "done", `shrink finished done (${afterShrink.status.message ?? ""})`);
  must((await rt.currentDiskGiB(id)) === SHRINK, `machine setting is ${SHRINK} GiB`);
  const guest2 = guestGiB();
  log(`guest /var after shrink: ${guest2.toFixed(1)} GiB`);
  must(guest2 > SHRINK - 2 && guest2 < SHRINK + 0.5, `guest filesystem is about ${SHRINK} GiB (${guest2.toFixed(1)})`);
  must(existsSync(`${p.home}.prev`), "previous disk kept (safety net)");
  must(afterShrink.previous_disk?.size_gib === GROW, `previous disk listed as ${GROW} GiB`);
  intact("after shrink");

  // 3. the kept disk can go
  const d = await fetch(`${base}/desktop/v1/engine/disk/previous`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ confirm: true, action: "delete" }) });
  log(`delete previous: ${d.status}`);
  await settle("delete");
  must(!existsSync(`${p.home}.prev`), "previous disk deleted");
  log("DISK_TARGET_REAL_RUN_PASSED");
} finally {
  try { await rt.destroy(id); log("destroyed"); } catch (e) { log(`destroy failed: ${String(e)}`); }
  await front.close().catch(() => undefined);
}
