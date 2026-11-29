import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM harness module, no type declarations
import { hostIntegrityError, machineGone, parseHostMachine, workspacePodmanEnv } from "../e2e/phaseE/guard.mjs";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LocalRuntime, podmanEnv } from "../src/main/localRuntime";
import { windowsPlatform } from "../src/main/enginePlatform";

describe("phaseE harness environment", () => {
  it("passes podman exactly the five variables the app uses, nothing inherited", () => {
    process.env.XDG_CONFIG_HOME = "/home/real/.config";
    process.env.CONTAINER_HOST = "unix:///real.sock";
    const env = workspacePodmanEnv("/h/podman-dist/podman/bin/podman", "/h/.awd", "local1", "/tmp", "arm64");
    expect(Object.keys(env).sort()).toEqual(["CONTAINERS_HELPER_BINARY_DIR", "CONTAINERS_MACHINE_PROVIDER", "HOME", "PATH", "TMPDIR"]);
    expect(env.HOME).toBe("/h/.awd/local1/home");
    expect(env.TMPDIR).toBe("/tmp/aw-local1");
    expect(env.CONTAINERS_HELPER_BINARY_DIR).toBe("/h/podman-dist/podman/bin");
    expect(env.CONTAINERS_MACHINE_PROVIDER).toBe("libkrun");
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.CONTAINER_HOST;
  });
  it("uses the same variable names as the app's own podmanEnv", () => {
    const app = podmanEnv({ podmanPath: "/p/podman", path: "/p", arch: "arm64", homesRoot: "/h/.awd", dataRoot: "/h/data", tmpRoot: "/tmp" } as never, "local1");
    const harness = workspacePodmanEnv("/p/podman", "/h/.awd", "local1", "/tmp", "arm64");
    expect(Object.keys(harness).sort()).toEqual(Object.keys(app).sort());
  });
});

describe("phaseE host integrity", () => {
  it("parses the host machine state", () => {
    expect(parseHostMachine("podman-machine-default*\ttrue\n")).toBe("running");
    expect(parseHostMachine("podman-machine-default\tfalse\n")).toBe("stopped");
    expect(parseHostMachine("aw-local1\ttrue\n")).toBe("absent");
  });
  it("fails when the host VM was running before and stopped after", () => {
    const msg = hostIntegrityError({ machine: "running", health: "200" }, { machine: "stopped", health: "200" });
    expect(msg).toMatch(/podman-machine-default running -> stopped/);
  });
  it("fails when :9030 health changes", () => {
    expect(hostIntegrityError({ machine: "stopped", health: "200" }, { machine: "stopped", health: "down" })).toMatch(/:9030 health 200 -> down/);
  });
  it("fails when the host machine state could not be read, even if both captures match", () => {
    expect(hostIntegrityError({ machine: "unknown", health: "200" }, { machine: "unknown", health: "200" })).toMatch(/could not verify/);
  });
  it("passes on identical state, including a host VM stopped throughout", () => {
    expect(hostIntegrityError({ machine: "stopped", health: "down" }, { machine: "stopped", health: "down" })).toBeNull();
  });
});

describe("phaseE machineGone", () => {
  it("accepts a complete diagnostic naming the exact machine", () => {
    expect(machineGone("local1", "Error: aw-local1: VM does not exist")).toBe(true);
    expect(machineGone("local1", "aw-local1 not found\n")).toBe(true);
    expect(machineGone("local1", "Error: no such vm: aw-local1")).toBe(true);
  });
  it("rejects a generic failure, another machine, or a message split across lines", () => {
    expect(machineGone("local1", "cannot remove machine aw-local1: vfkit helper not found in PATH")).toBe(false);
    expect(machineGone("local1", "Error: no such VM: aw-local1-backup")).toBe(false);
    expect(machineGone("local1", "aw-local1:\nnot found in PATH")).toBe(false);
  });
});

describe("host engine configuration never reaches the engine (card 4265bf3b)", () => {
  const HOST_VARS = { DOCKER_HOST: "unix:///var/run/docker.sock", CONTAINER_HOST: "unix:///run/podman.sock", DOCKER_CONTEXT: "desktop-linux", DOCKER_CONFIG: "/Users/x/.docker", CONTAINERS_CONF: "/etc/x", XDG_RUNTIME_DIR: "/run/user/1" };
  const run = async (platform: "darwin" | "win32") => {
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(HOST_VARS)) { saved[k] = process.env[k]; process.env[k] = v; }
    const envs: Array<Record<string, string>> = [];
    try {
      const cfg = platform === "win32"
        ? { podmanPath: "C:\\e\\podman.exe", homesRoot: "C:\\u\\.awd", dataRoot: "C:\\u\\d", path: "C:\\e", arch: "x64", platform: windowsPlatform }
        : { podmanPath: "/e/podman", homesRoot: "/h/.awd", dataRoot: "/h/d", path: "/e", arch: "arm64" };
      const rt = new LocalRuntime(cfg, {
        hostFreeBytes: () => null,
        run: async (_c, args, o) => (envs.push(o.env), args.includes("ssh") ? { code: 0, stdout: "100 50\n", stderr: "" } : { code: 0, stdout: "[]", stderr: "" }),
      });
      await rt.engineAnswers("l1");
      await rt.engineStorage("l1");
      await rt.engineFacts("l1");
      await rt.testPull("l1");
      await rt.reclaimImages("l1");
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    return envs;
  };
  it.each(["darwin", "win32"] as const)("%s: every engine call gets the constructed env only (no DOCKER_HOST, CONTAINER_HOST or docker context)", async (platform) => {
    const envs = await run(platform);
    expect(envs.length).toBeGreaterThan(5);
    for (const env of envs) {
      for (const k of Object.keys(HOST_VARS)) expect(env).not.toHaveProperty(k);
      expect(Object.values(env)).not.toContain("unix:///var/run/docker.sock");
      expect(Object.values(env)).not.toContain("desktop-linux");
    }
  });
  it("no source file under src/ reads a docker socket, DOCKER_HOST or a docker context", () => {
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(e.name)) {
          // Only the file's CODE counts: its own comments may name these on purpose.
          const code = readFileSync(p, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\/?\*)/.test(l)).join("\n");
          if (/docker\.sock|DOCKER_HOST|DOCKER_CONTEXT|npipe:|docker context/i.test(code)) hits.push(p);
        }
      }
    };
    walk(join(__dirname, "../src"));
    expect(hits).toEqual([]);
  });
});
