import { describe, expect, it } from "vitest";
import {
  LocalRuntime,
  PodmanCommandError,
  LEGACY_WORKSPACE_IMAGE,
  WORKSPACE_IMAGE,
  machineInitArgs,
  machineProvider,
  podmanEnv,
  postgresRunArgs,
  redisRunArgs,
  workspacePaths,
  workspaceRunArgs,
  type FsOps,
  type RunResult,
  type RuntimeConfig,
} from "../src/main/localRuntime";
import type { LocalWorkspace } from "../src/main/localRegistry";

const cfg: RuntimeConfig = {
  podmanPath: "/app/podman",
  homesRoot: "/Users/u/Library/Application Support/aw/local",
  dataRoot: "/Users/u/aw-workspaces",
  path: "/app/bin:/usr/bin",
  arch: "arm64",
};
const mkWs = (id: string, uiPort = 9031, apiPort = 9032): LocalWorkspace => ({
  id, name: id, sub: "subA", uiPort, apiPort, createdAt: "t", cloud: "none",
});
const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });

interface Call { cmd: string; args: string[]; env: Record<string, string> }
function harness(handler: (args: string[]) => RunResult | undefined = () => undefined, empty = true) {
  const calls: Call[] = [];
  const files: Record<string, string> = {};
  const dirs: string[] = [];
  const removed: string[] = [];
  const fs: FsOps = {
    mkdirp: (p) => void dirs.push(p),
    writeFile: (p, d) => void (files[p] = d),
    readFile: (p) => files[p] ?? null,
    isEmptyDir: () => empty,
    rename() {}, listDir: () => [], exists: () => false,
    rmrf: (p) => void removed.push(p),
  };
  let t = 0;
  const rt = new LocalRuntime(cfg, {
    fs,
    sleep: async () => void (t += 1000),
    now: () => t,
    newSecret: () => "s3cret",
    httpStatus: async () => 200,
    run: async (cmd, args, opts) => {
      calls.push({ cmd, args, env: opts.env });
      const custom = handler(args);
      if (custom) return custom;
      const j = args.join(" ");
      if (j.includes("machine list") && j.includes("{{.Running}}")) return ok("aw-localaaa true\n");
      if (j.includes("machine list")) return ok("aw-localaaa*\n");
      if (j.includes("machine ssh")) return ok("/run/user/1000/podman/podman.sock");
      if (j.includes(" exists ")) return { code: 1, stdout: "", stderr: "" };
      if (j.includes("pg_database")) return ok("");
      if (j.includes("PortBindings")) return ok("{}");
      return ok();
    },
  });
  return { rt, calls, files, dirs, removed };
}

describe("machineStart stale sockets", () => {
  it("removes this workspace's leftover gvproxy/api/machine sockets, and only those, before `machine start`", async () => {
    const order: string[] = [];
    const fs: FsOps = { mkdirp() {}, writeFile() {}, readFile: () => null, isEmptyDir: () => true, rename() {}, listDir: () => [], exists: () => false, rmrf: (p) => void order.push(`rm ${p}`) };
    const rt = new LocalRuntime({ ...cfg, tmpRoot: "/tmp" }, {
      fs,
      run: async (_c, args) => { order.push(args.join(" ")); return ok(); },
    });
    await rt.machineStart("localaaa");
    expect(order).toEqual([
      "rm /tmp/aw-localaaa/podman/aw-localaaa-gvproxy.sock",
      "rm /tmp/aw-localaaa/podman/aw-localaaa-api.sock",
      "rm /tmp/aw-localaaa/podman/aw-localaaa.sock",
      "machine start aw-localaaa",
      expect.stringMatching(/^machine ssh aw-localaaa .*growpart.*xfs_growfs \/var/),
    ]);
  });

  it("repeats `machine start` when the guest's sshd was not reachable in time (slow volume), and gives up after 3 tries", async () => {
    const starts: number[] = [];
    const fs: FsOps = { mkdirp() {}, writeFile() {}, readFile: () => null, isEmptyDir: () => true, rename() {}, listDir: () => [], exists: () => false, rmrf() {} };
    const mk = (failures: number) => {
      let n = 0;
      return new LocalRuntime({ ...cfg, tmpRoot: "/tmp" }, {
        fs,
        sleep: async () => undefined,
        run: async (cmd, args) => {
          if (cmd === "/bin/ps") return ok("");
          if (args[0] === "machine" && args[1] === "start") {
            starts.push(++n);
            if (n <= failures) return { code: 125, stdout: "", stderr: "Error: machine did not transition into running state: ssh error: machine is not listening on ssh port" };
          }
          return ok();
        },
      });
    };
    await expect(mk(2).machineStart("localaaa")).resolves.toBeUndefined();
    expect(starts).toEqual([1, 2, 3]);
    starts.length = 0;
    await expect(mk(9).machineStart("localaaa")).rejects.toThrow(/not listening on ssh port/);
    expect(starts).toEqual([1, 2, 3]);
  });

  it("keeps the failed boot's logs before the next attempt overwrites them", async () => {
    const written: Record<string, string> = {};
    const fs: FsOps = { mkdirp() {}, writeFile: (p, d) => void (written[p] = d), readFile: (p) => (p.endsWith("/podman/aw-localaaa.log") ? "console text" : null), isEmptyDir: () => true, rename() {}, listDir: () => [], exists: () => false, rmrf() {} };
    let n = 0;
    let psCalls = 0;
    const rt = new LocalRuntime({ ...cfg, tmpRoot: "/tmp" }, {
      fs,
      sleep: async () => undefined,
      run: async (cmd, args) => {
        if (cmd === "/bin/ps") return ok(++psCalls === 1 ? "12 00:05 /x/krunkit --disk aw-localaaa\n" : "");
        if (args[0] === "machine" && args[1] === "start" && ++n === 1) return { code: 125, stdout: "", stderr: "Error: machine did not transition into running state: ssh error: ssh: handshake failed: EOF" };
        return ok();
      },
    });
    await rt.machineStart("localaaa");
    const keys = Object.keys(written);
    expect(keys.some((k) => /boot-failures\/.*-attempt1\/aw-localaaa\.log$/.test(k) && written[k] === "console text")).toBe(true);
    expect(keys.some((k) => /attempt1\/error\.txt$/.test(k) && /handshake failed: EOF/.test(written[k] ?? ""))).toBe(true);
    expect(keys.some((k) => /attempt1\/processes\.txt$/.test(k) && /krunkit/.test(written[k] ?? ""))).toBe(true);
  });

  it("a failing guest-disk extension never stops the start", async () => {
    const fs: FsOps = { mkdirp() {}, writeFile() {}, readFile: () => null, isEmptyDir: () => true, rename() {}, listDir: () => [], exists: () => false, rmrf() {} };
    const rt = new LocalRuntime({ ...cfg, tmpRoot: "/tmp" }, { fs, run: async (_c, args) => (args.includes("ssh") ? { code: 255, stdout: "", stderr: "ssh down" } : ok()) });
    await expect(rt.machineStart("localaaa")).resolves.toBeUndefined();
  });
});

