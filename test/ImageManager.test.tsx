// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StoragePicker, StorageModal } from "../src/renderer/screens/Storage";
import type { StorageInfo, WorkspaceInfo } from "../src/shared/types";

const GIB = 1024 ** 3;
const ws: WorkspaceInfo = { name: "localmini1", display_name: "local-mini", placement_driver: "desktop-local", is_hosted: false, status: "running" };
const info = (): StorageInfo => ({ supported: true, location: "external", root: "/Volumes/AW Disk", available: true, reason: null, previous: null, defaultFreeBytes: 50 * GIB, image: { path: "/Volumes/Ext/aw-desktop/aw-disk.sparseimage", mounted: true, volname: "AW Disk" } });
const stats = { volname: "AW Disk", capGb: 100, usedBytes: 10 * GIB, minGb: 20, maxGb: 4096, fileBytes: 10 * GIB };

function bridge(over: Record<string, unknown> = {}) {
  const b = {
    storageInfo: vi.fn(async () => info()),
    storageVolumes: vi.fn(async () => []),
    storageImageStats: vi.fn(async () => stats),
    storageImageResize: vi.fn(async () => ({ ok: true as const })),
    storageImageRename: vi.fn(async () => ({ ok: true as const })),
    onStorageProgress: vi.fn(() => () => undefined),
    ...over,
  };
  (window as unknown as { aw: unknown }).aw = b;
  return b;
}
beforeEach(() => cleanup());
afterEach(() => cleanup());

describe("picker labels AW disk images", () => {
  it("shows the image label with its host drive and free space", async () => {
    bridge({ storageVolumes: vi.fn(async () => [{ name: "AW Disk", path: "/Volumes/AW Disk", freeBytes: 199 * GIB, fsType: "apfs", allowed: true, image: { hostName: "Extreme SSD" } }]) });
    render(<StoragePicker slug={null} allowDefault onPick={() => undefined} />);
    expect((await screen.findByTestId("storage-volume-AW Disk")).textContent).toBe("AW Disk · image on Extreme SSD · 199 GB free");
  });
});

describe("AW disk image manager in the Storage dialog", () => {
  it("shows cap, used and the shrink floor", async () => {
    bridge();
    render(<StorageModal ws={ws} onClose={() => undefined} onChanged={() => undefined} />);
    expect((await screen.findByTestId("image-stats")).textContent).toBe("Size cap 100 GB · 10 GB used · can shrink to 20 GB");
  });

  it("renames, validates the label, and reports a refusal", async () => {
    const b = bridge();
    const changed = vi.fn();
    render(<StorageModal ws={ws} onClose={() => undefined} onChanged={changed} />);
    const input = await screen.findByTestId("image-rename-input");
    expect((screen.getByTestId("image-rename") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: "a/b" } });
    expect(screen.getByTestId("image-rename-problem").textContent).toMatch(/cannot contain/);
    expect((screen.getByTestId("image-rename") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: "Work Disk" } });
    fireEvent.click(screen.getByTestId("image-rename"));
    await screen.findByTestId("image-manager-done");
    expect(b.storageImageRename).toHaveBeenCalledWith("localmini1", "Work Disk");
    expect(changed).toHaveBeenCalled();
  });

  it("a refused rename shows the reason", async () => {
    bridge({ storageImageRename: vi.fn(async () => ({ ok: false as const, code: "running", message: "A workspace on this disk image is running. Stop it first, then rename." })) });
    render(<StorageModal ws={ws} onClose={() => undefined} onChanged={() => undefined} />);
    fireEvent.change(await screen.findByTestId("image-rename-input"), { target: { value: "Other" } });
    fireEvent.click(screen.getByTestId("image-rename"));
    expect((await screen.findByTestId("image-manager-error")).textContent).toMatch(/is running/);
  });

  it("grows with one click and no shrink confirmation", async () => {
    const b = bridge();
    render(<StorageModal ws={ws} onClose={() => undefined} onChanged={() => undefined} />);
    fireEvent.change(await screen.findByTestId("image-resize-input"), { target: { value: "200" } });
    fireEvent.click(screen.getByTestId("image-resize"));
    await screen.findByTestId("image-manager-done");
    expect(b.storageImageResize).toHaveBeenCalledWith("localmini1", 200, false);
  });

  it("a shrink asks for a second click, refuses a size below the floor, then sends confirmShrink", async () => {
    const b = bridge();
    render(<StorageModal ws={ws} onClose={() => undefined} onChanged={() => undefined} />);
    const input = await screen.findByTestId("image-resize-input");
    fireEvent.change(input, { target: { value: "15" } });
    expect(screen.getByTestId("image-resize-problem").textContent).toMatch(/cannot be made smaller than 20 GB/);
    expect((screen.getByTestId("image-resize") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: "50" } });
    fireEvent.click(screen.getByTestId("image-resize"));
    expect(await screen.findByTestId("image-shrink-confirm-text")).toBeTruthy();
    expect(b.storageImageResize).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("image-resize"));
    await waitFor(() => expect(b.storageImageResize).toHaveBeenCalledWith("localmini1", 50, true));
  });
});
