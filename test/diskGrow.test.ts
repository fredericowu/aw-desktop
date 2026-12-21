import { describe, expect, it } from "vitest";
import { DiskGrower, GROW_UNSUPPORTED_REASON, SHRINK_UNSUPPORTED_REASON_BUILD, SHRINK_UNSUPPORTED_REASON_PLATFORM, minDiskGiB, type DiskGrowDeps } from "../src/main/diskGrow";
import { GrowDiskError } from "../src/main/localRuntime";

const GIB = 1024 ** 3;
const RESERVE = 10 * GIB;
const settle = () => new Promise((r) => setTimeout(r, 0));

function make(over: Partial<DiskGrowDeps> = {}, state: { busy?: boolean } = {}) {
  const log: string[] = [];
  const tracked: Promise<unknown>[] = [];
  let held = false;
  const deps: DiskGrowDeps = {
    plan: async (_id, gib) => {
      log.push(`plan ${gib}`);
      return { currentGiB: 40, hostFreeBytes: 500 * GIB };
    },
    grow: async (_id, gib) => {
      log.push(`grow ${gib}`);
      return { previousGiB: 40, newGiB: gib };
    },
    restart: async () => {
      log.push("restart");
      return true;
    },
    read: async () => ({ currentGiB: 40, hostFreeBytes: 100 * GIB }),
    claim: () => {
      if (state.busy || held) return false;
      held = true;
      return true;
    },
    release: () => {
      held = false;
      log.push("release");
    },
    track: (work) => {
      const p = work();
      tracked.push(p);
      return p;
    },
    ...over,
  };
  return { g: new DiskGrower(deps, RESERVE), log, isHeld: () => held, tracked };
}

