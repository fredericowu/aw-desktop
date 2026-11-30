import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalRuntime } from "../src/main/localRuntime";
// @ts-expect-error plain ESM harness modules, no type declarations
import { FAKE_AVAIL_BYTES, classifyCalls, prepareFakeEngine } from "../e2e/bannerSmoke/fakeEngine.mjs";
// @ts-expect-error plain ESM harness module, no type declarations
import { route } from "../e2e/bannerSmoke/mockCore.mjs";

// The banner smoke (e2e/bannerSmoke/run.mjs) swaps the bundled engine for a fake podman. This drives the REAL
// LocalRuntime against that fake, so a change to the runtime's probes that the fake no longer answers fails here
// instead of on a macOS runner.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "banner-smoke-"));
  const id = "e2ebanner";
  const registryFile = join(root, "local-workspaces.json");
  writeFileSync(registryFile, JSON.stringify({ version: 1, workspaces: [{ id, name: "x", sub: "1", uiPort: 19001, apiPort: 19002, createdAt: "", cloud: "none" }] }, null, 2));
  const { calls } = prepareFakeEngine({ engineDir: join(root, "engine"), workDir: join(root, "fake"), registryFile, machine: `aw-${id}` });
  const home = join(root, "home");
  mkdirSync(join(home, "aw-workspaces", id, "workspace"), { recursive: true });
  writeFileSync(join(home, "aw-workspaces", id, "workspace", ".seeded"), "x");
  const rt = new LocalRuntime(
    { podmanPath: join(root, "engine/bin/podman"), homesRoot: join(home, ".awd"), dataRoot: join(home, "aw-workspaces"), path: "/usr/bin:/bin" },
    { httpStatus: async () => 200, hostFreeBytes: () => 500 * 1024 ** 3, sleep: async () => undefined },
  );
  const ws = { id, name: "x", sub: "1", uiPort: 19001, apiPort: 19002, createdAt: "", cloud: "none" as const };
  return { rt, ws, id, root, calls: () => readFileSync(calls, "utf8").split("\n").filter(Boolean) };
}

describe("banner smoke fake engine", () => {
  it("reports the store below the 10 GiB floor through the real engineStorage", async () => {
    const { rt, id } = fixture();
    const s = await rt.engineStorage(id);
    expect(s.freeBytes).toBe(FAKE_AVAIL_BYTES);
    expect(s.freeBytes).toBeLessThan(rt.engineFloor(id).bytes);
  });

  it("lets the real LocalRuntime.start run to health without a single mutating verb", async () => {
    const { rt, ws, calls } = fixture();
    const steps: string[] = [];
    await rt.start(ws, { onStep: (s) => steps.push(s) });
    expect(steps.at(-1)).toBe("running");
    const { bad } = classifyCalls(calls());
    expect(bad).toEqual([]);
    expect(calls().some((l) => l.includes("PortBindings"))).toBe(true); // the harness keys the core start on this probe
  });

  it("answers the port-binding probe with the registry's current apiPort", () => {
    const { id, root } = fixture();
    const out = execFileSync(join(root, "engine/bin/podman"), ["--connection", `aw-${id}`, "inspect", `aw-${id}`, "--format", "{{json .HostConfig.PortBindings}}"], { encoding: "utf8" });
    expect(out).toContain('"HostPort":"19002"');
  });

  it("flags mutating verbs and tolerates the inert launch-cleanup stops", () => {
    const { bad, inert } = classifyCalls(["--connection aw-x stop aw-x-redis", "machine stop aw-x", "--connection aw-x run -d --name c img", "machine start aw-x", "--connection aw-x pull img", "--connection aw-x container exists c", "--connection aw-x network rm n", "machine set --disk-size 90 aw-x", "machine list --format {{.Name}}"]);
    expect(inert).toHaveLength(2);
    expect(bad).toEqual(["--connection aw-x run -d --name c img", "machine start aw-x", "--connection aw-x pull img", "--connection aw-x network rm n", "machine set --disk-size 90 aw-x"]);
  });

  it("mock core answers health and an authenticated session", () => {
    expect(route("GET", "/api/health")[0]).toBe(200);
    expect(route("GET", "/api/auth/status")[1]).toMatchObject({ authenticated: true });
  });
});
