import { mkdtempSync, rmSync, chmodSync, statSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AwInputClient, ensurePrivateDir } from "../src/main/awinput";
import { markSetupSeen, setupNeeded, setupSeen } from "../src/main/awinputSetup";
import type { PermissionsSnapshot } from "../src/shared/permissions";

type Reply = Record<string, unknown>;

/** A stand-in for the helper: the same newline JSON protocol on a real Unix socket. */
function fakeHelper(path: string, handler: (req: Reply) => Reply | "drop"): Promise<Server> {
  return new Promise((resolve) => {
    const srv = createServer((c) => {
      let buf = "";
      c.on("data", (d) => {
        buf += d.toString();
        if (!buf.includes("\n")) return;
        const out = handler(JSON.parse(buf.split("\n")[0]));
        if (out === "drop") return c.destroy();
        c.end(JSON.stringify(out) + "\n");
      });
    });
    srv.listen(path, () => resolve(srv));
  });
}

let dir: string;
let srv: Server | null;
const launches: string[] = [];
const client = (over: Partial<ConstructorParameters<typeof AwInputClient>[0]> = {}) =>
  new AwInputClient({ platform: "darwin", helperApp: () => "/Apps/AWInput.app", socketDir: () => dir, launch: async (_a, s) => void launches.push(s), startTimeoutMs: 600, callTimeoutMs: 1000, ...over });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "awi-"));
  ensurePrivateDir(dir);
  srv = null;
  launches.length = 0;
});
afterEach(() => {
  srv?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("AwInputClient status", () => {
  it("maps granted, missing and a revocation without ever prompting", async () => {
    const seen: Reply[] = [];
    let ax = "granted";
    srv = await fakeHelper(join(dir, "s"), (r) => (seen.push(r), { ok: true, accessibility: ax, screen: "missing" }));
    const c = client();
    let snap = await c.snapshot();
    expect(snap.rows.map((r) => [r.key, r.status])).toEqual([["accessibility", "granted"], ["screen", "missing"]]);
    ax = "missing"; // revoked in System Settings
    snap = await c.snapshot();
    expect(snap.rows[0].status).toBe("missing");
    expect(seen.every((r) => r.verb === "status")).toBe(true);
  });

  it("never invents Granted: odd or refused replies are Unknown", async () => {
    srv = await fakeHelper(join(dir, "s"), () => ({ ok: true, accessibility: "yes", screen: 1 }));
    expect((await client().snapshot()).rows.map((r) => r.status)).toEqual(["unknown", "unknown"]);
    srv.close();
    rmSync(join(dir, "s"), { force: true });
    srv = await fakeHelper(join(dir, "s"), () => ({ ok: false, error: "unauthorized" }));
    const snap = await client().snapshot();
    expect(snap.rows.map((r) => r.status)).toEqual(["unknown", "unknown"]);
    expect(snap.reason).toBe("helper_unavailable");
  });

  it("is Unknown when the helper cannot be reached or started", async () => {
    const snap = await client().snapshot();
    expect(snap.rows.map((r) => r.status)).toEqual(["unknown", "unknown"]);
    expect(snap.reason).toBe("helper_unavailable");
    expect(launches).toEqual([join(dir, "s")]);
  });

  it("is unsupported off macOS and without a bundled helper", async () => {
    expect(await client({ platform: "win32" }).snapshot()).toEqual({ supported: false, rows: [], reason: "unsupported_platform" });
    const s = await client({ helperApp: () => null }).snapshot();
    expect(s.supported).toBe(false);
    expect(s.rows.every((r) => r.status === "unknown")).toBe(true);
    expect(launches).toEqual([]);
  });
});

describe("AwInputClient request", () => {
  it("passes only an allowlisted permission and relays prompted or opened_settings", async () => {
    const seen: Reply[] = [];
    srv = await fakeHelper(join(dir, "s"), (r) => (seen.push(r), { ok: true, result: seen.length === 1 ? "prompted" : "opened_settings" }));
    const c = client();
    expect((await c.request("accessibility")).body).toEqual({ result: "prompted" });
    expect((await c.request("screen")).body).toEqual({ result: "opened_settings" });
    expect(seen).toEqual([{ verb: "request", permission: "accessibility" }, { verb: "request", permission: "screen" }]);
    const bad = await c.request("input_monitoring");
    expect(bad.status).toBe(400);
    expect(seen.length).toBe(2);
  });

  it("never relays a granted claim", async () => {
    srv = await fakeHelper(join(dir, "s"), () => ({ ok: true, result: "granted" }));
    expect((await client().request("screen")).status).toBe(502);
  });

  it("503s when the helper is not there", async () => {
    expect((await client().request("screen")).status).toBe(503);
    expect((await client({ helperApp: () => null }).request("screen")).status).toBe(503);
  });
});

describe("AwInputClient selftest", () => {
  it("reports ok, missing (denied) and unavailable", async () => {
    srv = await fakeHelper(join(dir, "s"), (r) => ({ ok: true, result: r.permission === "screen" ? "ok" : "missing" }));
    const c = client();
    expect(await c.selftest("screen")).toBe("ok");
    expect(await c.selftest("accessibility")).toBe("missing");
    expect(await client({ helperApp: () => null }).selftest("screen")).toBe("unavailable");
  });
});

describe("socket directory", () => {
  it("is created private and a loose one is repaired or refused", () => {
    const d = join(dir, "sub");
    ensurePrivateDir(d);
    expect(statSync(d).mode & 0o077).toBe(0);
    chmodSync(d, 0o777);
    ensurePrivateDir(d);
    expect(statSync(d).mode & 0o077).toBe(0);
  });
});

describe("guided setup", () => {
  const snap = (statuses: ("granted" | "missing" | "unknown")[], extra: Partial<PermissionsSnapshot> = {}): PermissionsSnapshot => ({
    supported: true,
    rows: statuses.map((status, i) => ({ key: i ? "screen" : "accessibility", label: "x", purpose: "y", component: "AWInput", status })),
    ...extra,
  });
  it("is offered once, only for a packaged build with something missing, and 'seen' sticks", () => {
    expect(setupNeeded(snap(["missing", "granted"]), { packaged: true, seen: false })).toBe(true);
    expect(setupNeeded(snap(["granted", "granted"]), { packaged: true, seen: false })).toBe(false);
    expect(setupNeeded(snap(["missing", "missing"]), { packaged: false, seen: false })).toBe(false);
    expect(setupNeeded(snap(["missing", "missing"]), { packaged: true, seen: true })).toBe(false);
    expect(setupNeeded(snap(["unknown", "unknown"], { reason: "helper_unavailable" }), { packaged: true, seen: false })).toBe(false);
    const f = join(dir, "setup.json");
    expect(setupSeen(f)).toBe(false);
    markSetupSeen(f);
    expect(setupSeen(f)).toBe(true);
  });
});
