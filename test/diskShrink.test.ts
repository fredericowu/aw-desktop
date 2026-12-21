// Shrinking the VM disk by rebuilding it beside the old one (card 43d5bf3b). The simulator keeps a machine as a file
// INSIDE its home directory, so renaming `home` to `home.prev` moves the machine with it, exactly like the real layout.
import { describe, expect, it } from "vitest";
import {
  GrowDiskError,
  LocalRuntime,
  POSTGRES_IMAGE,
  REDIS_IMAGE,
  workspacePaths,
  type FsOps,
  type RunResult,
  type RuntimeConfig,
} from "../src/main/localRuntime";

const GIB = 1024 ** 3;
const cfg: RuntimeConfig = { podmanPath: "/app/podman", homesRoot: "/h", dataRoot: "/d", path: "/bin", arch: "arm64" };
const ID = "localaaa";
const P = workspacePaths(cfg, ID);
const HOME = P.home; // /h/localaaa/home
const PREV = `${HOME}.prev`;
const SWAP = `${HOME}.swap`;
const JOURNAL = "/h/localaaa/resize.json";
const CORE = "ghcr.io/x/core:v1";
const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const bad = (): RunResult => ({ code: 125, stdout: "", stderr: "boom" });

interface Opts {
  used?: number;
  volumes?: string[];
  pullOk?: boolean;
  engineUp?: boolean;
  hostFree?: number;
  /** command substring that fails once it is reached (e.g. "machine init") */
  failAt?: string[];
  files?: Record<string, string>;
  /** the first `save` (multi-archive) fails */
  multiSaveFails?: boolean;
}

function sim(o: Opts = {}) {
  const entries = new Map<string, string>(); // path -> content ("" for dirs)
  const calls: string[] = [];
  const loads: string[] = [];
  const set = (p: string, c = "") => void entries.set(p, c);
  const under = (p: string) => [...entries.keys()].filter((k) => k === p || k.startsWith(`${p}/`));
  const fs: FsOps = {
    mkdirp: (p) => set(p),
    writeFile: (p, d) => set(p, d),
    readFile: (p) => (entries.has(p) ? entries.get(p)! : null),
    isEmptyDir: () => true,
    rmrf: (p) => void under(p).forEach((k) => entries.delete(k)),
    rename: (from, to) => {
      const src = under(from);
      if (!src.length) throw new Error(`ENOENT ${from}`);
      for (const k of src) {
        const c = entries.get(k)!;
        entries.delete(k);
        entries.set(to + k.slice(from.length), c);
      }
    },
    listDir: () => [],
    exists: (p) => under(p).length > 0,
  };
  for (const [k, v] of Object.entries(o.files ?? {})) set(k, v);
  const machineFile = (home: string) => `${home}/machine.json`;
  const machine = (home: string) => {
    const raw = entries.get(machineFile(home));
    return raw ? (JSON.parse(raw) as { disk: number; cpus: number; mem: number; running: boolean }) : null;
  };
  const putMachine = (home: string, m: { disk: number; cpus: number; mem: number; running: boolean }) => set(machineFile(home), JSON.stringify(m));
  const failing = (j: string) => (o.failAt ?? []).some((f) => j.includes(f));

  const rt = new LocalRuntime(cfg, {
    fs,
    hostFreeBytes: () => o.hostFree ?? 500 * GIB,
    machineDiskBytes: () => null,
    sleep: async () => undefined,
    run: async (_cmd, args, opts) => {
      const j = args.join(" ");
      const home = opts.env.HOME!;
      calls.push(j);
      if (failing(j)) return bad();
      const m = machine(home);
      if (j.includes("machine inspect")) return m ? ok(JSON.stringify([{ Resources: { CPUs: m.cpus, Memory: m.mem, DiskSize: m.disk } }])) : bad();
      if (j.includes("machine list")) return m ? ok(j.includes("{{.Running}}") ? `aw-${ID} ${m.running}\n` : `aw-${ID}\n`) : ok("");
      if (j.includes("machine init")) {
        const n = (f: string) => Number(args[args.indexOf(f) + 1]);
        putMachine(home, { disk: n("--disk-size"), cpus: n("--cpus"), mem: n("--memory"), running: false });
        return ok();
      }
      if (j.includes("machine start")) { putMachine(home, { ...m!, running: true }); return ok(); }
      if (j.includes("machine stop")) { if (m) putMachine(home, { ...m, running: false }); return ok(); }
      if (j.includes("machine rm")) { entries.delete(machineFile(home)); return ok(); }
      if (j.includes("machine ssh")) return ok(`${40 * GIB} ${20 * GIB} ${o.used ?? 12 * GIB}\n`);
      if (j.includes("system df")) return ok("[]");
      if (j.includes(" info")) return o.engineUp === false ? bad() : ok("{}");
      if (j.includes("volume ls")) return ok((o.volumes ?? []).join("\n"));
      if (j.includes(" pull ")) return o.pullOk === false ? bad() : ok();
      if (j.includes("image exists")) return ok();
      if (j.includes("container exists")) return { code: 1, stdout: "", stderr: "" };
      if (j.includes(" save ")) {
        if (j.includes("--multi-image-archive") && o.multiSaveFails) return bad();
        set(args[args.indexOf("-o") + 1]!, "tar");
        return ok();
      }
      if (j.includes(" load ")) { loads.push(args[args.indexOf("-i") + 1]!); return ok(); }
      return ok();
    },
  });
  putMachine(HOME, { disk: 40, cpus: 3, mem: 6144, running: true });
  set(`${HOME}/disk.raw`, "OLD");
  return { rt, fs, entries, calls, loads, machine, putMachine };
}

