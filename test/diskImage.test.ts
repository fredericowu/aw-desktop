import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImageUnavailableError, createAndMountImage, detachImage, ensureImageMounted, imageContaining, parseAttach, parseInfo, type Hdiutil, type RunResult } from "../src/main/diskImage";
import { IMAGE_DEFAULT_GB, defaultImageRequest, validateImageRequest } from "../src/shared/diskImage";

const GIB = 1024 ** 3;
// Real-shaped `hdiutil attach -plist` / `hdiutil info -plist` output (macOS 14 layout).
const ATTACH = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>system-entities</key>
	<array>
		<dict>
			<key>content-hint</key>
			<string>GUID_partition_scheme</string>
			<key>dev-entry</key>
			<string>/dev/disk7</string>
			<key>potentially-mountable</key>
			<false/>
			<key>unmapped-content-hint</key>
			<string>GUID_partition_scheme</string>
		</dict>
		<dict>
			<key>content-hint</key>
			<string>Apple_APFS</string>
			<key>dev-entry</key>
			<string>/dev/disk7s1</string>
		</dict>
		<dict>
			<key>content-hint</key>
			<string>41504653-0000-11AA-AA11-0030654</string>
			<key>dev-entry</key>
			<string>/dev/disk8s1</string>
			<key>mount-point</key>
			<string>/Volumes/AW Disk &amp; Co</string>
			<key>volume-kind</key>
			<string>apfs</string>
		</dict>
	</array>
</dict>
</plist>`;
const INFO = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>images</key>
	<array>
		<dict>
			<key>image-path</key>
			<string>/Volumes/Extreme SSD/aw-desktop/aw-disk.sparseimage</string>
			<key>image-type</key>
			<string>sparse disk image</string>
			<key>system-entities</key>
			<array>
				<dict><key>dev-entry</key><string>/dev/disk7</string></dict>
				<dict><key>dev-entry</key><string>/dev/disk8s1</string><key>mount-point</key><string>/Volumes/AW Disk</string></dict>
			</array>
			<key>writeable</key>
			<true/>
		</dict>
		<dict>
			<key>image-path</key>
			<string>/tmp/other.dmg</string>
			<key>system-entities</key>
			<array><dict><key>dev-entry</key><string>/dev/disk9</string></dict></array>
		</dict>
	</array>
	<key>framework</key>
	<integer>612</integer>
</dict>
</plist>`;

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const dirs: string[] = [];
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "awimg-")));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

// Captured from a real `hdiutil attach -plist` on macOS (throwaway 20 GB APFS sparse image, card 4425bf3b run), entries trimmed to the keys that matter.
const REAL_ATTACH = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>system-entities</key>
	<array>
		<dict><key>content-hint</key><string>GUID_partition_scheme</string><key>dev-entry</key><string>/dev/disk13</string><key>potentially-mountable</key><false/></dict>
		<dict><key>content-hint</key><string>EFI</string><key>dev-entry</key><string>/dev/disk13s1</string><key>potentially-mountable</key><true/><key>volume-kind</key><string>msdos</string></dict>
		<dict><key>content-hint</key><string>41504653-0000-11AA-AA11-00306543ECAC</string><key>dev-entry</key><string>/dev/disk14s1</string><key>mount-point</key><string>/Volumes/AWTestImg</string><key>potentially-mountable</key><true/><key>volume-kind</key><string>apfs</string></dict>
	</array>
