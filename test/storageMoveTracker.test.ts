import { describe, expect, it } from "vitest";
import { StorageMoveTracker } from "../src/main/storageMoveTracker";

const GB = 1024 ** 3;
function make() {
  let t = 1_000_000;
  const tr = new StorageMoveTracker(() => t);
  return { tr, tick: (ms: number) => (t += ms) };
}

describe("StorageMoveTracker", () => {
  it("reports phase, bytes, percent, rate, ETA and elapsed while copying", () => {
    const { tr, tick } = make();
    tr.begin("w1", "/Volumes/X");
    tr.progress({ slug: "w1", phase: "copying", doneBytes: 0, totalBytes: 100 * GB });
    tick(10_000);
    tr.progress({ slug: "w1", phase: "copying", doneBytes: 10 * GB, totalBytes: 100 * GB });
    const s = tr.snapshot("w1")!;
    expect(s.status).toBe("running");
    expect(s.phase).toBe("copying");
    expect(s.percent).toBe(10);
    expect(s.doneBytes).toBe(10 * GB);
    expect(s.totalBytes).toBe(100 * GB);
    expect(s.rateBytesPerSec).toBe(GB);
    expect(s.etaSec).toBe(90);
    expect(s.elapsedSec).toBe(10);
    expect(tr.active).toEqual({ slug: "w1", target: "/Volumes/X" });
  });

  it("verify gets its own progress and rate, restarted at the phase change", () => {
    const { tr, tick } = make();
    tr.begin("w1", "/Volumes/X");
    tr.progress({ slug: "w1", phase: "copying", doneBytes: 100, totalBytes: 100 });
    tick(5000);
    tr.progress({ slug: "w1", phase: "verifying", doneBytes: 0, totalBytes: 100 });
    expect(tr.snapshot("w1")!.rateBytesPerSec).toBeNull();
    tick(10_000);
    tr.progress({ slug: "w1", phase: "verifying", doneBytes: 50, totalBytes: 100 });
    const s = tr.snapshot("w1")!;
    expect(s.phase).toBe("verifying");
    expect(s.percent).toBe(50);
    expect(s.rateBytesPerSec).toBe(5);
    expect(s.etaSec).toBe(10);
  });

  it("phases without byte counts have no percent, rate or ETA", () => {
    const { tr } = make();
    tr.begin("w1", null);
    tr.progress({ slug: "w1", phase: "starting" });
    const s = tr.snapshot("w1")!;
    expect([s.percent, s.rateBytesPerSec, s.etaSec, s.doneBytes]).toEqual([null, null, null, null]);
  });

  it("keeps the result until dismissed, freezes elapsed, and frees active", () => {
    const { tr, tick } = make();
    tr.begin("w1", "/Volumes/X");
    tick(3000);
    tr.finish("w1", { ok: false, message: "The destination ran out of space. Nothing was changed.", code: "not_enough_space", restored: true });
    tick(60_000);
    const s = tr.snapshot("w1")!;
    expect(s.status).toBe("failed");
    expect(s.message).toContain("ran out of space");
    expect(s.code).toBe("not_enough_space");
    expect(s.elapsedSec).toBe(3);
    expect(tr.active).toBeNull();
    tr.dismiss("w1");
    expect(tr.snapshot("w1")).toBeNull();
  });

  it("a running move cannot be dismissed, and late progress after finish is ignored", () => {
    const { tr } = make();
    tr.begin("w1", null);
    tr.dismiss("w1");
    expect(tr.snapshot("w1")?.status).toBe("running");
    tr.finish("w1", { ok: true, message: "Done." });
    tr.progress({ slug: "w1", phase: "copying", doneBytes: 5, totalBytes: 10 });
    expect(tr.snapshot("w1")?.status).toBe("done");
    expect(tr.snapshot("w1")?.percent).toBeNull();
  });

  it("rate and ETA go unknown when no bytes arrive for a while", () => {
    const { tr, tick } = make();
    tr.begin("w1", "/Volumes/X");
    tr.progress({ slug: "w1", phase: "copying", doneBytes: 0, totalBytes: 100 });
    tick(2000);
    tr.progress({ slug: "w1", phase: "copying", doneBytes: 10, totalBytes: 100 });
    expect(tr.snapshot("w1")!.etaSec).not.toBeNull();
    tick(30_000);
    const s = tr.snapshot("w1")!;
    expect([s.rateBytesPerSec, s.etaSec]).toEqual([null, null]);
  });

  it("chunk-rate progress is coalesced so the window keeps its span", () => {
    const { tr, tick } = make();
    tr.begin("w1", "/Volumes/X");
    for (let i = 0; i < 2000; i++) {
      tick(10);
      tr.progress({ slug: "w1", phase: "copying", doneBytes: i * 10, totalBytes: 1_000_000 });
    }
    // 20 s of events at 10 ms: a 400-sample cap would only span 4 s; coalesced it spans the whole window.
    expect(tr.snapshot("w1")!.rateBytesPerSec).toBe(1000);
    expect((tr as unknown as { entries: Map<string, { samples: unknown[] }> }).entries.get("w1")!.samples.length).toBeLessThan(60);
  });
});