const code = async (p: Promise<unknown>): Promise<string> => {
  try { await p; } catch (e) { return e instanceof GrowDiskError ? e.code : `other:${String(e)}`; }
  return "resolved";
};
const journal = (s: ReturnType<typeof sim>) => (s.entries.has(JOURNAL) ? JSON.parse(s.entries.get(JOURNAL)!) : null);
const oldMachineBack = (s: ReturnType<typeof sim>) => {
  expect(s.entries.get(`${HOME}/disk.raw`)).toBe("OLD");
  expect(s.machine(HOME)).toMatchObject({ disk: 40, cpus: 3, mem: 6144 });
  expect(s.fs.exists(PREV)).toBe(false);
  expect(journal(s)).toBeNull();
  for (const t of ["images.tar", "images-0.tar", "images-1.tar", "images-2.tar"]) expect(s.entries.has(`/h/localaaa/${t}`)).toBe(false);
};

describe("planDiskShrink refusals (fail closed, nothing touched)", () => {
  it.each([
    ["target not smaller", {}, 40, "not_smaller"],
    ["below min_gib (12 GiB used + 10 floor = 30)", {}, 20, "below_min"],
    ["engine not answering", { engineUp: false }, 30, "engine_unreachable"],
    ["a named volume", { volumes: ["data", "cache"] }, 30, "named_volumes"],
    ["home.prev exists", { files: { [PREV]: "" } }, 30, "previous_exists"],
    ["an upgrade journal exists", { files: { [`${P.data}/upgrade.json`]: '{"v":1,"phase":"swapping"}' } }, 30, "upgrade_in_progress"],
    ["an unfinished resize journal", { files: { [JOURNAL]: JSON.stringify({ v: 1, phase: "begin", target_gib: 30, previous_gib: 40, cpus: 1, memory_mib: 1, tars: [] }) } }, 30, "resize_pending"],
    ["registry unreachable", { pullOk: false }, 30, "registry_unreachable"],
    ["host cannot hold both disks", { hostFree: 15 * GIB }, 30, "host_space"],
  ] as Array<[string, Opts, number, string]>)("%s", async (_n, o, target, expected) => {
    const s = sim(o);
    expect(await code(s.rt.shrinkDisk(ID, target, CORE))).toBe(expected);
    const mutating = s.calls.filter((c) => /machine (init|start|stop|rm)| save | load /.test(c));
    expect(mutating).toEqual([]);
    expect(s.fs.exists(PREV)).toBe(Boolean(o.files?.[PREV] !== undefined));
  });

  it("names the volumes in the refusal", async () => {
    const s = sim({ volumes: ["data", "cache"] });
    await expect(s.rt.planDiskShrink(ID, 30)).rejects.toThrow(/data, cache/);
  });

  it("an unreadable resize journal or upgrade journal refuses, never guesses", async () => {
    const s = sim({ files: { [JOURNAL]: "{nope" } });
    await expect(s.rt.planDiskShrink(ID, 30)).rejects.toBeInstanceOf(GrowDiskError);
  });

  it("any unexpected read error refuses with check_failed", async () => {
    const s = sim({ failAt: ["volume ls"] });
    expect(await code(s.rt.planDiskShrink(ID, 30))).toBe("check_failed");
  });
});