describe("symlinked workspace folders (Move storage to the AW Disk)", () => {
  let fakeNow = 0;
  const conf = "/Users/u/Library/Application Support/aw/local/localaaa/home/.config/containers/podman/machine/libkrun/aw-localaaa.json";
  const mounts = (src: string) => JSON.stringify({ Mounts: [{ Source: src, Tag: "t", Target: "/Users/u/aw-workspaces/localaaa", Type: "virtiofs" }] });
  const mkFs = (files: Record<string, string>): FsOps => ({ mkdirp() {}, writeFile: (p, d) => void (files[p] = d), readFile: (p) => files[p] ?? null, isEmptyDir: () => true, rename() {}, listDir: () => [], exists: () => false, rmrf() {} });

  it("rewrites the virtio-fs Source to the real path BEFORE `machine start` (a symlinked sharedDir hangs the guest)", async () => {
    const files: Record<string, string> = { [conf]: mounts("/Users/u/aw-workspaces/localaaa") };
    const order: string[] = [];
    const fs = mkFs(files);
    const w = fs.writeFile;
    fs.writeFile = (p, d, m) => { if (p === conf) order.push("pin"); w(p, d, m); };
    const rt = new LocalRuntime({ ...cfg, tmpRoot: "/tmp" }, {
      fs,
      realpath: (p) => (p === "/Users/u/aw-workspaces/localaaa" ? "/Volumes/AW Disk/aw-desktop/localaaa/data" : p),
      run: async (_c, args) => { order.push(args.slice(0, 2).join(" ")); return ok(); },
    });
    await rt.machineStart("localaaa");
    expect(JSON.parse(files[conf]!).Mounts[0].Source).toBe("/Volumes/AW Disk/aw-desktop/localaaa/data");
    expect(order.indexOf("pin")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("pin")).toBeLessThan(order.indexOf("machine start"));
  });

  it("a machine start that fails kills that machine's krunkit/gvproxy (a hung guest outlives podman)", async () => {
    const killed: number[] = [];
    const ps = "  501 /app/krunkit --device virtio-blk,path=/h/aw-localaaa-arm64.raw\n  502 /app/gvproxy -listen-vfkit unixgram:///tmp/aw-localaaa/podman/g.sock\n  503 /app/krunkit --device virtio-blk,path=/h/aw-localbbb-arm64.raw\n";
    const rt = new LocalRuntime({ ...cfg, tmpRoot: "/tmp" }, {
      fs: mkFs({}),
      sleep: async () => void (fakeNow += 1000),
      now: () => fakeNow,
      kill: (pid, sig) => void killed.push(sig === "SIGKILL" ? pid : -pid),
      run: async (cmd, args) => {
        if (cmd === "/bin/ps") return ok(ps);
        return args[0] === "machine" && args[1] === "start" ? { code: 1, stdout: "", stderr: "timed out" } : ok();
      },
    });
    await expect(rt.machineStart("localaaa")).rejects.toThrow();
    expect(killed.sort()).toEqual([-502, -501, 501, 502].sort()); // never localbbb's
  });

  it("stop kills the helpers of a hung VM when `machine stop` fails, and when podman does not even list it as running", async () => {
    const killed: number[] = [];
    const ps = "  501 /app/krunkit --device virtio-blk,path=/h/aw-localaaa-arm64.raw\n  502 /app/gvproxy -listen-vfkit unixgram:///tmp/aw-localaaa/podman/g.sock\n";
    const mk = (running: boolean) => new LocalRuntime({ ...cfg, tmpRoot: "/tmp" }, {
      fs: mkFs({}),
      sleep: async () => void (fakeNow += 1000),
      now: () => fakeNow,
      kill: (pid, sig) => void killed.push(sig === "SIGKILL" ? pid : -pid),
      run: async (cmd, args) => {
        const j = args.join(" ");
        if (cmd === "/bin/ps") return ok(ps);
        if (j.includes("machine list") && j.includes("{{.Running}}")) return ok(`aw-localaaa ${running}\n`);
        if (j.startsWith("machine stop")) return { code: 1, stdout: "", stderr: "stop timed out" };
        if (j.includes(" exists ")) return { code: 1, stdout: "", stderr: "" };
        return ok();
      },
    });
    await mk(true).stop("localaaa");
    expect(killed.sort()).toEqual([-502, -501, 501, 502].sort());
    killed.length = 0;
    await mk(false).stop("localaaa");
    expect(killed.sort()).toEqual([-502, -501, 501, 502].sort());
  });

  it("a helper that exits on SIGTERM within the grace period is never SIGKILLed (slow but healthy stop)", async () => {
    const sent: string[] = [];
    let alive = true;
    const rt = new LocalRuntime({ ...cfg, tmpRoot: "/tmp" }, {
      fs: mkFs({}),
      sleep: async () => void (fakeNow += 1000),
      now: () => fakeNow,
      kill: (pid, sig) => { sent.push(`${sig}:${pid}`); alive = false; },
      run: async (cmd, args) => {
        const j = args.join(" ");
        if (cmd === "/bin/ps") return ok(alive ? "  501 /app/krunkit --device virtio-blk,path=/h/aw-localaaa-arm64.raw\n" : "");
        if (j.includes("machine list") && j.includes("{{.Running}}")) return ok("aw-localaaa true\n");
        if (j.startsWith("machine stop")) return { code: 1, stdout: "", stderr: "timed out" };
        if (j.includes(" exists ")) return { code: 1, stdout: "", stderr: "" };
        return ok();
      },
    });
    await rt.stop("localaaa");
    expect(sent).toEqual(["SIGTERM:501"]);
  });

  it("stop still reports the stop error when there is nothing to kill", async () => {
    const rt = new LocalRuntime({ ...cfg, tmpRoot: "/tmp" }, {
      fs: mkFs({}),
      kill: () => { throw new Error("must not signal"); },
      run: async (cmd, args) => {
        const j = args.join(" ");
        if (cmd === "/bin/ps") return ok("");
        if (j.includes("machine list") && j.includes("{{.Running}}")) return ok("aw-localaaa true\n");
        if (j.startsWith("machine stop")) return { code: 1, stdout: "", stderr: "stop failed" };
        if (j.includes(" exists ")) return { code: 1, stdout: "", stderr: "" };
        return ok();
      },
    });
    await expect(rt.stop("localaaa")).rejects.toThrow(/stop failed/);
  });
});

