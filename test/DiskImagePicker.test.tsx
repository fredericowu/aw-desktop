// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { StorageModal, StoragePicker, isSystemVolume } from "../src/renderer/screens/Storage";
import type { ImageCreateResult } from "../src/shared/diskImage";
import type { StorageInfo, WorkspaceInfo } from "../src/shared/types";

const GIB = 1024 ** 3;
const ws: WorkspaceInfo = { name: "localmini1", display_name: "local-mini", placement_driver: "desktop-local", is_hosted: false, status: "running" };
const info = (over: Partial<StorageInfo> = {}): StorageInfo => ({ supported: true, location: "default", root: null, available: true, reason: null, previous: null, defaultFreeBytes: 50 * GIB, ...over });

function bridge(over: Record<string, unknown> = {}) {
  const volumes = [
    { name: "SSD", path: "/Volumes/SSD", freeBytes: 900 * GIB, fsType: "apfs", allowed: true },
    { name: "Extreme SSD", path: "/Volumes/Extreme SSD", freeBytes: 500 * GIB, fsType: "exfat", allowed: false },
  ];
  const b = {
    storageInfo: vi.fn(async () => info()),
    storageVolumes: vi.fn(async () => volumes),
    storageChooseFolder: vi.fn(async () => null),
    storageCheck: vi.fn(async () => ({ ok: true as const, freeBytes: 400 * GIB, fsType: "apfs", neededBytes: 1 })),
    storageImageCreate: vi.fn(async (): Promise<ImageCreateResult> => ({ ok: true, mountPoint: "/Volumes/AW Disk", imagePath: "/Volumes/Extreme SSD/aw-desktop/aw-disk.sparseimage" })),
    storageChooseImagePath: vi.fn(async () => "/Volumes/Extreme SSD/other/x.sparseimage"),
    storageEject: vi.fn(async () => ({ ok: true as const, data: null })),
    storageMove: vi.fn(),
    onStorageProgress: vi.fn(() => () => undefined),
    ...over,
  };
  (window as unknown as { aw: unknown }).aw = b;
  return b;
}
beforeEach(() => cleanup());
afterEach(() => cleanup());

