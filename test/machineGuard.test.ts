import { describe, expect, it } from "vitest";
import { machineConfigPath, machineHelperPids, pinMountSources } from "../src/main/machineGuard";

const cfg = (src: string, target = "/Users/aw/aw-workspaces/local1") =>
  JSON.stringify({ Name: "aw-local1", Mounts: [{ ReadOnly: false, Source: src, Tag: "t", Target: target, Type: "virtiofs" }], Resources: { CPUs: 2 } });

describe("pinMountSources", () => {
  it("points a symlinked shared folder's Source at the real path and keeps Target (the path containers bind-mount)", () => {
    const real = (p: string) => (p === "/Users/aw/aw-workspaces/local1" ? "/Volumes/AW Disk/aw-desktop/local1/data" : p);
    const r = pinMountSources(cfg("/Users/aw/aw-workspaces/local1"), real);
    const m = JSON.parse(r.json) as { Mounts: Array<{ Source: string; Target: string; Tag: string }>; Resources: { CPUs: number } };
    expect(m.Mounts[0]).toMatchObject({ Source: "/Volumes/AW Disk/aw-desktop/local1/data", Target: "/Users/aw/aw-workspaces/local1", Tag: "t" });
    expect(m.Resources.CPUs).toBe(2);
    expect(r.changed).toHaveLength(1);
  });
  it("moves a stale Source back when the workspace returned to the default disk", () => {
    const r = pinMountSources(cfg("/Volumes/AW Disk/aw-desktop/local1/data"), (p) => p);
    expect(JSON.parse(r.json).Mounts[0].Source).toBe("/Users/aw/aw-workspaces/local1");
  });
  it("is a no-op (same text) when already real, and leaves a target that does not resolve alone", () => {
    const text = cfg("/Users/aw/aw-workspaces/local1");
    expect(pinMountSources(text, (p) => p)).toEqual({ json: text, changed: [] });
    const gone = pinMountSources(cfg("/x"), () => { throw new Error("ENOENT"); });
    expect(gone.changed).toEqual([]);
  });
  it("ignores a config without mounts", () => {
    expect(pinMountSources('{"Mounts":null}', (p) => p).changed).toEqual([]);
  });
  it("builds the libkrun config path", () => {
    expect(machineConfigPath("/h", "libkrun", "aw-local1")).toBe("/h/.config/containers/podman/machine/libkrun/aw-local1.json");
  });
});

describe("machineHelperPids", () => {
  const ps = [
    "  101 /Applications/AW Desktop.app/Contents/Resources/engine/bin/krunkit --cpus 2 --device virtio-blk,path=/Users/aw/.awd/local1/home/x/aw-local1-arm64.raw --bootloader efi,variable-store=/Users/aw/.awd/local1/efi-bl-aw-local1",
    "  102 /Applications/AW Desktop.app/Contents/Resources/engine/bin/gvproxy -mtu 1500 -listen-vfkit unixgram:///tmp/aw-local1/podman/gvproxy.sock",
    "  103 /Applications/AW Desktop.app/Contents/Resources/engine/bin/krunkit --cpus 2 --device virtio-blk,path=/Users/aw/.awd/local12/aw-local12-arm64.raw",
    "  104 /opt/homebrew/Cellar/krunkit/1.3.2/bin/krunkit --cpus 12 --memory 16384",
    "  105 /usr/bin/tail -f /tmp/aw-local1/podman/aw-local1.log",
    "  106 /bin/ps -axo pid=,command=",
  ].join("\n");
  it("matches only this machine's krunkit/gvproxy/vfkit by whole name", () => {
    expect(machineHelperPids(ps, "aw-local1", 999)).toEqual([101, 102]);
    expect(machineHelperPids(ps, "aw-local12", 999)).toEqual([103]);
  });
  it("never returns its own pid", () => {
    expect(machineHelperPids(ps, "aw-local1", 101)).toEqual([102]);
  });
});