</dict>
</plist>`;

describe("hdiutil plist parsing", () => {
  it("real macOS attach output: mount point of the APFS volume", () => {
    expect(parseAttach(REAL_ATTACH)).toEqual({ mountPoint: "/Volumes/AWTestImg" });
  });
  it("attach: finds the volume mount point (xml entities decoded), skipping entries without one", () => {
    expect(parseAttach(ATTACH)).toEqual({ mountPoint: "/Volumes/AW Disk & Co" });
    expect(parseAttach("garbage")).toBeNull();
  });
  it("info: lists attached images with their mount point, null when attached without one", () => {
    expect(parseInfo(INFO)).toEqual([
      { path: "/Volumes/Extreme SSD/aw-desktop/aw-disk.sparseimage", mountPoint: "/Volumes/AW Disk" },
      { path: "/tmp/other.dmg", mountPoint: null },
    ].map((x, i) => ({ ...x, device: i === 0 ? "/dev/disk7" : "/dev/disk9" })));
    expect(parseInfo("")).toEqual([]);
  });
  it("imageContaining resolves a folder inside the mounted volume to its image", async () => {
    const run: Hdiutil = async () => ok(INFO);
    expect((await imageContaining("/Volumes/AW Disk", run))?.path).toMatch(/aw-disk\.sparseimage$/);
    expect((await imageContaining("/Volumes/AW Disk/sub", run))?.path).toMatch(/aw-disk\.sparseimage$/);
    expect(await imageContaining("/Volumes/AW Disk 2", run)).toBeNull();
    expect(await imageContaining("/Users/x", run)).toBeNull();
  });
});

describe("request validation", () => {
  const base = { path: "/Volumes/X/aw-desktop/aw-disk.sparseimage", sizeGb: 200, volname: "AW Disk" };
  it("accepts a sane request and rejects each bad field with a plain message", () => {
    expect(validateImageRequest(base, 500 * GIB)).toBeNull();
    expect(validateImageRequest({ ...base, path: "relative.sparseimage" }, null)).toMatch(/full path/);
    expect(validateImageRequest({ ...base, path: "/Volumes/X/a.dmg" }, null)).toMatch(/\.sparseimage/);
    expect(validateImageRequest({ ...base, sizeGb: 5 }, null)).toMatch(/at least/);
    expect(validateImageRequest({ ...base, sizeGb: 99999 }, null)).toMatch(/at most/);
    expect(validateImageRequest({ ...base, sizeGb: 20.5 }, null)).toMatch(/whole number/);
    expect(validateImageRequest({ ...base, sizeGb: NaN }, null)).toMatch(/whole number/);
    expect(validateImageRequest({ ...base, volname: "a/b" }, null)).toMatch(/cannot contain/);
    expect(validateImageRequest({ ...base, volname: "" }, null)).toMatch(/1 to 27/);
  });
  it("checks the size against the host drive's free space, keeping a reserve", () => {
    expect(validateImageRequest(base, 150 * GIB)).toMatch(/150 GB free.*at most 148 GB/);
    expect(validateImageRequest({ ...base, sizeGb: 148 }, 150 * GIB)).toBeNull();
    expect(validateImageRequest({ ...base, sizeGb: 149 }, 150 * GIB)).not.toBeNull();
  });
  it("defaults: the volume path, 200 GB, or less when the drive is smaller", () => {
    expect(defaultImageRequest("/Volumes/X/", 900 * GIB)).toEqual({ path: "/Volumes/X/aw-desktop/aw-disk.sparseimage", sizeGb: IMAGE_DEFAULT_GB, volname: "AW Disk" });
    expect(defaultImageRequest("/Volumes/X", 100 * GIB).sizeGb).toBe(98);
  });
});

describe("createAndMountImage (injected hdiutil, throwaway dirs)", () => {
  const deps = (run: Hdiutil) => ({ run, freeBytes: () => 900 * GIB, platform: "darwin" });

  it("runs hdiutil create then attach with the exact args and returns the mount point", async () => {
    const dir = tmp();
    const path = join(dir, "aw-desktop", "aw-disk.sparseimage");
    const calls: string[][] = [];
    const run: Hdiutil = async (args) => {
      calls.push(args);
      if (args[0] === "create") return writeFileSync(args[args.length - 1]!, "x"), ok();
      return ok(ATTACH);
    };
    // A name no real drive uses: the volume-name check looks at the host /Volumes, where a dev or CI Mac may already have "AW Disk" mounted.
    const r = await createAndMountImage({ path, sizeGb: 200, volname: "AWTestVol-7f3a91" }, deps(run));
    expect(r).toEqual({ ok: true, mountPoint: "/Volumes/AW Disk & Co", imagePath: path });
    expect(calls[0]).toEqual(["create", "-type", "SPARSE", "-fs", "APFS", "-size", "200g", "-volname", "AWTestVol-7f3a91", path]);
    expect(calls[1]).toEqual(["attach", "-noverify", "-noautoopen", "-plist", path]);
  });

  it("refuses an existing file without running hdiutil or touching the file", async () => {
    const dir = tmp();
    const path = join(dir, "aw-disk.sparseimage");
    writeFileSync(path, "precious");
    const run = vi.fn<Hdiutil>();
    expect(await createAndMountImage({ path, sizeGb: 20, volname: "V" }, deps(run))).toMatchObject({ ok: false, code: "path_exists" });
    expect(run).not.toHaveBeenCalled();
    expect(existsSync(path)).toBe(true);
  });

  it("refuses a /Volumes path whose drive is not connected, creating no folder", async () => {
    const run = vi.fn<Hdiutil>();
    const r = await createAndMountImage({ path: "/Volumes/NoSuchDrive-aw-test/aw-desktop/a.sparseimage", sizeGb: 20, volname: "V" }, deps(run));
    expect(r).toMatchObject({ ok: false, code: "drive_missing" });
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses a size larger than the host free space", async () => {
    const run = vi.fn<Hdiutil>();
    const r = await createAndMountImage({ path: join(tmp(), "a.sparseimage"), sizeGb: 200, volname: "V" }, { run, freeBytes: () => 50 * GIB, platform: "darwin" });
    expect(r).toMatchObject({ ok: false, code: "invalid_request", message: expect.stringMatching(/50 GB free/) });
    expect(run).not.toHaveBeenCalled();
  });

  it("hdiutil create failure surfaces the error and leaves no file or folder behind", async () => {
    const dir = tmp();
    const path = join(dir, "newdir", "a.sparseimage");
    const run: Hdiutil = async (args) => ({ code: 1, stdout: "", stderr: `hdiutil: create failed - Operation not permitted (${args[0]})` });
    const r = await createAndMountImage({ path, sizeGb: 20, volname: "V" }, deps(run));
    expect(r).toMatchObject({ ok: false, code: "hdiutil_failed", message: expect.stringMatching(/Operation not permitted/) });
    expect(existsSync(join(dir, "newdir"))).toBe(false);
  });

  it("attach failure removes the image it just made so a retry starts clean", async () => {
    const dir = tmp();
    const path = join(dir, "a.sparseimage");
    const run: Hdiutil = async (args) => (args[0] === "create" ? (writeFileSync(path, "x"), ok()) : { code: 1, stdout: "", stderr: "hdiutil: attach failed - no mountable file systems" });
    const r = await createAndMountImage({ path, sizeGb: 20, volname: "V" }, deps(run));
    expect(r).toMatchObject({ ok: false, code: "attach_failed" });
    expect(existsSync(path)).toBe(false);
  });

  it("is macOS only", async () => {
    expect(await createAndMountImage({ path: "/x/a.sparseimage", sizeGb: 20, volname: "V" }, { ...deps(vi.fn()), platform: "linux" })).toMatchObject({ ok: false, code: "unsupported_platform" });
  });
});

describe("remount and eject", () => {
  const dir = tmp;
  it("no-op when already attached at the recorded mount point", async () => {
    const calls: string[][] = [];
    const run: Hdiutil = async (a) => (calls.push(a), ok(INFO));
    await ensureImageMounted({ path: "/Volumes/Extreme SSD/aw-desktop/aw-disk.sparseimage", mountPoint: "/Volumes/AW Disk" }, run);
    expect(calls).toEqual([["info", "-plist"]]);
  });
  it("attaches an unmounted image whose file is present", async () => {
    const d = dir();
    const path = join(d, "a.sparseimage");
    writeFileSync(path, "x");
    const calls: string[][] = [];
    const run: Hdiutil = async (a) => (calls.push(a), a[0] === "info" ? ok("<plist><dict><key>images</key><array/></dict></plist>") : ok(ATTACH.replace("AW Disk &amp; Co", "AW Disk")));
    await ensureImageMounted({ path, mountPoint: "/Volumes/AW Disk" }, run);
    expect(calls[1]).toEqual(["attach", "-noverify", "-noautoopen", "-plist", path]);
  });
  it("attached without a mounted volume: detaches the device, then attaches and mounts", async () => {
    const d = dir();
    const path = join(d, "a.sparseimage");
    writeFileSync(path, "x");
    const half = `<plist><dict><key>images</key><array><dict><key>image-path</key><string>${path}</string><key>system-entities</key><array><dict><key>dev-entry</key><string>/dev/disk9</string></dict></array></dict></array></dict></plist>`;
    const calls: string[][] = [];
    const run: Hdiutil = async (a) => (calls.push(a), a[0] === "info" ? ok(half) : a[0] === "attach" ? ok(ATTACH.replace("AW Disk &amp; Co", "AW Disk")) : ok());
    await ensureImageMounted({ path, mountPoint: "/Volumes/AW Disk" }, run);
    expect(calls.map((c) => c.slice(0, 2).join(" "))).toEqual(["info -plist", "detach /dev/disk9", "attach -noverify"]);
  });
  it("host drive missing: refuses with the connect-the-drive reason, never calls attach", async () => {
    const calls: string[][] = [];
    const run: Hdiutil = async (a) => (calls.push(a), ok("<plist><dict><key>images</key><array/></dict></plist>"));
    await expect(ensureImageMounted({ path: "/Volumes/Gone-aw-test/a.sparseimage", mountPoint: "/Volumes/AW Disk" }, run)).rejects.toThrow(/drive that holds the AW disk image is not connected/);
    expect(calls.map((c) => c[0])).toEqual(["info"]);
  });
  it("mounted under another name: detaches it and refuses", async () => {
    const d = dir();
    const path = join(d, "a.sparseimage");
    writeFileSync(path, "x");
    const calls: string[][] = [];
    const run: Hdiutil = async (a) => (calls.push(a), a[0] === "info" ? ok("<plist><dict><key>images</key><array/></dict></plist>") : a[0] === "attach" ? ok(ATTACH.replace("AW Disk &amp; Co", "AW Disk 1")) : ok());
    await expect(ensureImageMounted({ path, mountPoint: "/Volumes/AW Disk" }, run)).rejects.toBeInstanceOf(ImageUnavailableError);
    expect(calls.at(-1)).toEqual(["detach", "/Volumes/AW Disk 1"]);
  });
  it("detach never forces and explains a busy image", async () => {
    const calls: string[][] = [];
    const r = await detachImage("/Volumes/AW Disk", async (a) => (calls.push(a), { code: 16, stdout: "", stderr: "hdiutil: couldn't unmount: Resource busy" }));
    expect(calls).toEqual([["detach", "/Volumes/AW Disk"]]);
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/in use.*Resource busy/) });
    expect(await detachImage("/Volumes/AW Disk", async () => ok())).toEqual({ ok: true });
  });
});