describe("shrinkDisk", () => {
  it("saves images, stops, journals, renames, builds at the target with the old CPU and RAM, starts, loads; commit keeps the old disk", async () => {
    const s = sim();
    expect(await s.rt.shrinkDisk(ID, 30, CORE)).toEqual({ previousGiB: 40, newGiB: 30 });
    const idx = (frag: string) => s.calls.findIndex((c) => c.includes(frag));
    expect(idx("save --multi-image-archive")).toBeLessThan(idx("machine stop"));
    expect(idx("machine stop")).toBeLessThan(idx("machine init"));
    expect(idx("machine init")).toBeLessThan(idx("machine start"));
    expect(idx("machine start")).toBeLessThan(idx(" load "));
    const save = s.calls.find((c) => c.includes(" save "))!;
    expect(save).toContain(POSTGRES_IMAGE);
    expect(save).toContain(REDIS_IMAGE);
    expect(save).toContain(CORE);
    const init = s.calls.find((c) => c.includes("machine init"))!;
    expect(init).toMatch(/--cpus 3 --memory 6144 --disk-size 30/);
    expect(s.machine(HOME)).toMatchObject({ disk: 30, running: true });
    expect(s.entries.get(`${PREV}/disk.raw`)).toBe("OLD");
    expect(journal(s)).toMatchObject({ phase: "renamed", target_gib: 30, previous_gib: 40 });
    s.rt.commitShrink(ID);
    expect(journal(s)).toMatchObject({ phase: "committed" });
    expect(s.entries.has("/h/localaaa/images.tar")).toBe(false);
    expect(s.rt.previousDisk(ID)).toEqual({ size_gib: 40, bytes_on_host: null });
    // the new machine never touches the old one's other siblings: only home / home.prev / archives / journal were written
    for (const k of s.entries.keys()) expect(k.startsWith("/h/localaaa/") || k.startsWith(P.data) || k.startsWith("/tmp") || k.startsWith(P.tmp)).toBe(true);
  });

  it("falls back to one archive per image when the multi-image archive fails", async () => {
    const s = sim({ multiSaveFails: true });
    await s.rt.shrinkDisk(ID, 30, CORE);
    expect(s.loads).toEqual(["/h/localaaa/images-0.tar", "/h/localaaa/images-1.tar", "/h/localaaa/images-2.tar"]);
  });

  it("loads the single archive when the multi-image archive works", async () => {
    const s = sim();
    await s.rt.shrinkDisk(ID, 30, CORE);
    expect(s.loads).toEqual(["/h/localaaa/images.tar"]);
  });

  it.each([
    ["saving the images (both ways)", ["save "], false],
    ["stopping the machine", ["machine stop"], false],
    ["initialising the new machine", ["machine init"], true],
    ["starting the new machine", ["machine start"], true],
    ["loading the images", [" load "], true],
  ] as Array<[string, string[], boolean]>)("a failure while %s puts the old machine back", async (_n, failAt, afterRename) => {
    const s = sim({ failAt });
    expect(await code(s.rt.shrinkDisk(ID, 30, CORE))).toBe("shrink_failed");
    oldMachineBack(s);
    if (afterRename) expect(s.calls.some((c) => c.includes("machine init"))).toBe(true);
  });

  it("when the rollback itself fails the error says so and the journal stays for the next start", async () => {
    const s = sim({ failAt: [" load "] });
    const realRename = s.fs.rename;
    s.fs.rename = (a, b) => { if (a === PREV) throw new Error("EBUSY"); realRename(a, b); };
    expect(await code(s.rt.shrinkDisk(ID, 30, CORE))).toBe("shrink_failed");
    expect(s.fs.exists(PREV)).toBe(true);
    expect(journal(s)).not.toBeNull();
  });

  it("rollbackShrink after a good shrink whose workspace never became healthy restores the old machine", async () => {
    const s = sim();
    await s.rt.shrinkDisk(ID, 30, CORE);
    await s.rt.rollbackShrink(ID);
    oldMachineBack(s);
  });
});

