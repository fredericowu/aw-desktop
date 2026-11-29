import { execFileSync } from "node:child_process";
import { describe, it, expect, vi } from "vitest";

vi.mock("electron", () => ({ app: { isPackaged: true, getPath: () => "/tmp", getVersion: () => "0.0.0" } }));

import { pickAutoUpdater } from "../src/main/updater";

describe("pickAutoUpdater", () => {
  it("falls back to default.autoUpdater when the namespace has no named export", () => {
    const au = { on: () => undefined };
    expect(pickAutoUpdater({ default: { autoUpdater: au } })).toBe(au);
  });
  it("prefers the named export", () => {
    const au = {};
    expect(pickAutoUpdater({ autoUpdater: au, default: { autoUpdater: {} } })).toBe(au);
  });
  it("throws a clear error instead of a TypeError on undefined", () => {
    expect(() => pickAutoUpdater({})).toThrow(/no autoUpdater/);
  });
  it("real electron-updater under native import(): named autoUpdater is hidden, default carries it (v0.1.20 TypeError)", () => {
    const code =
      'const ns = await import("electron-updater");' +
      'console.log(JSON.stringify({named: "autoUpdater" in ns, viaDefault: !!Object.getOwnPropertyDescriptor(ns.default, "autoUpdater")}))';
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", code], { cwd: process.cwd(), encoding: "utf8" });
    expect(JSON.parse(out)).toEqual({ named: false, viaDefault: true });
  });
});
