import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageStats, renameImageVolume, resizeImage, type Hdiutil, type ImageFs } from "../src/main/diskImage";
import { parseLimits, planResize, validateVolname, type ResizeFacts } from "../src/shared/diskImage";

const GIB = 1024 ** 3;
const SECT = 512;
// `hdiutil resize -limits` prints min, current, max in 512-byte sectors, tab separated (a 2 GB image reads a few sectors short).
const limitsOut = (minB: number, capB: number) => `${minB / SECT}\t${capB / SECT - 80}\t274877906864\n`;
const facts = (over: Partial<ResizeFacts> = {}): ResizeFacts => ({
  limits: { minBytes: 1 * GIB, capBytes: 100 * GIB - 80 * SECT, maxBytes: 2 ** 47 },
  usedBytes: 10 * GIB,
  fileBytes: 10 * GIB,
  hostFreeBytes: 500 * GIB,
  ...over,
});

describe("parseLimits / validateVolname", () => {
  it("reads min, current and max from the tab separated sector counts", () => {
    expect(parseLimits("86016\t4194224\t274877906864\n")).toEqual({ minBytes: 86016 * 512, capBytes: 4194224 * 512, maxBytes: 274877906864 * 512 });
    expect(parseLimits("garbage")).toBeNull();
  });
  it("accepts a plain label and refuses slashes, colons, dot-leading, blank, padded and over-long names", () => {
    expect(validateVolname("AW Disk")).toBeNull();
    for (const bad of ["a/b", "a:b", ".hidden", "", "   ", " x", "x ", "a".repeat(28)]) expect(validateVolname(bad), bad).not.toBeNull();
  });
});

describe("planResize", () => {
  it("grows without confirmation, comparing in whole GB (the cap reads a few sectors short)", () => {
    expect(planResize(200, facts(), false)).toEqual({ ok: true, direction: "grow", needsConfirm: false });
    expect(planResize(100, facts(), false)).toMatchObject({ ok: false, message: /already has that size/ });
  });
  it("refuses a grow the host drive cannot hold (cap minus what the file already takes, plus the reserve)", () => {
    expect(planResize(200, facts({ hostFreeBytes: 150 * GIB }), false)).toMatchObject({ ok: false, message: /at most 158 GB/ });
    expect(planResize(200, facts({ hostFreeBytes: 192 * GIB }), false).ok).toBe(true);
  });
  it("a shrink needs confirmation and never goes below stored bytes plus the margin", () => {
    expect(planResize(50, facts(), false)).toMatchObject({ ok: false, message: /Confirm the shrink/ });
    expect(planResize(50, facts(), true)).toEqual({ ok: true, direction: "shrink", needsConfirm: true });
    expect(planResize(12, facts(), true)).toMatchObject({ ok: false, message: /cannot be made smaller than 12 GB/ });
    expect(planResize(11, facts(), true).ok).toBe(false);
    expect(planResize(10, facts({ usedBytes: 100 * GIB }), true).ok).toBe(false);
  });
  it("honours hdiutil's own floor over the stored bytes", () => {
    const f = facts({ usedBytes: 1 * GIB, limits: { minBytes: 40 * GIB, capBytes: 100 * GIB, maxBytes: 2 ** 47 } });
    expect(planResize(30, f, true).ok).toBe(false);
    expect(planResize(40, f, true).ok).toBe(true);
  });
  it("the product minimum and maximum still apply", () => {
    expect(planResize(10, facts(), true)).toMatchObject({ ok: false, message: /at least 20/ });
    expect(planResize(5000, facts(), false)).toMatchObject({ ok: false, message: /at most 4096/ });
    expect(planResize(1.5, facts(), false).ok).toBe(false);
  });
});

