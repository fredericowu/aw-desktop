// Real-machine run for the disk shrink: drives the REAL LocalRuntime against real podman, in throwaway roots. No electron.
// Bundle: npx esbuild e2e/diskShrink/drive.ts --bundle --platform=node --format=esm --outfile=<out>/drive.mjs
// Usage:  node drive.mjs <throwaway-root> <apiPort> <uiPort>
// Needs the bundled engine (AW_E2E_PODMAN or AW_E2E_APP). NEVER point <throwaway-root> at ~/.awd or ~/aw-workspaces, and never run it
// while another AW Desktop instance is open on the same host (a second instance stops the owner's engine VM).
// Steps: create at 40 GiB, write a marker in each host bind, pull one extra image, shrink to the minimum, start (the normal restart),
// assert markers byte-identical + new size + home.prev present, commit, restore (assert 40 GiB again), delete the previous, destroy.
import { LocalRuntime, WORKSPACE_IMAGE, pinnedImage, podmanEnv, workspacePaths, machineName, type RuntimeConfig } from "../../src/main/localRuntime";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [root, api, ui] = process.argv.slice(2);
if (!root || !api || !ui) throw new Error("usage: drive.mjs <throwaway-root> <apiPort> <uiPort>");
if (/\.awd|aw-workspaces\/?$/.test(root)) throw new Error("refusing to use a real AW Desktop directory");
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
const id = "shrinktest" + Math.floor(Math.random() * 1e6).toString(36).replace(/[^a-z0-9]/g, "a");
const ws = { id, name: id, sub: "e2e", uiPort: Number(ui), apiPort: Number(api), createdAt: new Date().toISOString(), cloud: "none" as const };
const p = workspacePaths(cfg, id);
const t0 = Date.now();
const log = (m: string) => console.log(`[${Math.round((Date.now() - t0) / 1000)}s] ${m}`);
const must = (cond: unknown, what: string) => { if (!cond) throw new Error(`ASSERT FAILED: ${what}`); log(`ok: ${what}`); };
const pm = (args: string[]) => execFileSync(podman, ["--connection", machineName(id), ...args], { env: podmanEnv(cfg, id), encoding: "utf8" });

const binds: Record<string, string> = { workspace: p.workspace, home: p.homeData, postgres: p.postgres, redis: p.redis };
const markers: Record<string, string> = {};
try {
  await rt.start(ws, { onStep: (s) => log("step " + s) });
  must((await rt.currentDiskGiB(id)) === 40, "machine created at 40 GiB");
  for (const [k, dir] of Object.entries(binds)) {
    mkdirSync(dir, { recursive: true });
    const f = join(dir, "shrink-marker.txt");
    markers[f] = `marker-${k}-${Math.random()}`;
    writeFileSync(f, markers[f]!);
  }
  pm(["pull", "--quiet", "docker.io/library/alpine:3.20"]);
  must(pm(["image", "exists", "docker.io/library/alpine:3.20"]) === "", "extra image pulled");

  const storage = await rt.engineStorage(id);
  const min = Math.ceil(((storage.usedBytes ?? 0) + rt.engineFloor(id).bytes) / 1024 ** 3 / 10) * 10;
  log(`in use ${storage.usedBytes}, shrinking 40 -> ${min}`);
  must(min < 40, `minimum ${min} is below 40`);
  await rt.shrinkDisk(id, min, pinnedImage(ws) === "" ? WORKSPACE_IMAGE : pinnedImage(ws));
  await rt.start(ws, { onStep: (s) => log("step " + s) }); // the normal restart
  rt.commitShrink(id);
  must((await rt.currentDiskGiB(id)) === min, `machine is ${min} GiB`);
  must(existsSync(`${p.home}.prev`), "home.prev present");
  for (const [f, v] of Object.entries(markers)) must(readFileSync(f, "utf8") === v, `marker intact: ${f}`);
  log(`extra image still present after shrink: ${(() => { try { pm(["image", "exists", "docker.io/library/alpine:3.20"]); return true; } catch { return false; } })()} (expected false: it is downloaded again on demand)`);
  must(rt.previousDisk(id)?.size_gib === 40, "previous disk listed with its size (40)");

  await rt.restorePreviousDisk(id);
  await rt.start(ws, { onStep: (s) => log("step " + s) });
  must((await rt.currentDiskGiB(id)) === 40, "restore returned to 40 GiB");
  for (const [f, v] of Object.entries(markers)) must(readFileSync(f, "utf8") === v, `marker intact after restore: ${f}`);
  // GROW: 40 -> 60 on the same machine, then the guest must see the new size after the normal restart.
  const guestGiB = () => {
    const out = execFileSync(podman, ["machine", "ssh", machineName(id), "df -B1 --output=size /var | tail -1"], { env: podmanEnv(cfg, id), encoding: "utf8" });
    return Number(out.trim()) / 1024 ** 3;
  };
  const guestBefore = guestGiB();
  log(`guest /var before grow: ${guestBefore.toFixed(1)} GiB`);
  await rt.growDisk(id, 60);
  await rt.start(ws, { onStep: (s) => log("step " + s) });
  must((await rt.currentDiskGiB(id)) === 60, "machine is 60 GiB after grow");
  const guestAfter = guestGiB();
  log(`guest /var after grow: ${guestAfter.toFixed(1)} GiB`);
  must(guestAfter > guestBefore + 15, "guest sees the grown filesystem");
  for (const [f, v] of Object.entries(markers)) must(readFileSync(f, "utf8") === v, `marker intact after grow: ${f}`);
  log("GROW_REAL_RUN_PASSED");
  await rt.stop(id);
  rt.deletePreviousDisk(id);
  must(!existsSync(`${p.home}.prev`), "previous disk deleted");
  log("SHRINK_REAL_RUN_PASSED");
} finally {
  try { await rt.destroy(id); log("destroyed"); } catch (e) { log(`destroy failed: ${String(e)}`); }
}