describe("recoverResize at the top of start()", () => {
  const j = (phase: string) => JSON.stringify({ v: 1, phase, target_gib: 30, previous_gib: 40, cpus: 3, memory_mib: 6144, tars: [] });

  it("no journal: nothing happens", async () => {
    const s = sim();
    await s.rt.recoverResize(ID);
    expect(s.calls).toEqual([]);
  });

  it("crash before the rename (begin): only the archives and the journal go", async () => {
    const s = sim({ files: { [JOURNAL]: j("begin"), "/h/localaaa/images.tar": "tar" } });
    await s.rt.recoverResize(ID);
    oldMachineBack(s);
  });

  it("crash after the rename, before the new machine existed: home.prev goes back", async () => {
    const s = sim({ files: { [JOURNAL]: j("renamed") } });
    s.fs.rename(HOME, PREV);
    await s.rt.recoverResize(ID);
    oldMachineBack(s);
  });

  it("crash with a half-built new machine: it is removed, the old one is back", async () => {
    const s = sim({ files: { [JOURNAL]: j("renamed") } });
    s.fs.rename(HOME, PREV);
    s.putMachine(HOME, { disk: 30, cpus: 3, mem: 6144, running: true });
    await s.rt.recoverResize(ID);
    oldMachineBack(s);
    expect(s.calls.some((c) => c.includes("machine rm"))).toBe(true);
  });

  it("a committed shrink is left alone", async () => {
    const s = sim({ files: { [JOURNAL]: j("committed") } });
    s.fs.rename(HOME, PREV);
    s.putMachine(HOME, { disk: 30, cpus: 3, mem: 6144, running: false });
    await s.rt.recoverResize(ID);
    expect(s.machine(HOME)).toMatchObject({ disk: 30 });
    expect(s.fs.exists(PREV)).toBe(true);
  });

  it("an unreadable journal stops the start", async () => {
    const s = sim({ files: { [JOURNAL]: "{garbage" } });
    await expect(s.rt.recoverResize(ID)).rejects.toThrow(/unreadable/);
    await expect(s.rt.start(({ id: ID, name: ID, sub: "s", uiPort: 9031, apiPort: 9032, createdAt: "t", cloud: "none" }) as never)).rejects.toThrow(/unreadable/);
    expect(s.calls.some((c) => c.includes("machine start") || c.includes("machine init"))).toBe(false);
  });

  it("start() itself runs the recovery before the machine step", async () => {
    const s = sim({ files: { [JOURNAL]: j("renamed") }, failAt: ["machine list"] });
    s.fs.rename(HOME, PREV);
    await s.rt.start(({ id: ID, name: ID, sub: "s", uiPort: 9031, apiPort: 9032, createdAt: "t", cloud: "none" }) as never).catch(() => undefined);
    expect(s.entries.get(`${HOME}/disk.raw`)).toBe("OLD");
    expect(journal(s)).toBeNull();
  });

  it("does not undo a shrink this process is running (the normal restart calls start())", async () => {
    const s = sim();
    await s.rt.shrinkDisk(ID, 30, CORE);
    await s.rt.recoverResize(ID); // journal says "renamed" but this process owns it
    expect(s.machine(HOME)).toMatchObject({ disk: 30 });
    expect(s.fs.exists(PREV)).toBe(true);
  });
});