function fakeFs(over: Partial<ImageFs> = {}): ImageFs {
  return { usedBytes: () => 10 * GIB, totalBytes: () => 200 * GIB, fileBytes: () => 10 * GIB, freeBytes: () => 500 * GIB, ...over };
}
// The image file has to exist: ensureImageMounted refuses to attach a path that is not there.
const imgDir = mkdtempSync(join(tmpdir(), "awimg-"));
writeFileSync(join(imgDir, "aw-disk.sparseimage"), "");
const img = { path: join(imgDir, "aw-disk.sparseimage"), mountPoint: "/Volumes/AW Disk" };
const ok = (stdout = ""): { code: number; stdout: string; stderr: string } => ({ code: 0, stdout, stderr: "" });
const ATTACHED = `<plist version="1.0"><dict><key>images</key><array><dict><key>image-path</key><string>${img.path}</string><key>system-entities</key><array><dict><key>dev-entry</key><string>/dev/disk9s1</string><key>mount-point</key><string>/Volumes/AW Disk</string></dict></array></dict></array></dict></plist>`;
const ATTACH_OUT = `<plist version="1.0"><dict><key>system-entities</key><array><dict><key>mount-point</key><string>/Volumes/AW Disk</string></dict></array></dict></plist>`;

/** A scripted hdiutil: tracks attached state and the size, so the order of calls is checked. */
function fakeHdiutil(opts: { busy?: boolean; resizeFails?: boolean; sizeAfter?: number } = {}) {
  const calls: string[][] = [];
  const st = { attached: true, capGb: 100 };
  const run: Hdiutil = async (a) => {
    calls.push(a);
    const [cmd, ...rest] = a;
    if (cmd === "resize" && rest[0] === "-limits") return ok(limitsOut(1 * GIB, st.capGb * GIB));
    if (cmd === "resize") {
      if (st.attached) return { code: 1, stdout: "", stderr: "Resource temporarily unavailable (35)" };
      if (opts.resizeFails) return { code: 1, stdout: "", stderr: "resize: failed" };
      st.capGb = opts.sizeAfter ?? Number(/^(\d+)g$/.exec(rest[1]!)![1]);
      return ok();
    }
    if (cmd === "detach") {
      if (opts.busy) return { code: 16, stdout: "", stderr: "hdiutil: couldn't unmount: Resource busy" };
      st.attached = false;
      return ok();
    }
    if (cmd === "attach") {
      st.attached = true;
      return ok(ATTACH_OUT);
    }
    if (cmd === "info") return ok(st.attached ? ATTACHED : "<plist version=\"1.0\"><dict><key>images</key><array/></dict></plist>");
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  return { run, calls, st };
}

describe("resizeImage (mocked hdiutil)", () => {
  it("grows: stops the workspaces, detaches (no force), resizes the detached image, mounts it again", async () => {
    const h = fakeHdiutil();
    const order: string[] = [];
    const r = await resizeImage(img, 200, false, { run: h.run, fs: fakeFs() }, async () => void order.push("stopped"));
    expect(r).toEqual({ ok: true });
    const verbs = h.calls.map((c) => c.join(" "));
    expect(verbs).toContain(`resize -size 200g ${img.path}`);
    expect(verbs.indexOf(`detach ${img.mountPoint}`)).toBeLessThan(verbs.indexOf(`resize -size 200g ${img.path}`));
    expect(verbs.findIndex((v) => v.startsWith("attach"))).toBeGreaterThan(verbs.indexOf(`resize -size 200g ${img.path}`));
    expect(h.calls.flat()).not.toContain("-force");
    expect(order).toEqual(["stopped"]);
    expect(h.st).toMatchObject({ attached: true, capGb: 200 });
  });

  it("a shrink without confirmation touches nothing; with it, it shrinks", async () => {
    const h = fakeHdiutil();
    let stopped = 0;
    const no = await resizeImage(img, 50, false, { run: h.run, fs: fakeFs() }, async () => void stopped++);
    expect(no).toMatchObject({ ok: false, code: "invalid_request" });
    expect(stopped).toBe(0);
    expect(h.calls.some((c) => c[0] === "detach")).toBe(false);
    expect(await resizeImage(img, 50, true, { run: h.run, fs: fakeFs() }, async () => undefined)).toEqual({ ok: true });
    expect(h.st.capGb).toBe(50);
  });

  it("a shrink below the stored data is refused before anything is stopped", async () => {
    const h = fakeHdiutil();
    let stopped = 0;
    const r = await resizeImage(img, 30, true, { run: h.run, fs: fakeFs({ usedBytes: () => 40 * GIB }) }, async () => void stopped++);
    expect(r).toMatchObject({ ok: false, code: "invalid_request" });
    expect(stopped).toBe(0);
    expect(h.calls.some((c) => c[0] === "resize" && c[1] === "-size")).toBe(false);
  });

  it("a busy image is not forced: the resize never runs and the image stays attached", async () => {
    const h = fakeHdiutil({ busy: true });
    const r = await resizeImage(img, 200, false, { run: h.run, fs: fakeFs() }, async () => undefined);
    expect(r).toMatchObject({ ok: false, code: "busy" });
    expect(h.calls.some((c) => c[0] === "resize" && c[1] === "-size")).toBe(false);
    expect(h.calls.flat()).not.toContain("-force");
    expect(h.st.attached).toBe(true);
  });

  it("a failed resize still mounts the image again and reports the failure", async () => {
    const h = fakeHdiutil({ resizeFails: true });
    const r = await resizeImage(img, 200, false, { run: h.run, fs: fakeFs() }, async () => undefined);
    expect(r).toMatchObject({ ok: false, code: "resize_failed" });
    expect(h.st).toMatchObject({ attached: true, capGb: 100 });
  });

  it("reports a grow whose volume did not grow", async () => {
    const h = fakeHdiutil();
    const r = await resizeImage(img, 200, false, { run: h.run, fs: fakeFs({ totalBytes: () => 100 * GIB }) }, async () => undefined);
    expect(r).toMatchObject({ ok: false, code: "resize_failed", message: /did not grow/ });
  });

  it("refuses a grow past the host drive's free space before stopping anything", async () => {
    const h = fakeHdiutil();
    let stopped = 0;
    const r = await resizeImage(img, 400, false, { run: h.run, fs: fakeFs({ freeBytes: () => 100 * GIB }) }, async () => void stopped++);
    expect(r).toMatchObject({ ok: false, code: "invalid_request" });
    expect(stopped).toBe(0);
  });

  it("imageStats reports cap, used and the shrink floor", async () => {
    const h = fakeHdiutil();
    expect(await imageStats(img, { run: h.run, fs: fakeFs() })).toMatchObject({ volname: "AW Disk", capGb: 100, usedBytes: 10 * GIB, minGb: 20 });
    expect(await imageStats(img, { run: h.run, fs: fakeFs({ usedBytes: () => 60 * GIB }) })).toMatchObject({ minGb: 62 });
  });
});

describe("renameImageVolume", () => {
  it("renames through diskutil and returns the new mount point", async () => {
    const calls: string[][] = [];
    const r = await renameImageVolume("/Volumes/AW Disk", "Work Disk", async (a) => (calls.push(a), ok()), () => false);
    expect(r).toEqual({ ok: true, mountPoint: "/Volumes/Work Disk" });
    expect(calls).toEqual([["rename", "/Volumes/AW Disk", "Work Disk"]]);
  });
  it("refuses a bad or taken name without calling diskutil", async () => {
    const calls: string[][] = [];
    const run: Hdiutil = async (a) => (calls.push(a), ok());
    expect(await renameImageVolume("/Volumes/AW Disk", "a/b", run, () => false)).toMatchObject({ ok: false, code: "invalid_request" });
    expect(await renameImageVolume("/Volumes/AW Disk", "Taken", run, () => true)).toMatchObject({ ok: false, code: "volume_name_taken" });
    expect(calls).toEqual([]);
    expect(await renameImageVolume("/Volumes/AW Disk", "X", async () => ({ code: 1, stdout: "", stderr: "busy" }), () => false)).toMatchObject({ ok: false, code: "rename_failed" });
  });
});

describe("contrast on the selected (amber) drive button", () => {
  it("the dim text inside button.primary has its own dark colour, not the grey that is unreadable on amber", () => {
    const css = readFileSync(join(__dirname, "../src/renderer/styles.css"), "utf8");
    const m = /button\.primary\s+\.dim\s*\{([^}]*)\}/.exec(css);
    expect(m).not.toBeNull();
    const color = /color:\s*(#[0-9a-f]{6})/i.exec(m![1]!)![1]!;
    expect(color.toLowerCase()).not.toBe("#9aa0ab");
    const lum = (hex: string) => {
      const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
    };
    const amber = /--amber:\s*(#[0-9a-f]{6})/i.exec(css)![1]!;
    const ratio = (lum(amber) + 0.05) / (lum(color) + 0.05);
    expect(ratio).toBeGreaterThan(7);
  });
});