describe("env isolation", () => {
  it("per-workspace HOME, short TMPDIR and provider; nothing inherited", () => {
    const a = podmanEnv(cfg, "localaaa");
    const b = podmanEnv(cfg, "localbbb");
    expect(a.HOME).not.toBe(b.HOME);
    expect(a.CONTAINERS_HELPER_BINARY_DIR).toBe("/app");
    expect(a.TMPDIR).toBe("/tmp/aw-localaaa");
    expect(a.TMPDIR.length).toBeLessThan(40);
    expect(a.CONTAINERS_MACHINE_PROVIDER).toBe("libkrun");
    expect(Object.keys(a).sort()).toEqual(["CONTAINERS_HELPER_BINARY_DIR", "CONTAINERS_MACHINE_PROVIDER", "HOME", "PATH", "TMPDIR"]);
    expect(a.HOME).not.toBe(process.env.HOME);
    expect(machineProvider("x64")).toBe("applehv");
  });
  it("every spawned podman call carries the workspace HOME/TMPDIR/provider", async () => {
    const { rt, calls } = harness();
    await rt.start(mkWs("localaaa"));
    expect(calls.length).toBeGreaterThan(10);
    for (const c of calls) {
      expect(c.cmd).toBe("/app/podman");
      expect(c.env.HOME).toBe(workspacePaths(cfg, "localaaa").home);
      expect(c.env.TMPDIR).toBe("/tmp/aw-localaaa");
      expect(c.env.CONTAINERS_MACHINE_PROVIDER).toBe("libkrun");
    }
  });
  it("prepare writes containers.conf into the workspace HOME only", () => {
    const { rt, files } = harness();
    rt.prepare("localaaa");
    expect(Object.keys(files)).toEqual([`${workspacePaths(cfg, "localaaa").home}/.config/containers/containers.conf`]);
    expect(Object.values(files)[0]).toContain('provider = "libkrun"');
  });
});

describe("command construction", () => {
  it("never mentions the default machine; container calls use --connection aw-<id>", async () => {
    const { rt, calls } = harness();
    await rt.start(mkWs("localaaa"));
    expect(JSON.stringify(calls)).not.toContain("podman-machine-default");
    const nonMachine = calls.filter((c) => c.args[0] !== "machine");
    expect(nonMachine.length).toBeGreaterThan(5);
    for (const c of nonMachine) expect(c.args.slice(0, 2)).toEqual(["--connection", "aw-localaaa"]);
    const ssh = calls.find((c) => c.args.includes("ssh"));
    expect(ssh?.args.slice(0, 3)).toEqual(["machine", "ssh", "aw-localaaa"]);
  });
  it("machine init shares the data dir (HOME is overridden) and does not start", () => {
    const a = machineInitArgs(cfg, "localaaa");
    expect(a.slice(0, 3)).toEqual(["machine", "init", "aw-localaaa"]);
    expect(a).toContain("/Users/u/aw-workspaces/localaaa:/Users/u/aw-workspaces/localaaa");
  });
  it("core: loopback-only publish of apiPort, no cloud env, no chown/unshare", () => {
    const args = workspaceRunArgs({
      ws: { id: "localaaa", apiPort: 9034 },
      paths: workspacePaths(cfg, "localaaa"),
      password: "pw", socketPath: "/run/user/1000/podman/podman.sock", image: WORKSPACE_IMAGE, workers: 2,
      authPublicKey: "-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----\n",
    });
    expect(args[args.indexOf("-p") + 1]).toBe("127.0.0.1:9034:9030");
    expect(args.filter((a) => a === "-p")).toHaveLength(1);
    const joined = args.join("\n");
    expect(joined).not.toContain("AW_BACKEND_URL");
    expect(joined).not.toContain("AW_WORKSPACE_HOST_TOKEN");
    expect(joined).not.toContain("unshare");
    expect(args).toContain("AW_WORKSPACE=localaaa");
    expect(args).toContain("AW_WORKSPACE_SCHEMA=workspace_localaaa");
    expect(args).toContain("AW_REDIS_URL=redis://aw-localaaa-redis:6379/0");
    expect(args).toContain("AW_AUTH_PUBLIC_KEY=-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----\n");
    expect(args).toContain("--init");
    expect(args[args.length - 1]).toBe(WORKSPACE_IMAGE);
    expect(WORKSPACE_IMAGE).toMatch(/:v\d+\.\d+\.\d+$/);
  });
  it("postgres and redis are not published to the host", () => {
    expect(postgresRunArgs("localaaa", "pw", "/d/pg")).not.toContain("-p");
    expect(redisRunArgs("localaaa", "/d/r")).not.toContain("-p");
    expect(postgresRunArgs("localaaa", "pw", "/d/pg")).toContain("aw-localaaa");
  });
  it("two workspaces never share names, homes or networks", () => {
    const a = workspacePaths(cfg, "localaaa");
    const b = workspacePaths(cfg, "localbbb");
    expect(new Set([a.home, b.home, a.tmp, b.tmp, a.data, b.data]).size).toBe(6);
    expect(redisRunArgs("localaaa", "x")).not.toEqual(redisRunArgs("localbbb", "x"));
  });
});