describe("previous disk: restore and delete", () => {
  async function shrunk() {
    const s = sim();
    await s.rt.shrinkDisk(ID, 30, CORE);
    s.rt.commitShrink(ID);
    s.putMachine(HOME, { ...s.machine(HOME)!, running: false });
    return s;
  }

  it("restore stops, swaps the directories, starts, and keeps the shrunk disk as the previous one", async () => {
    const s = await shrunk();
    s.putMachine(HOME, { ...s.machine(HOME)!, running: true });
    await s.rt.restorePreviousDisk(ID);
    expect(s.machine(HOME)).toMatchObject({ disk: 40 });
    expect(s.machine(PREV)).toMatchObject({ disk: 30 });
    expect(journal(s)).toMatchObject({ phase: "committed", target_gib: 40, previous_gib: 30 });
    expect(s.rt.previousDisk(ID)?.size_gib).toBe(30);
  });

  it("swaps back when the restored machine does not start", async () => {
    const s = await shrunk();
    const flaky = sim({ failAt: ["machine start"] });
    // reuse the shrunk state in a runtime whose start fails
    for (const [k, v] of s.entries) flaky.entries.set(k, v);
    for (const k of [...flaky.entries.keys()]) if (!s.entries.has(k)) flaky.entries.delete(k);
    expect(await code(flaky.rt.restorePreviousDisk(ID))).toBe("shrink_failed");
    expect(flaky.machine(HOME)).toMatchObject({ disk: 30 });
    expect(flaky.machine(PREV)).toMatchObject({ disk: 40 });
    expect(journal(flaky)).toMatchObject({ phase: "committed", target_gib: 30, previous_gib: 40 });
  });

  it("restore with no previous disk is refused", async () => {
    const s = sim();
    expect(await code(s.rt.restorePreviousDisk(ID))).toBe("previous_missing");
  });

  it("delete removes only home.prev and the journal", async () => {
    const s = await shrunk();
    s.rt.deletePreviousDisk(ID);
    expect(s.fs.exists(PREV)).toBe(false);
    expect(journal(s)).toBeNull();
    expect(s.machine(HOME)).toMatchObject({ disk: 30 });
    expect(s.rt.previousDisk(ID)).toBeNull();
  });

  it("delete is refused while the shrink is not committed: home.prev is the rollback target", async () => {
    const s = sim();
    await s.rt.shrinkDisk(ID, 30, CORE); // phase stays "renamed" until commitShrink
    expect(journal(s)).toMatchObject({ phase: "renamed" });
    expect(s.rt.previousDisk(ID)).toBeNull();
    expect(() => s.rt.deletePreviousDisk(ID)).toThrow(GrowDiskError);
    expect(s.fs.exists(PREV)).toBe(true);
    expect(journal(s)).not.toBeNull();
  });

  it("delete with nothing kept is refused", () => {
    const s = sim();
    expect(() => s.rt.deletePreviousDisk(ID)).toThrow(GrowDiskError);
  });

  it("refuses an id that could point outside the homes root", () => {
    const s = sim();
    expect(() => s.rt.deletePreviousDisk("../etc")).toThrow(/invalid workspace id/);
  });

  it.each([
    ["after the first rename", (s: ReturnType<typeof sim>) => s.fs.rename(HOME, SWAP), 30],
    ["after the second rename", (s: ReturnType<typeof sim>) => { s.fs.rename(HOME, SWAP); s.fs.rename(PREV, HOME); }, 40],
    ["after the third rename, journal not yet updated", (s: ReturnType<typeof sim>) => { s.fs.rename(HOME, SWAP); s.fs.rename(PREV, HOME); s.fs.rename(SWAP, PREV); }, 40],
    ["before any rename", () => undefined, 30],
  ])("a crash %s ends on one whole machine", async (_n, crash, homeDisk) => {
    const s = await shrunk();
    const jj = journal(s);
    s.entries.set(JOURNAL, JSON.stringify({ ...jj, phase: "swapping", after: { target_gib: jj.previous_gib, previous_gib: jj.target_gib } }));
    crash(s);
    await s.rt.recoverResize(ID);
    expect(s.machine(HOME)).toMatchObject({ disk: homeDisk });
    expect(s.machine(PREV)).toMatchObject({ disk: homeDisk === 30 ? 40 : 30 });
    expect(s.entries.has(SWAP)).toBe(false);
    expect(journal(s)).toMatchObject({ phase: "committed", target_gib: homeDisk, previous_gib: homeDisk === 30 ? 40 : 30 });
  });

  it("a swapping journal stays as it is when the disk size cannot be read", async () => {
    const s = await shrunk();
    const jj = journal(s);
    s.entries.set(JOURNAL, JSON.stringify({ ...jj, phase: "swapping", after: { target_gib: jj.previous_gib, previous_gib: jj.target_gib } }));
    s.putMachine(HOME, { ...s.machine(HOME)!, disk: undefined as unknown as number }); // inspect answers without a DiskSize
    await s.rt.recoverResize(ID);
    expect(journal(s)).toMatchObject({ phase: "swapping" });
  });

  it("an unreadable journal with a kept disk says so in the shrink state, and offers no delete", async () => {
    const s = sim({ files: { [JOURNAL]: "{garbage" } });
    s.fs.rename(HOME, PREV);
    const st = await s.rt.shrinkState(ID);
    expect(st.previous).toBeNull();
    expect(st.blockers.join(" ")).toMatch(/unreadable/);
    expect(() => s.rt.deletePreviousDisk(ID)).toThrow(GrowDiskError);
  });
});

describe("the moment with no machine", () => {
  it("stop() (launch cleanup, a retry) is a no-op when the machine does not exist yet, and never stops anything", async () => {
    const s = sim();
    s.fs.rename(HOME, PREV); // right after the rename: no machine under `home`
    await s.rt.stop(ID);
    expect(s.calls.some((c) => c.includes("machine stop"))).toBe(false);
  });
});

describe("shrinkState (what Settings shows)", () => {
  it("offers a shrink when nothing blocks it", async () => {
    const s = sim();
    expect(await s.rt.shrinkState(ID)).toMatchObject({ supported: true, blockers: [], previous: null });
  });
  it("lists named volumes and a kept disk as plain blockers", async () => {
    const s = sim({ volumes: ["data"], files: { [PREV]: "" } });
    const r = await s.rt.shrinkState(ID);
    expect(r.supported).toBe(false);
    expect(r.blockers.join(" ")).toMatch(/volume "data"/);
    expect(r.blockers.join(" ")).toMatch(/previous disk/i);
    expect(r.previous).not.toBeNull();
    for (const b of r.blockers) expect(b).not.toMatch(/podman/i);
  });
});
