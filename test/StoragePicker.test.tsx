// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Picker } from "../src/renderer/screens/Picker";
import { progressText } from "../src/renderer/screens/Storage";
import type { ApiResult, AuthState, StorageInfo, WorkspaceInfo, WorkspaceListData } from "../src/shared/types";

const state: AuthState = { stage: "picker", user: null, error: null, apex: "aw.tekflox.com" };
const row = (name: string, display: string, status = "running"): WorkspaceInfo => ({ name, display_name: display, placement_driver: "desktop-local", is_hosted: false, status });
const info = (over: Partial<StorageInfo> = {}): StorageInfo => ({ supported: true, location: "default", root: null, available: true, reason: null, previous: null, defaultFreeBytes: 50 * 1024 ** 3, ...over });

function bridge(over: Record<string, unknown> = {}) {
  const b = {
    listWorkspaces: vi.fn(async (): Promise<ApiResult<WorkspaceListData>> => ({ ok: true, data: { workspaces: [row("localmini1", "local-mini"), row("localother", "other")], account: { limits: { max_local_workspaces: 3 }, local_count: 2 } } })),
    preflight: vi.fn(async () => ({ ok: true })),
    createLocalWorkspace: vi.fn(async (name: string): Promise<ApiResult<WorkspaceInfo>> => ({ ok: true, data: row(name, name) })),
    pickWorkspace: vi.fn(),
    finishLocalSetup: vi.fn(),
    removeLocalWorkspace: vi.fn(),
    stopLocalWorkspace: vi.fn(),
    upgradeLocalWorkspace: vi.fn(),
    getBootstrapProgress: vi.fn(async () => null),
    takePendingUpgrade: vi.fn(async () => null),
    onUpgradeRequested: vi.fn(() => () => undefined),
    onBootstrapProgress: vi.fn(() => () => undefined),
    onWorkspaceStatus: vi.fn(() => () => undefined),
    copyDiagnostics: vi.fn(),
    logout: vi.fn(),
    storageInfo: vi.fn(async () => info()),
    storageVolumes: vi.fn(async () => [
      { name: "SSD", path: "/Volumes/SSD", freeBytes: 900 * 1024 ** 3, fsType: "apfs", allowed: true },
      { name: "STICK", path: "/Volumes/STICK", freeBytes: 30 * 1024 ** 3, fsType: "exfat", allowed: false },
    ]),
    storageChooseFolder: vi.fn(async () => null),
    storageCheck: vi.fn(async () => ({ ok: true as const, freeBytes: 900 * 1024 ** 3, fsType: "apfs", neededBytes: 1 })),
    storageMove: vi.fn(async (): Promise<ApiResult<{ location: "default" | "external" }>> => ({ ok: true, data: { location: "external" } })),
    storageDeletePrevious: vi.fn(async (): Promise<ApiResult<{ removed: number }>> => ({ ok: true, data: { removed: 2 } })),
    onStorageProgress: vi.fn(() => () => undefined),
    ...over,
  };
  (window as unknown as { aw: unknown }).aw = b;
  return b;
}
beforeEach(() => cleanup());
afterEach(() => cleanup());