describe("start sequence", () => {
  it("initialises a missing machine, then postgres, redis, core in order, then health", async () => {
    const h = harness((args) => {
      const j = args.join(" ");
      if (j.includes("machine list") && j.includes("{{.Running}}")) return ok("");
      if (j.includes("machine list")) return ok("");
      return undefined;
    });
    const steps: string[] = [];
    await h.rt.start(mkWs("localaaa"), { onStep: (s) => steps.push(s) });
    const verbs = h.calls.map((c) => c.args.join(" "));
    const idx = (needle: string) => verbs.findIndex((v) => v.includes(needle));
    expect(idx("machine init")).toBeLessThan(idx("machine start"));
    expect(idx("machine start")).toBeLessThan(idx("network create"));
    const run = (n: string) => idx(`--name ${n} `);
    expect(run("aw-localaaa-postgres")).toBeGreaterThan(0);
    expect(run("aw-localaaa-postgres")).toBeLessThan(run("aw-localaaa-redis"));
    expect(run("aw-localaaa-redis")).toBeLessThan(run("aw-localaaa-workspace"));
    expect(steps).toEqual(["machine", "image", "postgres", "redis", "workspace", "health", "running"]);
    expect(h.files["/Users/u/aw-workspaces/localaaa/postgres-password"]).toBe("s3cret");
  });
  it("seeds the workspace dir from the image only when empty, with no chown", async () => {
    const empty = harness();
    await empty.rt.start(mkWs("localaaa"));
    expect(empty.calls.some((c) => c.args.includes("cp"))).toBe(true);
    const full = harness(undefined, false);
    await full.rt.start(mkWs("localaaa"));
    expect(full.calls.some((c) => c.args.includes("cp"))).toBe(false);
    expect(JSON.stringify(empty.calls)).not.toMatch(/chown|unshare/);
  });
  it("a workspace without a recorded image keeps the legacy image, a new one uses its own", async () => {
    const legacy = harness();
    await legacy.rt.start(mkWs("localaaa"));
    const runImg = (h: typeof legacy) => h.calls.map((c) => c.args.join(" ")).filter((x) => x.includes("--name aw-localaaa-workspace")).map((x) => x.split(" ").pop());
    expect(runImg(legacy)).toEqual([LEGACY_WORKSPACE_IMAGE]);
    const fresh = harness();
    await fresh.rt.start({ ...mkWs("localaaa"), image: WORKSPACE_IMAGE });
    expect(runImg(fresh)).toEqual([WORKSPACE_IMAGE]);
  });
  it("recreates the core container when the published apiPort changed", async () => {
    const h = harness((args) => {
      const j = args.join(" ");
      if (j.includes("container exists") && j.includes("-workspace")) return ok();
      if (j.includes("PortBindings")) return ok('{"9030/tcp":[{"HostIp":"127.0.0.1","HostPort":"9032"}]}');
      if (j.includes("State.Running")) return ok("true");
      return undefined;
    });
    await h.rt.start(mkWs("localaaa", 9031, 9040));
    const v = h.calls.map((c) => c.args.join(" "));
    expect(v.some((x) => x.includes("rm -f aw-localaaa-workspace"))).toBe(true);
    expect(v.some((x) => x.includes("run -d --pull=never --name aw-localaaa-workspace"))).toBe(true);
  });
  it("surfaces a failing podman call instead of swallowing it", async () => {
    const h = harness((args) => (args.includes("pull") ? { code: 125, stdout: "", stderr: "denied" } : undefined));
    const err = await h.rt.start(mkWs("localaaa")).catch((e) => e);
    expect(err).toBeInstanceOf(PodmanCommandError);
    expect(err.message).toContain("denied");
  });
  it("an `exists` probe with an unexpected exit code is an error, not 'absent'", async () => {
    const h = harness((args) => (args.includes("exists") ? { code: 125, stdout: "", stderr: "boom" } : undefined));
    await expect(h.rt.start(mkWs("localaaa"))).rejects.toBeInstanceOf(PodmanCommandError);
  });
  it("health that never turns 200 fails with a timeout", async () => {
    const calls: string[][] = [];
    let t = 0;
    const rt = new LocalRuntime(cfg, {
      fs: { mkdirp() {}, writeFile() {}, readFile: (p: string) => ((p.endsWith("upgrade.json") || p.endsWith("resize.json")) ? null : "pw"), isEmptyDir: () => false, rename() {}, listDir: () => [], exists: () => false, rmrf() {} },
      sleep: async () => void (t += 1000),
      now: () => t,
      httpStatus: async () => 0,
      run: async (_c, args) => {
        calls.push(args);
        const j = args.join(" ");
        if (j.includes("{{.Running}}")) return ok("aw-localaaa true");
        if (j.includes("machine list")) return ok("aw-localaaa");
        if (j.includes("machine ssh")) return ok("/s");
        if (j.includes(" exists ")) return { code: 1, stdout: "", stderr: "" };
        if (j.includes("pg_database")) return ok("1");
        return ok();
      },
    });
    await expect(rt.start(mkWs("localaaa"), { healthTimeoutMs: 5000 })).rejects.toThrow(/workspace health/);
  });
});

describe("stop", () => {
  it("stop stops containers then the machine", async () => {
    const h = harness((args) => (args.join(" ").includes(" exists ") ? ok() : undefined));
    await h.rt.stop("localaaa");
    expect(h.calls.map((c) => c.args.join(" ")).at(-1)).toBe("machine stop aw-localaaa");
  });
});