describe("DiskGrower", () => {
  it("answers 202, grows, restarts, then releases the slot and reports done", async () => {
    const { g, log, isHeld } = make();
    const r = await g.start("a", 80);
    expect(r.status).toBe(202);
    expect(isHeld()).toBe(true); // held through the background run
    await settle();
    expect(log).toEqual(["plan 80", "grow 80", "restart", "release"]);
    expect(g.current("a")).toMatchObject({ state: "done", target_gib: 80, previous_gib: 40 });
    expect(isHeld()).toBe(false);
  });
  it("409 busy when another operation holds the slot, and nothing is planned or stopped", async () => {
    const { g, log } = make({}, { busy: true });
    const r = await g.start("a", 80);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("busy");
    expect(log).toEqual([]);
    expect(g.current("a").state).toBe("idle");
  });
  it("a second grow while one runs is refused 409", async () => {
    let finish: () => void = () => undefined;
    const { g } = make({ grow: () => new Promise((res) => { finish = () => res({ previousGiB: 40, newGiB: 80 }); }) });
    expect((await g.start("a", 80)).status).toBe(202);
    expect((await g.start("a", 120)).status).toBe(409);
    finish();
    await settle();
    expect(g.current("a").state).toBe("done");
  });
  it("a refused plan is 400 with the reason, stops nothing, and releases the slot", async () => {
    const { g, log, isHeld } = make({ plan: async () => { throw new GrowDiskError("not_larger", "already 40"); } });
    const r = await g.start("a", 40);
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ ok: false, error: "not_larger", message: "already 40" });
    expect(log).toEqual(["release"]);
    expect(isHeld()).toBe(false);
    expect(g.current("a").state).toBe("idle");
  });
  it("a failed grow still restarts the workspace, reports failed with the message, and releases", async () => {
    const { g, log } = make({ grow: async () => { throw new GrowDiskError("set_failed", "could not resize"); } });
    await g.start("a", 80);
    await settle();
    expect(log).toEqual(["plan 80", "restart", "release"]);
    expect(g.current("a")).toMatchObject({ state: "failed", code: "set_failed", message: "could not resize" });
  });
  it("a failed grow whose restart also fails says to use Retry", async () => {
    const { g } = make({ grow: async () => { throw new GrowDiskError("set_failed", "x"); }, restart: async () => { throw new Error("no"); } });
    await g.start("a", 80);
    await settle();
    expect(g.current("a").state).toBe("failed");
    expect(g.current("a").message).toContain("Retry");
  });
  it("a successful grow whose restart fails is failed with restart_failed, not done", async () => {
    const { g, isHeld } = make({ restart: async () => false });
    await g.start("a", 80);
    await settle();
    expect(g.current("a")).toMatchObject({ state: "failed", code: "restart_failed" });
    expect(isHeld()).toBe(false);
  });
  it("an unexpected error text is never leaked to the user", async () => {
    const { g } = make({ grow: async () => { throw new Error("/Users/secret/path exploded"); } });
    await g.start("a", 80);
    await settle();
    expect(g.current("a").message).not.toContain("secret");
    expect(g.current("a").code).toBe("grow_failed");
  });
  it("the whole run is registered with the lifecycle so quit waits for it: pending while the resize is, settled only after release", async () => {
    let finish: () => void = () => undefined;
    const { g, tracked, log } = make({ grow: () => new Promise((res) => { finish = () => res({ previousGiB: 40, newGiB: 80 }); }) });
    await g.start("a", 80);
    expect(tracked).toHaveLength(1);
    let settled = false;
    void tracked[0]!.then(() => { settled = true; });
    await settle();
    expect(settled).toBe(false); // what stopAll would be awaiting
    finish();
    await tracked[0];
    expect(log.at(-1)).toBe("release");
    expect(g.current("a").state).toBe("done");
  });
  it("status belongs to the workspace that asked: another workspace reads idle during and after", async () => {
    let finish: () => void = () => undefined;
    const { g } = make({ grow: () => new Promise((res) => { finish = () => res({ previousGiB: 40, newGiB: 80 }); }) });
    await g.start("a", 80);
    expect(g.current("a").state).toBe("running");
    expect(g.current("b")).toEqual({ state: "idle" });
    finish();
    await settle();
    expect(g.current("a").state).toBe("done");
    expect(g.current("b")).toEqual({ state: "idle" });
  });
  it("options: grow_supported false with a reason and no sizes when the platform cannot grow", async () => {
    const { g } = make({ supported: () => false });
    expect(await g.options("a")).toMatchObject({ options_gib: [], grow_supported: false, grow_unsupported_reason: GROW_UNSUPPORTED_REASON });
  });

  it("options: grow_supported true on a platform that can grow", async () => {
    const { g } = make({ supported: () => true });
    expect(await g.options("a")).toMatchObject({ grow_supported: true });
  });

  it("options: only sizes above current that the host can hold with the reserve", async () => {
    // 40 now, 100 GiB free: 80 needs 40+10=50 ok, 120 needs 80+10=90 ok, 160 needs 120+10=130 no.
    const { g } = make();
    expect(await g.options("a")).toMatchObject({ current_gib: 40, host_free_bytes: 100 * GIB, options_gib: [80, 120], max_gib: 2048 });
    const none = make({ read: async () => ({ currentGiB: 40, hostFreeBytes: 49 * GIB }) });
    expect((await none.g.options("a")).options_gib).toEqual([]);
    const unknown = make({ read: async () => ({ currentGiB: null, hostFreeBytes: 500 * GIB }) });
    expect((await unknown.g.options("a")).options_gib).toEqual([]);
    const big = make({ read: async () => ({ currentGiB: 200, hostFreeBytes: 900 * GIB }) });
    expect((await big.g.options("a")).options_gib).toEqual([240, 320, 480, 640]);
  });
  it("options: adds used_bytes and min_gib, and says this build cannot shrink yet", async () => {
    const { g } = make({ read: async () => ({ currentGiB: 40, hostFreeBytes: 100 * GIB, usedBytes: 12 * GIB, minGiB: 30 }) });
    expect(await g.options("a")).toMatchObject({
      used_bytes: 12 * GIB, min_gib: 30, shrink_supported: false, shrink_unsupported_reason: SHRINK_UNSUPPORTED_REASON_BUILD, shrink_blockers: [], previous_disk: null,
    });
  });
  it("options: used_bytes and min_gib are null when the engine did not answer", async () => {
    const { g } = make();
    expect(await g.options("a")).toMatchObject({ used_bytes: null, min_gib: null });
  });
  it("options: Windows keeps grow_supported false and gets a plain shrink reason", async () => {
    const { g } = make({ supported: () => false });
    const o = await g.options("a");
    expect(o).toMatchObject({ grow_supported: false, shrink_supported: false, shrink_unsupported_reason: SHRINK_UNSUPPORTED_REASON_PLATFORM, previous_disk: null });
    expect(o.shrink_unsupported_reason).not.toMatch(/podman/i);
  });
  it("options: a build with shrink reports its state, blockers and kept disk", async () => {
    const previous = { size_gib: 80, bytes_on_host: 9 * GIB };
    const { g } = make({ shrinkState: async () => ({ supported: false, reason: "no", blockers: ["named volume data"], previous }) });
    expect(await g.options("a")).toMatchObject({ shrink_supported: false, shrink_unsupported_reason: "no", shrink_blockers: ["named volume data"], previous_disk: previous });
  });
  it("options: a failing shrink check is reported as not supported, never thrown", async () => {
    const { g } = make({ shrinkState: async () => { throw new Error("boom"); } });
    expect(await g.options("a")).toMatchObject({ shrink_supported: false, grow_supported: true });
  });
  it("minDiskGiB rounds used plus floor up to a multiple of 10", () => {
    expect(minDiskGiB(12 * GIB, 10 * GIB)).toBe(30);
    expect(minDiskGiB(10 * GIB, 10 * GIB)).toBe(20);
    expect(minDiskGiB(0, 10 * GIB)).toBe(10);
  });
});

