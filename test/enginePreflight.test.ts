import { describe, expect, it } from "vitest";
import {
  ENGINE_MIN_FREE_BYTES,
  FLOOR_OVERRIDE_FILE,
  PULL_CACHE_MS,
  createEnginePreflight,
  resolveFloor,
  type EngineProbe,
  type Floor,
} from "../src/main/enginePreflight";
import { ENGINE_PREFLIGHT_COPY, lowSpaceCopy } from "../src/shared/errorCopy";

const GIB = 1024 ** 3;
const dflt: Floor = { bytes: ENGINE_MIN_FREE_BYTES, source: "default" };

function probe(over: Partial<EngineProbe> = {}, log: string[] = []): EngineProbe {
  return {
    reachable: async () => (log.push("reachable"), true),
    storage: async () => (log.push("storage"), { totalBytes: 80 * GIB, freeBytes: 50 * GIB, reclaimableBytes: 5 * GIB }),
    floor: () => dflt,
    testPull: async () => (log.push("pull"), true),
    ...over,
  };
}

describe("floor override (raise only)", () => {
  it("default is 10 GiB with source default", () => {
    expect(resolveFloor(null)).toEqual({ bytes: 10 * GIB, source: "default" });
    expect(FLOOR_OVERRIDE_FILE).toBe("min-free-gib");
  });
  it("a higher value raises the floor and reports source override", () => {
    expect(resolveFloor("500")).toEqual({ bytes: 500 * GIB, source: "override" });
    expect(resolveFloor(" 12.5\n")).toEqual({ bytes: 12.5 * GIB, source: "override" });
  });
  it.each(["9", "10", "0", "1", "-5", "abc", "", "12abc", "1e3", "NaN", "Infinity", "0x20", "999999999"])("ignores %j", (raw) => {
    expect(resolveFloor(raw)).toEqual(dflt);
  });
});

describe("preflight order, first failure wins", () => {
  it("passes when reachable, roomy and the pull works", async () => {
    expect(await createEnginePreflight().run("w", probe())).toEqual({ ok: true });
  });
  it("1. unreachable stops before anything else is read", async () => {
    const log: string[] = [];
    const r = await createEnginePreflight().run("w", probe({ reachable: async () => (log.push("reachable"), false) }, log));
    expect(r).toMatchObject({ ok: false, code: "engine_unreachable", action: { kind: "restart_app" } });
    expect(log).toEqual(["reachable"]);
  });
  it("1b. a probe that throws counts as unreachable", async () => {
    const r = await createEnginePreflight().run("w", probe({ reachable: async () => { throw new Error("x"); } }));
    expect(r.code).toBe("engine_unreachable");
  });
  it("1c. storage that cannot be read counts as unreachable", async () => {
    const r = await createEnginePreflight().run("w", probe({ storage: async () => { throw new Error("df failed"); } }));
    expect(r.code).toBe("engine_unreachable");
  });
  it("2. low space stops before the pull and offers Free up space", async () => {
    const log: string[] = [];
    const r = await createEnginePreflight().run("w", probe({ storage: async () => ({ totalBytes: 80 * GIB, freeBytes: 4 * GIB, reclaimableBytes: 20 * GIB }) }, log));
    expect(r).toEqual({
      ok: false,
      code: "engine_low_space",
      free_bytes: 4 * GIB,
      floor_bytes: 10 * GIB,
      shortfall_bytes: 6 * GIB,
      message: lowSpaceCopy(4 * GIB, 10 * GIB),
      action: { kind: "free_up_space", label: ENGINE_PREFLIGHT_COPY.actions.free_up_space },
    });
    expect(log).not.toContain("pull");
  });
  it("2b. exactly at the floor passes, one byte under fails", async () => {
    const at = probe({ storage: async () => ({ totalBytes: 80 * GIB, freeBytes: 10 * GIB, reclaimableBytes: null }) });
    expect((await createEnginePreflight().run("a", at)).ok).toBe(true);
    const under = probe({ storage: async () => ({ totalBytes: 80 * GIB, freeBytes: 10 * GIB - 1, reclaimableBytes: null }) });
    expect((await createEnginePreflight().run("b", under)).code).toBe("engine_low_space");
  });
  it("3. a failed test pull says to check the connection", async () => {
    const r = await createEnginePreflight().run("w", probe({ testPull: async () => false }));
    expect(r).toMatchObject({ ok: false, code: "engine_pull_failed", action: { kind: "check_connection" } });
    expect((await createEnginePreflight().run("w", probe({ testPull: async () => { throw new Error("x"); } }))).code).toBe("engine_pull_failed");
  });
  it("an override floor above free space blocks with the override's numbers", async () => {
    const r = await createEnginePreflight().run("w", probe({ floor: () => resolveFloor("500") }));
    expect(r.code).toBe("engine_low_space");
    expect(r.message).toBe(lowSpaceCopy(50 * GIB, 500 * GIB));
  });
});

describe("test pull caching", () => {
  it("a success is cached for a few minutes and then repeated", async () => {
    let t = 1_000;
    const log: string[] = [];
    const pf = createEnginePreflight(() => t);
    await pf.run("w", probe({}, log));
    t += PULL_CACHE_MS - 1;
    await pf.run("w", probe({}, log));
    expect(log.filter((l) => l === "pull")).toHaveLength(1);
    t += 2;
    await pf.run("w", probe({}, log));
    expect(log.filter((l) => l === "pull")).toHaveLength(2);
  });
  it("a failure is never cached, so Try again really retries", async () => {
    const log: string[] = [];
    const pf = createEnginePreflight(() => 5);
    await pf.run("w", probe({ testPull: async () => (log.push("pull"), false) }));
    expect((await pf.run("w", probe({}, log))).ok).toBe(true);
    expect(log.filter((l) => l === "pull")).toHaveLength(2);
  });
  it("is per workspace, and the cache never hides low space or the floor", async () => {
    const pf = createEnginePreflight(() => 5);
    const log: string[] = [];
    await pf.run("a", probe({}, log));
    await pf.run("b", probe({}, log));
    expect(log.filter((l) => l === "pull")).toHaveLength(2);
    const r = await pf.run("a", probe({ floor: () => resolveFloor("500") }));
    expect(r.code).toBe("engine_low_space");
  });
});