describe("destroy (full cleanup)", () => {
  it("removes containers, network, machine, then data / podman HOME / tmp dirs of that id only", async () => {
    // machine exists until `machine rm` has run
    let gone = false;
    const h = harness((args) => {
      const j = args.join(" ");
      if (j.startsWith("machine rm")) { gone = true; return ok(); }
      if (j.includes("machine list") && j.includes("{{.Running}}")) return ok(gone ? "" : "aw-localaaa true\n");
      if (j.includes("machine list")) return ok(gone ? "" : "aw-localaaa*\n");
      return undefined;
    });
    await h.rt.destroy("localaaa");
    const v = h.calls.map((c) => c.args.join(" "));
    expect(v).toEqual(expect.arrayContaining([
      "--connection aw-localaaa rm -f aw-localaaa-workspace",
      "--connection aw-localaaa rm -f aw-localaaa-redis",
      "--connection aw-localaaa rm -f aw-localaaa-postgres",
      "--connection aw-localaaa network rm -f aw-localaaa",
      "machine rm --force aw-localaaa",
    ]));
    expect(v.findIndex((x) => x.startsWith("machine rm"))).toBeGreaterThan(v.findIndex((x) => x.includes("network rm")));
    expect(h.removed).toEqual([
      "/Users/u/aw-workspaces/localaaa",
      "/Users/u/Library/Application Support/aw/local/localaaa",
      "/tmp/aw-localaaa",
    ]);
    // never the default machine, and every podman call is namespaced to this id
    expect(v.join("\n")).not.toContain("podman-machine-default");
  });

  it("a workspace that never got a machine (half-created) still has its dirs removed", async () => {
    const h = harness((args) => (args.join(" ").includes("machine list") ? ok("") : undefined));
    await h.rt.destroy("localaaa");
    expect(h.calls.some((c) => c.args.join(" ").startsWith("machine rm"))).toBe(false);
    expect(h.removed).toHaveLength(3);
  });

  it("podman unusable and no machine artifacts on disk (bootstrap died before any VM): dirs removed", async () => {
    const h = harness(() => ({ code: 1, stdout: "", stderr: "spawn /missing/podman ENOENT" }));
    await h.rt.destroy("localaaa");
    expect(h.calls.every((c) => c.args[0] === "machine" && c.args[1] === "list")).toBe(true);
    expect(h.removed).toHaveLength(3);
  });

  it("podman unusable but machine artifacts exist (VM uncertain): throws and keeps every dir", async () => {
    const h = harness(() => ({ code: 1, stdout: "", stderr: "spawn /missing/podman ENOENT" }), false);
    await expect(h.rt.destroy("localaaa")).rejects.toThrow(/machine list/);
    expect(h.removed).toEqual([]);
  });

  it("keeps the dirs when the machine will not go, so a retry can finish", async () => {
    const h = harness(); // default handler: the machine always still exists
    await expect(h.rt.destroy("localaaa")).rejects.toThrow(/could not remove machine/);
    expect(h.removed).toEqual([]);
  });

  it.each(["", "..", "../x", "a/b", "A", "local-1"])("refuses an unsafe id %j", async (id) => {
    const h = harness();
    await expect(h.rt.destroy(id)).rejects.toThrow(/invalid workspace id/);
    expect(h.removed).toEqual([]);
    expect(h.calls).toEqual([]);
  });
});

// ---- storage, preflight probes and reclaim (card 4265bf3b) ----
import { TEST_PULL_IMAGE, parseDfBytes, parseReclaimableImages } from "../src/main/localRuntime";

/** `podman system df --format json` captured read-only from the live bundled engine 6.0.2 (workspace with a stopped app). */
const MEASURED_SYSTEM_DF = `[
    {"Type":"Images","Total":8,"Active":5,"RawSize":31810550495,"RawReclaimable":24297234322,"TotalCount":8,"Size":"31.81GB","Reclaimable":"24.3GB (76%)"},
    {"Type":"Containers","Total":5,"Active":4,"RawSize":1609151622,"RawReclaimable":1014735,"TotalCount":5,"Size":"1.609GB","Reclaimable":"1.015MB (0%)"},
    {"Type":"Local Volumes","Total":0,"Active":0,"RawSize":0,"RawReclaimable":0,"TotalCount":0,"Size":"0B","Reclaimable":"0B (0%)"}
]`;

function storageHarness(over: (args: string[]) => RunResult | undefined = () => undefined, files: Record<string, string> = {}, hostFree?: number | null, machineDiskBytes?: (home: string, machine: string) => number | null) {
  const calls: Call[] = [];
  const fs: FsOps = {
    mkdirp() {}, writeFile() {}, readFile: (p) => (p in files ? files[p]! : null), isEmptyDir: () => true,
    rename() {}, listDir: () => [], exists: () => false, rmrf() {},
  };
  const rt = new LocalRuntime(cfg, {
    fs,
    hostFreeBytes: hostFree === undefined ? undefined : () => hostFree,
    machineDiskBytes,
    run: async (cmd, args, opts) => {
      calls.push({ cmd, args, env: opts.env });
      const j = args.join(" ");
      const custom = over(args);
      if (custom) return custom;
      if (j.includes("machine ssh")) return ok("42254139392 4394360832\n");
      if (j.includes("system df")) return ok(MEASURED_SYSTEM_DF);
      return ok();
    },
  });
  return { rt, calls, files };
}