describe("DiskGrower shrink and previous disk", () => {
  function shrinkMake(over: Partial<DiskGrowDeps> = {}, shrinkOver: Partial<NonNullable<DiskGrowDeps["shrink"]>> = {}) {
    const log: string[] = [];
    const shrink: NonNullable<DiskGrowDeps["shrink"]> = {
      plan: async (_id, gib) => { log.push(`splan ${gib}`); return { currentGiB: 40 }; },
      run: async (_id, gib) => { log.push(`shrink ${gib}`); return {}; },
      rollback: async () => { log.push("rollback"); },
      commit: () => { log.push("commit"); },
      ...shrinkOver,
    };
    const previous: NonNullable<DiskGrowDeps["previous"]> = {
      exists: () => true,
      restore: async () => { log.push("restore"); },
      delete: () => { log.push("delete"); },
    };
    const m = make({ shrink, previous, restart: async () => { log.push("restart"); return true; }, ...over });
    // reuse the harness slot log: keep one combined timeline
    return { ...m, log, mlog: m.log };
  }

  it("a smaller size without confirm_shrink is 400 shrink_confirm_required and nothing runs", async () => {
    const { g, log } = shrinkMake();
    const r = await g.start("a", 30);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("shrink_confirm_required");
    expect(log).toEqual([]);
    expect(g.current("a").state).toBe("idle");
  });
  it("a smaller size in a build without shrink is refused 400 unsupported", async () => {
    const { g } = make();
    const r = await g.start("a", 30, { confirmShrink: true });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("unsupported");
  });
  it("a confirmed shrink: plan, run, normal restart, commit, release, done", async () => {
    const { g, log, mlog } = shrinkMake();
    const r = await g.start("a", 30, { confirmShrink: true });
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ operation: "shrink", target_gib: 30, previous_gib: 40 });
    await settle();
    expect(log).toEqual(["splan 30", "shrink 30", "restart", "commit"]);
    expect(mlog).toContain("release");
    expect(g.current("a")).toMatchObject({ state: "done", operation: "shrink", target_gib: 30 });
  });
  it("a refused shrink plan is 400 with its reason and the slot is released", async () => {
    const { g, mlog, isHeld } = shrinkMake({}, { plan: async () => { throw new GrowDiskError("named_volumes", "lost: data"); } });
    const r = await g.start("a", 30, { confirmShrink: true });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ error: "named_volumes", message: "lost: data" });
    expect(isHeld()).toBe(false);
    expect(mlog).toContain("release");
  });
  it("a failed shrink still restarts, never commits, and says it failed", async () => {
    const { g, log } = shrinkMake({}, { run: async () => { throw new GrowDiskError("shrink_failed", "back on the old disk"); } });
    await g.start("a", 30, { confirmShrink: true });
    await settle();
    expect(log).toEqual(["splan 30", "restart"]);
    expect(g.current("a")).toMatchObject({ state: "failed", code: "shrink_failed", message: "back on the old disk" });
  });
  it("a good shrink whose workspace does not start is rolled back and started on the old machine", async () => {
    let n = 0;
    const { g, log } = shrinkMake({ restart: async () => { n++; log2.push(`restart${n}`); return n > 1; } });
    const log2: string[] = [];
    await g.start("a", 30, { confirmShrink: true });
    await settle();
    expect(log2).toEqual(["restart1", "restart2"]);
    expect(log).not.toContain("commit");
    expect(log).toContain("rollback");
    expect(g.current("a")).toMatchObject({ state: "failed" });
    expect(g.current("a").message).toMatch(/previous disk is back/);
  });
  it("the whole shrink is tracked and a failing commit is reported, not hidden", async () => {
    const { g, tracked } = shrinkMake({}, { commit: () => { throw new Error("disk full"); } });
    await g.start("a", 30, { confirmShrink: true });
    expect(tracked).toHaveLength(1);
    await settle();
    expect(g.current("a")).toMatchObject({ state: "failed", code: "commit_failed" });
  });
  it("restore and delete run in the slot, restart after, and report", async () => {
    const { g, log, mlog } = shrinkMake();
    expect((await g.startPrevious("a", "restore")).status).toBe(202);
    await settle();
    expect(log).toEqual(["restore", "restart"]);
    expect(g.current("a")).toMatchObject({ state: "done", operation: "restore" });
    expect((await g.startPrevious("a", "delete")).status).toBe(202);
    await settle();
    expect(log).toEqual(["restore", "restart", "delete", "restart"]);
    expect(mlog.filter((x) => x === "release")).toHaveLength(2);
  });
  it("a failed restore still restarts and says so", async () => {
    const m = make({
      previous: { exists: () => true, restore: async () => { throw new GrowDiskError("previous_missing", "nothing to restore"); }, delete: () => undefined },
    });
    await m.g.startPrevious("a", "restore");
    await settle();
    expect(m.log).toContain("restart");
    expect(m.g.current("a")).toMatchObject({ state: "failed", operation: "restore", code: "previous_missing", message: "nothing to restore" });
  });
  it("previous: 409 when busy, 400 when nothing is kept, 400 in a build without it", async () => {
    expect((await shrinkMake({}, {}).g.startPrevious("a", "delete")).status).toBe(202);
    const busyOne = make({ previous: { exists: () => true, restore: async () => undefined, delete: () => undefined } }, { busy: true });
    expect((await busyOne.g.startPrevious("a", "delete")).status).toBe(409);
    const none = make({ previous: { exists: () => false, restore: async () => undefined, delete: () => undefined } });
    expect((await none.g.startPrevious("a", "delete")).body.error).toBe("previous_missing");
    expect((await make().g.startPrevious("a", "delete")).body.error).toBe("unsupported");
  });
  it("options: a build with shrink returns the kept disk, and while running it does not ask the machine", async () => {
    let asked = 0;
    const { g } = shrinkMake({ shrinkState: async () => { asked++; return { supported: true, blockers: [], previous: { size_gib: 80, bytes_on_host: null } }; } });
    const o = await g.options("a");
    expect(o).toMatchObject({ shrink_supported: true, previous_disk: { size_gib: 80 } });
    expect(asked).toBe(1);
    await g.start("a", 30, { confirmShrink: true });
    await g.options("a");
    expect(asked).toBe(1); // running: not asked again
  });
});