describe("Settings-style Storage move, per workspace", () => {
  it("each local workspace has its own Storage button; picking local-mini moves only local-mini", async () => {
    const b = bridge();
    render(<Picker state={state} />);
    expect(await screen.findByTestId("storage-localmini1")).toBeTruthy();
    expect(screen.getByTestId("storage-localother")).toBeTruthy();
    fireEvent.click(screen.getByTestId("storage-localmini1"));
    await screen.findByTestId("storage-modal");
    expect(b.storageInfo).toHaveBeenCalledWith("localmini1");
    expect(screen.getByText(/Move storage for “local-mini”/)).toBeTruthy();
    fireEvent.click(await screen.findByTestId("storage-volume-SSD"));
    await screen.findByTestId("storage-check-ok");
    expect(b.storageCheck).toHaveBeenCalledWith("localmini1", "/Volumes/SSD");
    fireEvent.click(screen.getByTestId("storage-move"));
    await waitFor(() => expect(b.storageMove).toHaveBeenCalledWith("localmini1", "/Volumes/SSD"));
    expect(b.storageMove).toHaveBeenCalledTimes(1);
    await screen.findByTestId("storage-done");
  });

  it("an unusable drive cannot be picked, and a failed check keeps Move disabled with the reason", async () => {
    const b = bridge({ storageCheck: vi.fn(async () => ({ ok: false as const, code: "bad_filesystem", message: "This drive is formatted in a way that cannot hold workspace data." })) });
    render(<Picker state={state} />);
    fireEvent.click(await screen.findByTestId("storage-localmini1"));
    await screen.findByTestId("storage-modal");
    expect((await screen.findByTestId("storage-volume-STICK") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("storage-volume-SSD"));
    await screen.findByTestId("storage-check-error");
    expect((screen.getByTestId("storage-move") as HTMLButtonElement).disabled).toBe(true);
    expect(b.storageMove).not.toHaveBeenCalled();
  });

  it("shows a refusal from the move as an error and changes nothing", async () => {
    bridge({ storageMove: vi.fn(async () => ({ ok: false as const, error: "Not enough free space there." })) });
    render(<Picker state={state} />);
    fireEvent.click(await screen.findByTestId("storage-localmini1"));
    fireEvent.click(await screen.findByTestId("storage-volume-SSD"));
    await screen.findByTestId("storage-check-ok");
    fireEvent.click(screen.getByTestId("storage-move"));
    expect((await screen.findByTestId("storage-error")).textContent).toBe("Not enough free space there.");
  });

  it("on an external workspace offers moving back, warns when the drive is missing, and deletes the old copy only after a confirm", async () => {
    const b = bridge({ storageInfo: vi.fn(async () => info({ location: "external", root: "/Volumes/SSD", available: false, previous: { paths: ["/a", "/b"], at: "now" } })) });
    render(<Picker state={state} />);
    fireEvent.click(await screen.findByTestId("storage-localmini1"));
    expect((await screen.findByTestId("storage-unavailable")).textContent).toMatch(/not connected/);
    fireEvent.click(screen.getByTestId("storage-delete-old"));
    expect(b.storageDeletePrevious).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("storage-delete-confirm"));
    await waitFor(() => expect(b.storageDeletePrevious).toHaveBeenCalledWith("localmini1"));
  });

  it("offers 'This Mac' only when the workspace is on a drive", async () => {
    bridge({ storageInfo: vi.fn(async () => info({ location: "external", root: "/Volumes/SSD" })) });
    render(<Picker state={state} />);
    fireEvent.click(await screen.findByTestId("storage-localmini1"));
    expect(await screen.findByTestId("storage-default")).toBeTruthy();
    cleanup();
    bridge();
    render(<Picker state={state} />);
    fireEvent.click(await screen.findByTestId("storage-localmini1"));
    await screen.findByTestId("storage-volume-SSD");
    expect(screen.queryByTestId("storage-default")).toBeNull();
  });

  it("is hidden entirely on a bridge without storage support (Windows / older)", async () => {
    bridge({ storageInfo: undefined });
    render(<Picker state={state} />);
    await screen.findByTestId("local-block");
    expect(screen.queryByTestId("storage-localmini1")).toBeNull();
  });
});

describe("first-run storage choice", () => {
  it("defaults to this Mac with the original create call, and passes the drive when one is picked", async () => {
    const b = bridge();
    render(<Picker state={state} />);
    fireEvent.click(await screen.findByText("+ Create new workspace", { selector: '[data-testid="local-block"] button' }));
    fireEvent.change(await screen.findByLabelText("Workspace name"), { target: { value: "box" } });
    fireEvent.click(screen.getByTestId("storage-expand"));
    fireEvent.click(await screen.findByTestId("storage-volume-SSD"));
    await screen.findByTestId("storage-check-ok");
    fireEvent.click(screen.getByText("Create workspace"));
    await waitFor(() => expect(b.createLocalWorkspace).toHaveBeenCalledWith("box", "/Volumes/SSD"));
  });

  it("blocks Create while a chosen drive fails its checks", async () => {
    bridge({ storageCheck: vi.fn(async () => ({ ok: false as const, code: "bad_filesystem", message: "Needs APFS." })) });
    render(<Picker state={state} />);
    fireEvent.click(await screen.findByText("+ Create new workspace", { selector: '[data-testid="local-block"] button' }));
    fireEvent.change(await screen.findByLabelText("Workspace name"), { target: { value: "box" } });
    fireEvent.click(screen.getByTestId("storage-expand"));
    fireEvent.click(await screen.findByTestId("storage-volume-SSD"));
    await screen.findByTestId("storage-check-error");
    expect((screen.getByText("Create workspace") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("progress copy", () => {
  it("shows a percentage while copying and verifying", () => {
    expect(progressText({ slug: "x", phase: "copying", doneBytes: 25, totalBytes: 100 })).toBe("Copying data: 25%");
    expect(progressText({ slug: "x", phase: "stopping" })).toBe("Stopping the workspace");
  });
});