describe("engine storage", () => {
  it("parses df and the engine's reclaimable image bytes", () => {
    expect(parseDfBytes("42254139392 4394360832\n")).toEqual({ size: 42254139392, avail: 4394360832, used: null });
    expect(parseDfBytes("42254139392 4394360832 7\n")).toEqual({ size: 42254139392, avail: 4394360832, used: 7 });
    expect(parseDfBytes("Size Avail\n1 2\n")).toEqual({ size: 1, avail: 2, used: null });
    expect(parseDfBytes("df: no such file")).toBeNull();
    expect(parseDfBytes("")).toBeNull();
    expect(parseReclaimableImages(MEASURED_SYSTEM_DF)).toBe(24297234322);
    expect(parseReclaimableImages("not json")).toBeNull();
    expect(parseReclaimableImages('[{"Type":"Containers","RawReclaimable":5}]')).toBeNull();
  });
  it("reads free and total from the VM's own graph root over machine ssh, reclaimable from system df", async () => {
    const { rt, calls } = storageHarness();
    expect(await rt.engineStorage("localaaa")).toEqual({ totalBytes: 42254139392, freeBytes: 4394360832, reclaimableBytes: 24297234322, usedBytes: null });
    const ssh = calls.find((c) => c.args.includes("ssh"))!;
    expect(ssh.args.slice(0, 3)).toEqual(["machine", "ssh", "aw-localaaa"]);
    expect(ssh.args[3]).toContain("GraphRoot");
    expect(calls.find((c) => c.args.includes("df"))!.args.slice(0, 2)).toEqual(["--connection", "aw-localaaa"]);
  });
  it("the host volume caps free space on macOS too (sparse VM disk: 30 GiB inside, 2 GiB on the host)", async () => {
    const GIB = 1024 ** 3;
    const mk = (host: number | null) => storageHarness((a) => (a.includes("ssh") ? ok(`${80 * GIB} ${30 * GIB}\n`) : undefined), {}, host).rt;
    expect((await mk(2 * GIB).engineStorage("localaaa")).freeBytes).toBe(2 * GIB);
    expect((await mk(500 * GIB).engineStorage("localaaa")).freeBytes).toBe(30 * GIB);
    expect((await mk(null).engineStorage("localaaa")).freeBytes).toBe(30 * GIB);
  });
  it("an unreadable df throws (the preflight turns that into 'not responding')", async () => {
    const { rt } = storageHarness((a) => (a.includes("ssh") ? ok("garbage") : undefined));
    await expect(rt.engineStorage("localaaa")).rejects.toThrow(/could not read storage/);
  });
  it("a failing system df leaves reclaimable null instead of failing the reading", async () => {
    const { rt } = storageHarness((a) => (a.join(" ").includes("system df") ? { code: 125, stdout: "", stderr: "boom" } : undefined));
    expect((await rt.engineStorage("localaaa")).reclaimableBytes).toBeNull();
  });
  it("engineUsedBytes runs only the df, and never touches a machine that is not running", async () => {
    const up = (a: string[]) => (a.includes("list") ? ok("aw-localaaa true\n") : a.includes("ssh") ? ok("100 50 9\n") : undefined);
    const { rt, calls } = storageHarness(up);
    expect(await rt.engineUsedBytes("localaaa")).toBe(9);
    expect(calls.some((c) => c.args.join(" ").includes("system df"))).toBe(false);
    const down = storageHarness((a) => (a.includes("list") ? ok("aw-localaaa false\n") : undefined));
    expect(await down.rt.engineUsedBytes("localaaa")).toBeNull();
    expect(down.calls.some((c) => c.args.includes("ssh"))).toBe(false);
  });
  it("engine and API version and rootless come from `info --format json`", async () => {
    const { rt } = storageHarness((a) => (a.includes("info") ? ok('{"version":{"Version":"6.0.2","APIVersion":"6.0.2"},"host":{"security":{"rootless":true}}}') : undefined));
    expect(await rt.engineFacts("localaaa")).toEqual({ version: "6.0.2", apiVersion: "6.0.2", rootless: true });
    const bad = storageHarness((a) => (a.includes("info") ? ok("nope") : undefined));
    expect(await bad.rt.engineFacts("localaaa")).toEqual({ version: null, apiVersion: null, rootless: null });
  });
});

describe("engine floor override file", () => {
  const dir = (id: string) => workspacePaths(cfg, id).data;
  it("is read from the workspace's OWN data dir, on every call", () => {
    const files: Record<string, string> = {};
    const { rt } = storageHarness(() => undefined, files);
    expect(rt.engineFloor("localaaa")).toEqual({ bytes: 10 * 1024 ** 3, source: "default" });
    files[`${dir("localaaa")}/min-free-gib`] = "300";
    expect(rt.engineFloor("localaaa")).toEqual({ bytes: 300 * 1024 ** 3, source: "override" });
    delete files[`${dir("localaaa")}/min-free-gib`];
    expect(rt.engineFloor("localaaa").source).toBe("default");
  });
  it("another workspace is unaffected", () => {
    const { rt } = storageHarness(() => undefined, { [`${dir("localaaa")}/min-free-gib`]: "300" });
    expect(rt.engineFloor("localbbb").source).toBe("default");
  });
  it("lower, garbage and unreadable values are ignored", () => {
    for (const v of ["5", "abc", ""]) expect(storageHarness(() => undefined, { [`${dir("localaaa")}/min-free-gib`]: v }).rt.engineFloor("localaaa").source).toBe("default");
    const noRead: FsOps = { mkdirp() {}, writeFile() {}, readFile: () => { throw new Error("EACCES"); }, isEmptyDir: () => true, rename() {}, listDir: () => [], exists: () => false, rmrf() {} };
    const throwing = new LocalRuntime(cfg, { fs: noRead, run: async () => ok() });
    expect(throwing.engineFloor("localaaa").source).toBe("default");
  });
});

describe("test pull", () => {
  it("pulls the digest-pinned probe with policy=always on this workspace's connection only", async () => {
    const { rt, calls } = storageHarness();
    expect(await rt.testPull("localaaa")).toBe(true);
    expect(calls[0]!.args).toEqual(["--connection", "aw-localaaa", "pull", "--policy=always", "--quiet", TEST_PULL_IMAGE]);
    expect(TEST_PULL_IMAGE).toMatch(/@sha256:[0-9a-f]{64}$/);
  });
  it("a non-zero exit is false, not a throw", async () => {
    expect(await storageHarness((a) => (a.includes("pull") ? { code: 125, stdout: "", stderr: "x" } : undefined)).rt.testPull("localaaa")).toBe(false);
  });
});

