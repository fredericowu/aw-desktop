// Keeps the REAL runtime + bridge up on a throwaway root so a browser can drive Settings > AW Desktop > Disk. Stop: touch <root>/stop.
// (derived from drive.ts) Real-machine run of the single "type a size" disk control: the REAL LocalRuntime + the REAL DiskGrower (wired as index.ts wires it)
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

const [root, api, ui, fillArg, staticArg] = process.argv.slice(2);
if (!root || !api || !ui) throw new Error("usage: drive.mjs <throwaway-root> <apiPort> <uiPort> [grow=80] [shrink=60] [staticDir]");
if (/\.awd|aw-workspaces\/?$/.test(root)) throw new Error("refusing to use a real AW Desktop directory");
const FILL_GB = Number(fillArg ?? 6);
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

mkdirSync(join(root, "static"), { recursive: true });
try {
  await front.listen();
  await rt.start(ws, { onStep: (s) => log("step " + s) });
  log(`machine currentDiskGiB=${await rt.currentDiskGiB(id)} guest=${guestGiB().toFixed(1)} GiB`);
  if (FILL_GB > 0) {
    execFileSync(podman, ["machine", "ssh", machineName(id), `sudo fallocate -l ${FILL_GB}G /var/e2e-fill.bin && df -h /var | tail -1`], { env: podmanEnv(cfg, id), stdio: "inherit" });
  }
  writeFileSync(join(root, "ready"), JSON.stringify({ id, ui: Number(ui), api: Number(api) }));
  log("SERVE_READY");
  for (let i = 0; i < 3600 && !existsSync(join(root, "stop")); i++) await new Promise((r) => setTimeout(r, 1000));
} finally {
  try { await rt.destroy(id); log("destroyed"); } catch (e) { log(`destroy failed: ${String(e)}`); }
  await front.close().catch(() => undefined);
}