describe("disk image option in the Storage picker", () => {
  it("a non-APFS drive is unpickable with a short hint; ONE disk-image action replaces the per-drive links", async () => {
    bridge();
    render(<StoragePicker slug={null} allowDefault onPick={() => undefined} />);
    const vol = await screen.findByTestId("storage-volume-Extreme SSD");
    expect((vol as HTMLButtonElement).disabled).toBe(true);
    expect(vol.textContent).toMatch(/needs a disk image/);
    expect((screen.getByTestId("storage-volume-SSD") as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTestId("storage-image-Extreme SSD")).toBeNull();
    expect(screen.queryByText(/Or create an AW disk image/)).toBeNull();
    expect(screen.getAllByText("Create an AW disk image...")).toHaveLength(1);
  });

  it("hides Recovery and system volumes, and drops the action when no drive is left", async () => {
    bridge({
      storageVolumes: vi.fn(async () => [
        { name: "Recovery", path: "/Volumes/Recovery", freeBytes: 1 * GIB, fsType: "apfs", allowed: true },
        { name: "Preboot", path: "/Volumes/Preboot", freeBytes: 1 * GIB, fsType: "apfs", allowed: true },
        { name: "SSD", path: "/Volumes/SSD", freeBytes: 900 * GIB, fsType: "apfs", allowed: true },
      ]),
    });
    render(<StoragePicker slug={null} allowDefault onPick={() => undefined} />);
    await screen.findByTestId("storage-volume-SSD");
    expect(screen.queryByTestId("storage-volume-Recovery")).toBeNull();
    expect(screen.queryByTestId("storage-volume-Preboot")).toBeNull();
    expect(isSystemVolume("Macintosh HD")).toBe(false);
    expect(isSystemVolume("Recovery")).toBe(true);
    cleanup();
    bridge({ storageVolumes: vi.fn(async () => [{ name: "Recovery", path: "/Volumes/Recovery", freeBytes: 1, fsType: "apfs", allowed: true }]) });
    render(<StoragePicker slug={null} allowDefault onPick={() => undefined} />);
    await screen.findByTestId("storage-browse");
    expect(screen.queryByTestId("storage-image-open")).toBeNull();
  });

  it("opening the action swaps the list for the form: path field and Choose file location come first, a host-drive dropdown defaults to the first unusable drive, Back returns", async () => {
    bridge();
    render(<StoragePicker slug={null} allowDefault onPick={() => undefined} />);
    fireEvent.click(await screen.findByTestId("storage-image-open"));
    expect(screen.queryByTestId("storage-volume-SSD")).toBeNull();
    const flow = screen.getByTestId("image-flow");
    const order = [...flow.querySelectorAll("[data-testid]")].map((e) => e.getAttribute("data-testid"));
    expect(order.indexOf("image-path")).toBeGreaterThan(-1);
    expect(order.indexOf("image-path")).toBeLessThan(order.indexOf("image-browse"));
    expect(order.indexOf("image-browse")).toBeLessThan(order.indexOf("image-create"));
    expect((screen.getByTestId("image-host") as HTMLSelectElement).value).toBe("/Volumes/Extreme SSD");
    expect((screen.getByTestId("image-path") as HTMLInputElement).value).toBe("/Volumes/Extreme SSD/aw-desktop/aw-disk.sparseimage");
    fireEvent.change(screen.getByTestId("image-host"), { target: { value: "/Volumes/SSD" } });
    expect((screen.getByTestId("image-path") as HTMLInputElement).value).toMatch(/^\/Volumes\/SSD\//);
    fireEvent.click(screen.getByTestId("image-back"));
    expect(screen.queryByTestId("image-form")).toBeNull();
    expect(screen.getByTestId("storage-volume-SSD")).toBeTruthy();
  });

  it("in the Move storage dialog the form comes before the Move workspace button, and the dialog body scrolls", async () => {
    bridge();
    const scroll = vi.fn();
    (Element.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView = scroll;
    render(<StorageModal ws={ws} onClose={() => undefined} onChanged={() => undefined} />);
    fireEvent.click(await screen.findByTestId("storage-image-open"));
    const browse = screen.getByTestId("image-browse");
    const move = screen.getByTestId("storage-move");
    expect(browse.compareDocumentPosition(move) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(scroll).toHaveBeenCalled();
    const css = readFileSync(join(__dirname, "../src/renderer/styles.css"), "utf8");
    expect(/\.modal \{[^}]*overflow-y: auto/.test(css)).toBe(true);
    expect(/\.modal \{[^}]*max-height: calc\(100vh/.test(css)).toBe(true);
  });

  it("shows the form with defaults, the single-file and keep-connected notice, and the browse button fills the path", async () => {
    const b = bridge();
    render(<StoragePicker slug={null} allowDefault onPick={() => undefined} />);
    fireEvent.click(await screen.findByTestId("storage-image-open"));
    expect((screen.getByTestId("image-path") as HTMLInputElement).value).toBe("/Volumes/Extreme SSD/aw-desktop/aw-disk.sparseimage");
    expect((screen.getByTestId("image-size") as HTMLInputElement).value).toBe("200");
    expect((screen.getByTestId("image-volname") as HTMLInputElement).value).toBe("AW Disk");
    expect(screen.getByTestId("image-form").textContent).toMatch(/one file that grows/);
    expect(screen.getByTestId("image-form").textContent).toMatch(/Keep this drive connected/);
    fireEvent.click(screen.getByTestId("image-browse"));
    await waitFor(() => expect((screen.getByTestId("image-path") as HTMLInputElement).value).toBe("/Volumes/Extreme SSD/other/x.sparseimage"));
    expect(b.storageChooseImagePath).toHaveBeenCalledWith("/Volumes/Extreme SSD/aw-desktop/aw-disk.sparseimage");
  });

  it("validates live: size over the host free space, under the minimum, bad extension, bad name each block Create", async () => {
    const b = bridge();
    render(<StoragePicker slug={null} allowDefault onPick={() => undefined} />);
    fireEvent.click(await screen.findByTestId("storage-image-open"));
    const create = screen.getByTestId("image-create") as HTMLButtonElement;
    expect(create.disabled).toBe(false);
    fireEvent.change(screen.getByTestId("image-size"), { target: { value: "600" } });
    expect(screen.getByTestId("image-problem").textContent).toMatch(/500 GB free.*at most 498 GB/);
    expect(create.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("image-size"), { target: { value: "5" } });
    expect(screen.getByTestId("image-problem").textContent).toMatch(/at least 20/);
    fireEvent.change(screen.getByTestId("image-size"), { target: { value: "" } });
    expect(create.disabled).toBe(true);
    fireEvent.change(screen.getByTestId("image-size"), { target: { value: "100" } });
    fireEvent.change(screen.getByTestId("image-path"), { target: { value: "/Volumes/Extreme SSD/a.dmg" } });
    expect(screen.getByTestId("image-problem").textContent).toMatch(/\.sparseimage/);
    fireEvent.change(screen.getByTestId("image-path"), { target: { value: "/Volumes/Extreme SSD/a.sparseimage" } });
    fireEvent.change(screen.getByTestId("image-volname"), { target: { value: "a/b" } });
    expect(create.disabled).toBe(true);
    fireEvent.click(create);
    expect(b.storageImageCreate).not.toHaveBeenCalled();
  });

  it("creates the image, then runs the normal storage check on the mount point and reports it as the pick", async () => {
    const b = bridge();
    const picks: Array<[string | null, boolean]> = [];
    render(<StoragePicker slug="localmini1" allowDefault={false} onPick={(r, ok) => picks.push([r, ok])} />);
    fireEvent.click(await screen.findByTestId("storage-image-open"));
    fireEvent.change(screen.getByTestId("image-size"), { target: { value: "300" } });
    fireEvent.click(screen.getByTestId("image-create"));
    await screen.findByTestId("storage-check-ok");
    expect(b.storageImageCreate).toHaveBeenCalledWith({ path: "/Volumes/Extreme SSD/aw-desktop/aw-disk.sparseimage", sizeGb: 300, volname: "AW Disk" });
    expect(b.storageCheck).toHaveBeenCalledWith("localmini1", "/Volumes/AW Disk");
    expect(picks.at(-1)).toEqual(["/Volumes/AW Disk", true]);
    expect(screen.queryByTestId("image-form")).toBeNull();
    expect(screen.getByTestId("storage-selected").textContent).toBe("/Volumes/AW Disk");
  });

  it("surfaces a creation failure (path exists, hdiutil, attach) on its own row and keeps the form", async () => {
    const b = bridge({ storageImageCreate: vi.fn(async (): Promise<ImageCreateResult> => ({ ok: false, code: "path_exists", message: "A file already exists at that path. Choose a different file name." })) });
    const picks: Array<[string | null, boolean]> = [];
    render(<StoragePicker slug={null} allowDefault onPick={(r, ok) => picks.push([r, ok])} />);
    fireEvent.click(await screen.findByTestId("storage-image-open"));
    fireEvent.click(screen.getByTestId("image-create"));
    const err = await screen.findByTestId("image-error");
    expect(err.textContent).toMatch(/already exists/);
    expect(err.getAttribute("role")).toBe("alert");
    expect(screen.getByTestId("image-form")).toBeTruthy();
    expect(b.storageCheck).not.toHaveBeenCalled();
    expect(picks).toEqual([]);
  });

  it("cancel closes the form without creating anything", async () => {
    const b = bridge();
    render(<StoragePicker slug={null} allowDefault onPick={() => undefined} />);
    fireEvent.click(await screen.findByTestId("storage-image-open"));
    fireEvent.click(screen.getByTestId("image-cancel"));
    expect(screen.queryByTestId("image-form")).toBeNull();
    expect(b.storageImageCreate).not.toHaveBeenCalled();
  });
});

describe("Eject in the Storage dialog", () => {
  it("shows the image and Eject when mounted; Eject calls the bridge for this workspace", async () => {
    const b = bridge({ storageInfo: vi.fn(async () => info({ location: "external", root: "/Volumes/AW Disk", image: { path: "/Volumes/Extreme SSD/aw-desktop/aw-disk.sparseimage", mounted: true } })) });
    const changed = vi.fn();
    render(<StorageModal ws={ws} onClose={() => undefined} onChanged={changed} />);
    expect((await screen.findByTestId("storage-image-info")).textContent).toMatch(/aw-disk\.sparseimage \(mounted\)/);
    fireEvent.click(screen.getByTestId("storage-eject"));
    await screen.findByTestId("storage-done");
    expect(b.storageEject).toHaveBeenCalledWith("localmini1");
    expect(changed).toHaveBeenCalled();
  });

  it("an eject refused because the image is busy shows the reason; no Eject offered when not mounted", async () => {
    bridge({
      storageInfo: vi.fn(async () => info({ location: "external", root: "/Volumes/AW Disk", image: { path: "/x/a.sparseimage", mounted: true } })),
      storageEject: vi.fn(async () => ({ ok: false as const, error: "The disk image is in use and was not ejected." })),
    });
    render(<StorageModal ws={ws} onClose={() => undefined} onChanged={() => undefined} />);
    fireEvent.click(await screen.findByTestId("storage-eject"));
    expect((await screen.findByTestId("storage-error")).textContent).toMatch(/in use/);
    cleanup();
    bridge({ storageInfo: vi.fn(async () => info({ location: "external", root: "/Volumes/AW Disk", available: false, image: { path: "/x/a.sparseimage", mounted: false } })) });
    render(<StorageModal ws={ws} onClose={() => undefined} onChanged={() => undefined} />);
    await screen.findByTestId("storage-image-info");
    expect(screen.queryByTestId("storage-eject")).toBeNull();
  });
});