describe("reclaimImages boundaries", () => {
  const prune = (calls: Call[]) => calls.filter((c) => c.args.includes("prune"));
  it("runs exactly `image prune --all --force` on ONE workspace's connection", async () => {
    const { rt, calls } = storageHarness();
    await rt.reclaimImages("localaaa");
    const p = prune(calls);
    expect(p).toHaveLength(1);
    expect(p[0]!.args).toEqual(["--connection", "aw-localaaa", "image", "prune", "--all", "--force"]);
  });
  it("never passes a volume, system-wide, external or machine argument, in any call it makes", async () => {
    const { rt, calls } = storageHarness();
    await rt.reclaimImages("localaaa");
    for (const c of calls) {
      const j = c.args.join(" ");
      expect(c.args).not.toContain("volume");
      expect(c.args).not.toContain("--volumes");
      expect(c.args).not.toContain("--external");
      expect(c.args).not.toContain("rm");
      expect(c.args).not.toContain("stop");
      expect(j).not.toMatch(/system prune|system reset|machine (rm|stop|reset|set)|container prune|volume prune/);
      if (c.args[0] === "--connection") expect(c.args[1]).toBe("aw-localaaa");
      expect(c.env.HOME).toBe(workspacePaths(cfg, "localaaa").home);
    }
  });
  it("the prune keeps in-use images by construction: no image name or id is ever named, so no app image can be targeted", async () => {
    const { rt, calls } = storageHarness();
    await rt.reclaimImages("localaaa");
    expect(prune(calls)[0]!.args.filter((a) => /^[0-9a-f]{12,}$/.test(a) || a.includes("/"))).toEqual([]);
  });
  it("reports freed bytes from free space before and after, and counts removed images from the prune output", async () => {
    let avail = 4_000_000_000;
    const { rt } = storageHarness((a) => {
      if (a.includes("ssh")) return ok(`42254139392 ${avail}\n`);
      if (a.includes("prune")) {
        avail = 20_000_000_000;
        return ok("0727f2aadb71aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n7a21b760e9c8bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n");
      }
      return undefined;
    });
    expect(await rt.reclaimImages("localaaa")).toEqual({ removedImages: 2, freedBytes: 16_000_000_000, freeBytes: 20_000_000_000 });
  });
  it("a successful prune followed by a failed storage probe reports an unknown free reading, not zero", async () => {
    let pruned = false;
    const { rt } = storageHarness((a) => {
      if (a.includes("prune")) {
        pruned = true;
        return ok("0727f2aadb71aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n");
      }
      if (a.includes("ssh") && pruned) return { code: 1, stdout: "", stderr: "timeout" };
      return undefined;
    });
    expect(await rt.reclaimImages("localaaa")).toEqual({ removedImages: 1, freedBytes: 0, freeBytes: null });
  });
  it("a failing prune throws and does not pretend it freed anything", async () => {
    const { rt } = storageHarness((a) => (a.includes("prune") ? { code: 125, stdout: "", stderr: "in use" } : undefined));
    await expect(rt.reclaimImages("localaaa")).rejects.toBeInstanceOf(PodmanCommandError);
  });
});

// ---- growing the VM disk (card 4285bf3b) ----
import { DISK_GROW_HOST_RESERVE_BYTES, GrowDiskError, parseMachineDiskGiB } from "../src/main/localRuntime";

const GIB_ = 1024 ** 3;
const inspect = (disk: number | null) => JSON.stringify([{ Name: "aw-localaaa", Resources: { CPUs: 2, Memory: 4096, ...(disk === null ? {} : { DiskSize: disk }) } }]);

/** A machine at `disk` GiB that really takes `machine set --disk-size`, so the post-set inspect reflects it. */
function growHarness(disk: number | null, hostFree: number | null, setCode = 0, file: { gib: number | null; extendOnSet?: boolean } = { gib: null }) {
  let size = disk;
  let fileGiB = file.gib;
  const h = storageHarness((args) => {
    const j = args.join(" ");
    if (j.includes("machine inspect")) return ok(inspect(size));
    if (j.includes("machine list")) return ok("aw-localaaa true\n");
    if (j.includes("machine set")) {
      const asked = Number(args[args.indexOf("--disk-size") + 1]);
      // Podman 6 truncates the image first and saves the setting last: a failure after the first step leaves a bigger file.
      if (file.extendOnSet) fileGiB = asked;
      if (setCode !== 0) return { code: setCode, stdout: "", stderr: "boom" };
      size = asked;
      if (fileGiB !== null) fileGiB = asked;
      return ok();
    }
    return undefined;
  }, {}, hostFree, () => (fileGiB === null ? null : fileGiB * GIB_));
  const sets = () => h.calls.filter((c) => c.args.includes("set") && c.args.includes("machine"));
  const stops = () => h.calls.filter((c) => c.args.includes("stop") && c.args.includes("machine"));
  return { ...h, sets, stops };
}
const refusal = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return e instanceof GrowDiskError ? e.code : `other:${String(e)}`;
  }
  return "resolved";
};

describe("growing the VM disk", () => {
  it("reads DiskSize from machine inspect, null when absent or garbage", () => {
    expect(parseMachineDiskGiB(inspect(40))).toBe(40);
    expect(parseMachineDiskGiB(inspect(null))).toBeNull();
    expect(parseMachineDiskGiB("nope")).toBeNull();
    expect(parseMachineDiskGiB("[]")).toBeNull();
  });
  it("stops the workspace and machine, sets the larger size on THIS machine only, and verifies it", async () => {
    const { rt, calls, sets, stops } = growHarness(40, 500 * GIB_);
    expect(await rt.growDisk("localaaa", 80)).toEqual({ previousGiB: 40, newGiB: 80 });
    expect(sets()).toHaveLength(1);
    expect(sets()[0]!.args).toEqual(["machine", "set", "--disk-size", "80", "aw-localaaa"]);
    expect(stops()).toHaveLength(1);
    const order = calls.map((c) => c.args.join(" "));
    expect(order.findIndex((a) => a.includes("machine stop"))).toBeLessThan(order.findIndex((a) => a.includes("machine set")));
    for (const c of calls) {
      expect(c.args).not.toContain("rm");
      expect(c.args).not.toContain("reset");
      expect(c.args.join(" ")).not.toMatch(/machine (rm|reset|init)|volume|system prune/);
      expect(c.env.HOME).toBe(workspacePaths(cfg, "localaaa").home);
    }
  });
  it.each([[40], [39], [1]])("refuses a size that is not larger than the current 40 GiB (%i) and touches nothing", async (target) => {
    const { rt, calls, sets, stops } = growHarness(40, 500 * GIB_);
    expect(await refusal(rt.growDisk("localaaa", target))).toBe("not_larger");
    expect(sets()).toHaveLength(0);
    expect(stops()).toHaveLength(0);
    expect(calls.every((c) => c.args.includes("inspect"))).toBe(true);
  });
  it.each([[0], [-5], [80.5], [Number.NaN], [5000]])("refuses an invalid size (%s) before reading anything", async (target) => {
    const { rt, calls } = growHarness(40, 500 * GIB_);
    expect(await refusal(rt.growDisk("localaaa", target))).toBe("invalid_size");
    expect(calls).toHaveLength(0);
  });
  it("refuses when the current size cannot be read", async () => {
    const { rt, sets, stops } = growHarness(null, 500 * GIB_);
    expect(await refusal(rt.growDisk("localaaa", 80))).toBe("unknown_current");
    expect(sets()).toHaveLength(0);
    expect(stops()).toHaveLength(0);
  });
  it("refuses when the host lacks free space for the growth plus the reserve, and when it is unknown", async () => {
    const need = 40 * GIB_ + DISK_GROW_HOST_RESERVE_BYTES;
    const short = growHarness(40, need - 1);
    expect(await refusal(short.rt.growDisk("localaaa", 80))).toBe("host_space");
    expect(short.sets()).toHaveLength(0);
    expect(short.stops()).toHaveLength(0);
    const exact = growHarness(40, need);
    expect((await exact.rt.growDisk("localaaa", 80)).newGiB).toBe(80);
    const unknown = growHarness(40, null);
    expect(await refusal(unknown.rt.growDisk("localaaa", 80))).toBe("host_space_unknown");
    expect(unknown.stops()).toHaveLength(0);
  });
  it("a failing `machine set` surfaces set_failed (the machine is already stopped, not removed)", async () => {
    const { rt, calls, stops } = growHarness(40, 500 * GIB_, 125);
    expect(await refusal(rt.growDisk("localaaa", 80))).toBe("set_failed");
    expect(stops()).toHaveLength(1);
    expect(calls.some((c) => c.args.join(" ").match(/machine (rm|reset)/))).toBe(false);
  });
  it("the size to grow FROM is the larger of the saved setting and the image file, so a stale setting cannot shrink the file", async () => {
    // setting says 40, the file on disk is 120 (half-done resize): 80 and 120 are refused, nothing is stopped or set.
    for (const target of [80, 120]) {
      const h = growHarness(40, 900 * GIB_, 0, { gib: 120 });
      expect(await refusal(h.rt.growDisk("localaaa", target))).toBe("not_larger");
      expect(h.sets()).toHaveLength(0);
      expect(h.stops()).toHaveLength(0);
    }
    const ok160 = growHarness(40, 900 * GIB_, 0, { gib: 120 });
    expect(await ok160.rt.growDisk("localaaa", 160)).toEqual({ previousGiB: 120, newGiB: 160 });
    expect(await growHarness(40, 900 * GIB_, 0, { gib: 120 }).rt.currentDiskGiB("localaaa")).toBe(120);
    expect(await growHarness(40, 900 * GIB_, 0, { gib: null }).rt.currentDiskGiB("localaaa")).toBe(40);
  });
  it("a set that fails AFTER extending the file reports the partial resize, and the next smaller grow is then refused", async () => {
    const h = growHarness(40, 900 * GIB_, 125, { gib: 40, extendOnSet: true });
    const err = await h.rt.growDisk("localaaa", 120).catch((e) => e);
    expect(err).toBeInstanceOf(GrowDiskError);
    expect(err.code).toBe("set_failed");
    expect(err.message).toMatch(/part way.*120 GiB/);
    // the saved setting still says 40, the file is 120: an 80 GiB request must not pass.
    expect(await refusal(h.rt.growDisk("localaaa", 80))).toBe("not_larger");
    expect(h.sets()).toHaveLength(1);
  });
  it("findMachineDiskBytes reads the one matching raw image and refuses ambiguity", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, truncateSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { findMachineDiskBytes } = await import("../src/main/localRuntime");
    const home = mkdtempSync(join(tmpdir(), "awd-raw-"));
    const dir = join(home, ".local", "share", "containers", "podman", "machine", "libkrun");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "aw-localaaa-arm64.raw"), "");
    truncateSync(join(dir, "aw-localaaa-arm64.raw"), 3 * 1024 ** 2);
    writeFileSync(join(dir, "aw-other-arm64.raw"), "x");
    expect(findMachineDiskBytes(home, "aw-localaaa")).toBe(3 * 1024 ** 2);
    expect(findMachineDiskBytes(home, "aw-missing")).toBeNull();
    writeFileSync(join(dir, "aw-localaaa-amd64.raw"), "x");
    expect(findMachineDiskBytes(home, "aw-localaaa")).toBeNull();
  });
  it("fails verify when the machine does not read the new size afterwards", async () => {
    const { rt } = storageHarness((args) => {
      const j = args.join(" ");
      if (j.includes("machine inspect")) return ok(inspect(40));
      if (j.includes("machine list")) return ok("aw-localaaa true\n");
      return undefined;
    }, {}, 500 * GIB_);
    expect(await refusal(rt.growDisk("localaaa", 80))).toBe("verify_failed");
  });
  it("is unsupported on a distro-layout (Windows) platform", async () => {
    const { windowsPlatform } = await import("../src/main/enginePlatform");
    const rt = new LocalRuntime({ ...cfg, platform: windowsPlatform }, { run: async () => ok(inspect(40)), hostFreeBytes: () => 500 * GIB_ });
    expect(await refusal(rt.growDisk("localaaa", 80))).toBe("unsupported");
  });
});
