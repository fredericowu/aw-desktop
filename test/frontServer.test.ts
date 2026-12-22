import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import { createServer as netServer } from "node:net";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFrontServer, resolveStatic, type FrontServer } from "../src/main/frontServer";

async function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = netServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });
}

interface Resp { status: number; headers: IncomingHttpHeaders; body: string }
function get(port: number, path: string, opts: { host?: string; method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Resp> {
  return new Promise((resolve, reject) => {
    const r = request(
      { host: "127.0.0.1", port, path, method: opts.method ?? "GET", headers: { host: opts.host ?? `127.0.0.1:${port}`, ...opts.headers } },
      (res) => {
        let b = "";
        res.on("data", (c) => (b += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
      },
    );
    r.on("error", reject);
    r.end(opts.body);
  });
}

/** Attempt a WS-style upgrade; resolves with the status line or the upgraded socket echoing. */
function upgrade(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; echo?: string }> {
  return new Promise((resolve) => {
    const r = request({ host: "127.0.0.1", port, path, headers: { connection: "Upgrade", upgrade: "websocket", host: `127.0.0.1:${port}`, ...headers } });
    r.on("upgrade", (res, sock) => {
      sock.write("ping");
      sock.once("data", (d) => {
        sock.destroy();
        resolve({ status: res.statusCode ?? 0, echo: d.toString() });
      });
    });
    r.on("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0 });
    });
    r.on("error", () => resolve({ status: 0 }));
    r.end();
  });
}

let upstream: Server;
let seen: { method?: string; url?: string; headers: IncomingHttpHeaders; body: string; upgraded: number };
let apiPort: number;
let uiPort: number;
let front: FrontServer;
let dir: string;
const upSocks = new Set<import("node:net").Socket>();

beforeAll(async () => {
  seen = { headers: {}, body: "", upgraded: 0 };
  upstream = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      seen = { ...seen, method: req.method, url: req.url, headers: req.headers, body: b };
      res.writeHead(201, { "content-type": "application/json", "x-up": "1" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  upstream.on("upgrade", (req, sock) => {
    seen.upgraded++;
    upSocks.add(sock);
    sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    sock.on("data", (d) => sock.write(d)); // echo
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  apiPort = (upstream.address() as { port: number }).port;
  uiPort = await freePort();
  dir = mkdtempSync(join(tmpdir(), "front-"));
  mkdirSync(join(dir, "ui", "assets"), { recursive: true });
  writeFileSync(join(dir, "ui", "index.html"), "<html>SPA</html>");
  writeFileSync(join(dir, "ui", "assets", "app.js"), "console.log(1)");
  writeFileSync(join(dir, "secret.txt"), "TOP-SECRET");
  front = createFrontServer({ uiPort, apiPort, staticDir: join(dir, "ui") });
  await front.listen();
});
afterAll(async () => {
  await front.close();
  upstream.closeAllConnections();
  for (const s of upSocks) s.destroy();
  await new Promise((r) => upstream.close(r));
});

describe("host check", () => {
  it("accepts 127.0.0.1:<ui> and localhost:<ui>", async () => {
    expect((await get(uiPort, "/")).status).toBe(200);
    expect((await get(uiPort, "/", { host: `localhost:${uiPort}` })).status).toBe(200);
  });
  it.each(["evil.example.com", "evil.example.com:80", "127.0.0.1", "127.0.0.1:9999", "localhost", "127.0.0.1.evil.com"])("rejects Host %s with 421", async (h) => {
    expect((await get(uiPort, "/", { host: h })).status).toBe(421);
    expect((await get(uiPort, "/api/x", { host: h })).status).toBe(421);
  });
  it("also 421s an upgrade with a bad Host", async () => {
    expect((await upgrade(uiPort, "/ws/x", { host: "evil.com", origin: `http://127.0.0.1:${uiPort}` })).status).toBe(421);
  });
  it("is bound to loopback only", () => {
    expect((front.server.address() as { address: string }).address).toBe("127.0.0.1");
  });
});

describe("proxy", () => {
  it("forwards method, path, body and status; passes credentials through untouched and adds none", async () => {
    const r = await get(uiPort, "/api/things?a=1", {
      method: "POST",
      body: "payload",
      headers: { cookie: "aw_id_jwt=abc", "content-type": "text/plain" },
    });
    expect(r.status).toBe(201);
    expect(r.headers["x-up"]).toBe("1");
    expect(JSON.parse(r.body)).toEqual({ ok: true });
    expect(seen.method).toBe("POST");
    expect(seen.url).toBe("/api/things?a=1");
    expect(seen.body).toBe("payload");
    expect(seen.headers.cookie).toBe("aw_id_jwt=abc");
    expect(seen.headers.host).toBe(`127.0.0.1:${apiPort}`);
    await get(uiPort, "/api/y");
    expect(seen.headers.authorization).toBeUndefined();
    expect(seen.headers.cookie).toBeUndefined();
  });
  it("502s when the upstream is down", async () => {
    const p = await freePort();
    const dead = createFrontServer({ uiPort: await freePort(), apiPort: p, staticDir: dir });
    await dead.listen();
    const port = (dead.server.address() as { port: number }).port;
    const r = await get(port, "/api/x");
    expect(r.status).toBe(502);
    expect(JSON.parse(r.body)).toMatchObject({ error: "workspace_unreachable" });
    await dead.close();
  });
});

describe("websocket", () => {
  it("tunnels an upgrade with an allowed Origin (127.0.0.1 and localhost) and echoes", async () => {
    for (const o of [`http://127.0.0.1:${uiPort}`, `http://localhost:${uiPort}`]) {
      const r = await upgrade(uiPort, "/ws/terminal", { origin: o });
      expect(r).toEqual({ status: 101, echo: "ping" });
    }
  });
  it("rejects a missing Origin with 403 and never reaches upstream", async () => {
    const before = seen.upgraded;
    expect((await upgrade(uiPort, "/ws/terminal", {})).status).toBe(403);
    expect(seen.upgraded).toBe(before);
  });
  it.each(["http://evil.com", `http://127.0.0.1:${1}`, "https://127.0.0.1", "null", "http://127.0.0.1.evil.com"])("rejects Origin %s with 403", async (o) => {
    const before = seen.upgraded;
    expect((await upgrade(uiPort, "/ws/terminal", { origin: o })).status).toBe(403);
    expect(seen.upgraded).toBe(before);
  });
  it("only upgrades /ws and /api paths", async () => {
    expect((await upgrade(uiPort, "/other", { origin: `http://127.0.0.1:${uiPort}` })).status).toBe(404);
  });
});

describe("app subdomain hosts (Tier-2 container-app windows)", () => {
  const appHost = () => `kali-linux.app.localhost:${uiPort}`;
  it("proxies ANY path with the Host preserved, credentials untouched", async () => {
    const r = await get(uiPort, "/vnc/index.html?x=1", { host: appHost(), headers: { cookie: "aw_id_jwt=abc" } });
    expect(r.status).toBe(201);
    expect(seen.url).toBe("/vnc/index.html?x=1");
    expect(seen.headers.host).toBe(appHost());
    expect(seen.headers.cookie).toBe("aw_id_jwt=abc");
  });
  it("tunnels a WebSocket upgrade on any path when Origin is the same app host", async () => {
    const r = await upgrade(uiPort, "/websockify", { host: appHost(), origin: `http://${appHost()}` });
    expect(r).toEqual({ status: 101, echo: "ping" });
    expect(seen.headers.host).toBe(appHost());
  });
  it("also accepts the SPA origin on an app-host upgrade", async () => {
    expect((await upgrade(uiPort, "/websockify", { host: appHost(), origin: `http://127.0.0.1:${uiPort}` })).status).toBe(101);
  });
  it.each(["http://evil.com", "http://other.app.localhost:" + 1, "http://kali-linux.app.localhost", "", "null"])("rejects app-host upgrade with Origin %s", async (o) => {
    const before = seen.upgraded;
    const h: Record<string, string> = { host: appHost() };
    if (o) h.origin = o;
    expect((await upgrade(uiPort, "/websockify", h)).status).toBe(403);
    expect(seen.upgraded).toBe(before);
  });
  it.each([
    "kali-linux.app.localhost", // no port
    "kali-linux.app.localhost:1", // wrong port
    "kali-linux.app.127.0.0.1:PORT",
    "kali-linux.app.localhost.evil.com:PORT", // DNS rebinding shape
    "kali-linux.app.localhost:PORT.evil.com",
    "evil.com:PORT",
    "a.b.app.localhost:PORT", // multi-label app id
    ".app.localhost:PORT",
    "-x.app.localhost:PORT",
    "app.localhost:PORT",
    "kali-linux.app.localhost:PORT@evil.com",
  ])("keeps 421 for Host %s (DNS-rebinding negatives)", async (h) => {
    const host = h.replace("PORT", String(uiPort));
    const before = seen.url;
    expect((await get(uiPort, "/x", { host })).status).toBe(421);
    expect(seen.url).toBe(before);
    expect((await upgrade(uiPort, "/websockify", { host, origin: `http://${host}` })).status).toBe(421);
  });
});

describe("static", () => {
  it("serves files with a content type", async () => {
    const r = await get(uiPort, "/assets/app.js");
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toContain("javascript");
    expect(r.body).toBe("console.log(1)");
  });
  it("SPA fallback for route-like paths, 404 for missing assets", async () => {
    expect((await get(uiPort, "/some/route")).body).toBe("<html>SPA</html>");
    expect((await get(uiPort, "/missing.js")).status).toBe(404);
  });
  it("blocks path traversal (raw, encoded, double-encoded stays literal)", async () => {
    for (const p of ["/../secret.txt", "/%2e%2e/secret.txt", "/assets/../../secret.txt", "/..%2fsecret.txt", "/%5c..%5csecret.txt", "/%00"]) {
      const r = await get(uiPort, p);
      expect(r.body).not.toContain("TOP-SECRET");
      expect([200, 400, 403, 404]).toContain(r.status);
    }
    expect([403, 404]).toContain((await get(uiPort, "/%2e%2e/secret.txt")).status);
  });
  it("resolveStatic stays inside the root", () => {
    expect(resolveStatic("/r", "/a/b.js")).toBe("/r/a/b.js");
    expect(resolveStatic("/r", "/../x")).toBeNull();
    expect(resolveStatic("/r", "/a/../../x")).toBeNull();
    expect(resolveStatic("/r", "/%E0%A4%A")).toBeNull();
  });
  it("405 for non-GET static requests", async () => {
    expect((await get(uiPort, "/", { method: "POST" })).status).toBe(405);
  });
});

describe("desktop bridge (/desktop/v1)", () => {
  let dPort: number;
  let dFront: FrontServer;
  let requested = 0;
  let reclaimed = 0;
  let shutdowns = 0;
  const permRequests: unknown[] = [];
  let preflighted = 0;
  const grown: number[] = [];
  const confirms: boolean[] = [];
  const previous: string[] = [];
  beforeAll(async () => {
    dPort = await freePort();
    dFront = createFrontServer({
      uiPort: dPort,
      apiPort,
      staticDir: join(dir, "ui"),
      desktop: {
        about: async () => ({ app_version: "1.2.3" }),
        requestUpgrade: () => {
          requested++;
          return { status: 202, body: { ok: true } };
        },
        enginePreflight: async () => {
          preflighted++;
          return { ok: false, code: "engine_low_space", message: "low" };
        },
        reclaimSpace: async () => {
          reclaimed++;
          return { status: 200, body: { ok: true, freed_bytes: 5 } };
        },
        diskInfo: async () => ({ current_gib: 40, options_gib: [80], status: { state: "idle" } }),
        growDisk: async (gib: number, opts?: { confirmShrink?: boolean }) => {
          grown.push(gib);
          confirms.push(opts?.confirmShrink === true);
          return { status: 202, body: { ok: true, target_gib: gib } };
        },
        previousDisk: async (action: "restore" | "delete") => {
          previous.push(action);
          return { status: 202, body: { ok: true, operation: action } };
        },
        shutdown: () => {
          shutdowns++;
          return { status: 202, body: { ok: true } };
        },
        permissions: async () => ({ supported: true, rows: [{ key: "accessibility", status: "missing" }] }),
        requestPermission: async (permission: unknown) => {
          permRequests.push(permission);
          return permission === "accessibility" || permission === "screen" ? { status: 200, body: { result: "prompted" } } : { status: 400, body: { error: "invalid_permission" } };
        },
      },
    });
    await dFront.listen();
  });
  afterAll(async () => {
    await dFront.close();
  });
  const origin = () => `http://127.0.0.1:${dPort}`;

  it("GET about answers JSON with kind aw-desktop, no-store", async () => {
    const r = await get(dPort, "/desktop/v1/about");
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toContain("application/json");
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(r.body)).toEqual({ kind: "aw-desktop", app_version: "1.2.3" });
  });
  it("wrong Host is 421", async () => {
    expect((await get(dPort, "/desktop/v1/about", { host: "evil.com" })).status).toBe(421);
  });
  it("is not answered on an app host (proxied to the core instead)", async () => {
    const r = await get(dPort, "/desktop/v1/about", { host: `kali.app.localhost:${dPort}` });
    expect(r.status).toBe(201);
  });
  it("POST upgrade: wrong Origin 403, missing JSON type 415, nothing requested", async () => {
    expect((await get(dPort, "/desktop/v1/upgrade", { method: "POST", headers: { origin: "http://evil.com", "content-type": "application/json" }, body: "{}" })).status).toBe(403);
    expect((await get(dPort, "/desktop/v1/upgrade", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(403);
    expect((await get(dPort, "/desktop/v1/upgrade", { method: "POST", headers: { origin: origin(), "content-type": "text/plain" }, body: "x" })).status).toBe(415);
    expect(requested).toBe(0);
  });
  it("POST upgrade with the loopback Origin asks to open the modal (202)", async () => {
    const r = await get(dPort, "/desktop/v1/upgrade", { method: "POST", headers: { origin: origin(), "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(202);
    expect(requested).toBe(1);
  });
  it("GET engine/preflight answers the result as JSON, no-store; other methods 405", async () => {
    const r = await get(dPort, "/desktop/v1/engine/preflight");
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(r.body)).toEqual({ ok: false, code: "engine_low_space", message: "low" });
    expect(preflighted).toBe(1);
    expect((await get(dPort, "/desktop/v1/engine/preflight", { method: "POST", headers: { origin: origin(), "content-type": "application/json" }, body: "{}" })).status).toBe(405);
    expect(preflighted).toBe(1);
  });
  it("engine/preflight: wrong Host is 421 and an app host is proxied, never answered", async () => {
    expect((await get(dPort, "/desktop/v1/engine/preflight", { host: "evil.com" })).status).toBe(421);
    expect((await get(dPort, "/desktop/v1/engine/preflight", { host: `kali.app.localhost:${dPort}` })).status).toBe(201);
    expect(preflighted).toBe(1);
  });
  it("POST engine/reclaim is guarded like upgrade: Origin, JSON type and method, and nothing runs when refused", async () => {
    const post = (headers: Record<string, string>, method = "POST") => get(dPort, "/desktop/v1/engine/reclaim", { method, headers, body: "{}" });
    expect((await post({ origin: "http://evil.com", "content-type": "application/json" })).status).toBe(403);
    expect((await post({ "content-type": "application/json" })).status).toBe(403);
    expect((await post({ origin: "http://127.0.0.1:1", "content-type": "application/json" })).status).toBe(403);
    expect((await post({ origin: origin(), "content-type": "text/plain" })).status).toBe(415);
    expect((await post({ origin: origin() })).status).toBe(415);
    expect((await post({ origin: origin(), "content-type": "application/json" }, "GET")).status).toBe(405);
    expect((await post({ origin: origin(), "content-type": "application/json" }, "PUT")).status).toBe(405);
    expect((await get(dPort, "/desktop/v1/engine/reclaim", { method: "POST", host: "evil.com", headers: { origin: origin(), "content-type": "application/json" }, body: "{}" })).status).toBe(421);
    expect(reclaimed).toBe(0);
  });
  it("POST engine/reclaim with the loopback Origin and JSON runs it and relays the status and body", async () => {
    const r = await get(dPort, "/desktop/v1/engine/reclaim", { method: "POST", headers: { origin: origin(), "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ ok: true, freed_bytes: 5 });
    expect(reclaimed).toBe(1);
  });
  describe("engine/disk", () => {
    const post = (headers: Record<string, string>, body: string, method = "POST") => get(dPort, "/desktop/v1/engine/disk", { method, headers, body });
    const okH = () => ({ origin: origin(), "content-type": "application/json" });
    it("GET answers the picker data, no-store", async () => {
      const r = await get(dPort, "/desktop/v1/engine/disk");
      expect(r.status).toBe(200);
      expect(r.headers["cache-control"]).toBe("no-store");
      expect(JSON.parse(r.body).options_gib).toEqual([80]);
    });
    it("POST is guarded: Origin, JSON type, method; nothing grows when refused", async () => {
      const body = JSON.stringify({ disk_gib: 80, confirm: true });
      expect((await post({ origin: "http://evil.com", "content-type": "application/json" }, body)).status).toBe(403);
      expect((await post({ "content-type": "application/json" }, body)).status).toBe(403);
      expect((await post({ origin: origin(), "content-type": "text/plain" }, body)).status).toBe(415);
      expect((await post(okH(), body, "PUT")).status).toBe(405);
      expect((await get(dPort, "/desktop/v1/engine/disk", { method: "POST", host: "evil.com", headers: okH(), body })).status).toBe(421);
      expect(grown).toEqual([]);
    });
    it("POST needs confirm:true and a whole-number disk_gib, a bad body is 400, and none of them grow", async () => {
      expect((await post(okH(), JSON.stringify({ disk_gib: 80 }))).status).toBe(400);
      expect((await post(okH(), JSON.stringify({ disk_gib: 80, confirm: "true" }))).status).toBe(400);
      expect((await post(okH(), JSON.stringify({ disk_gib: "80", confirm: true }))).status).toBe(400);
      expect((await post(okH(), JSON.stringify({ disk_gib: 80.5, confirm: true }))).status).toBe(400);
      expect((await post(okH(), "not json")).status).toBe(400);
      expect((await post(okH(), "[]")).status).toBe(400);
      expect((await post(okH(), JSON.stringify({ disk_gib: 80, confirm: true, pad: "x".repeat(5000) }))).status).toBe(400);
      expect(grown).toEqual([]);
    });
    it("POST with Origin, JSON, confirm and a size runs it and relays status and body", async () => {
      const r = await post(okH(), JSON.stringify({ disk_gib: 120, confirm: true }));
      expect(r.status).toBe(202);
      expect(JSON.parse(r.body)).toEqual({ ok: true, target_gib: 120 });
      expect(grown).toEqual([120]);
    });
  });
  describe("engine/disk shrink and previous disk", () => {
    const okH = () => ({ origin: origin(), "content-type": "application/json" });
    const post = (path: string, headers: Record<string, string>, body: string, method = "POST") => get(dPort, path, { method, headers, body });
    it("a resize passes confirm_shrink on to the bridge only when it is exactly true", async () => {
      grown.length = 0;
      confirms.length = 0;
      await post("/desktop/v1/engine/disk", okH(), JSON.stringify({ disk_gib: 50, confirm: true }));
      await post("/desktop/v1/engine/disk", okH(), JSON.stringify({ disk_gib: 50, confirm: true, confirm_shrink: "true" }));
      await post("/desktop/v1/engine/disk", okH(), JSON.stringify({ disk_gib: 50, confirm: true, confirm_shrink: true }));
      expect(confirms).toEqual([false, false, true]);
    });
    it("previous: Origin, JSON type and method are guarded and nothing runs when refused", async () => {
      previous.length = 0;
      const body = JSON.stringify({ action: "delete", confirm: true });
      expect((await post("/desktop/v1/engine/disk/previous", { origin: "http://evil.com", "content-type": "application/json" }, body)).status).toBe(403);
      expect((await post("/desktop/v1/engine/disk/previous", { "content-type": "application/json" }, body)).status).toBe(403);
      expect((await post("/desktop/v1/engine/disk/previous", { origin: origin(), "content-type": "text/plain" }, body)).status).toBe(415);
      expect((await post("/desktop/v1/engine/disk/previous", okH(), body, "GET")).status).toBe(405);
      expect(previous).toEqual([]);
    });
    it("previous: needs confirm:true and a known action", async () => {
      previous.length = 0;
      expect((await post("/desktop/v1/engine/disk/previous", okH(), JSON.stringify({ action: "delete" }))).status).toBe(400);
      expect((await post("/desktop/v1/engine/disk/previous", okH(), JSON.stringify({ action: "wipe", confirm: true }))).status).toBe(400);
      expect((await post("/desktop/v1/engine/disk/previous", okH(), "not json")).status).toBe(400);
      expect(previous).toEqual([]);
    });
    it("previous: restore and delete reach the bridge and relay its answer", async () => {
      previous.length = 0;
      const r = await post("/desktop/v1/engine/disk/previous", okH(), JSON.stringify({ action: "restore", confirm: true }));
      expect(r.status).toBe(202);
      expect(JSON.parse(r.body)).toEqual({ ok: true, operation: "restore" });
      await post("/desktop/v1/engine/disk/previous", okH(), JSON.stringify({ action: "delete", confirm: true }));
      expect(previous).toEqual(["restore", "delete"]);
    });
  });
  describe("shutdown", () => {
    const okH = () => ({ origin: origin(), "content-type": "application/json" });
    const post = (headers: Record<string, string>, body: string, method = "POST") => get(dPort, "/desktop/v1/shutdown", { method, headers, body });
    it("is guarded by Origin, JSON type, method and confirm:true; nothing runs when refused", async () => {
      shutdowns = 0;
      const body = JSON.stringify({ confirm: true });
      expect((await post({ origin: "http://evil.com", "content-type": "application/json" }, body)).status).toBe(403);
      expect((await post({ "content-type": "application/json" }, body)).status).toBe(403);
      expect((await post({ origin: origin(), "content-type": "text/plain" }, body)).status).toBe(415);
      expect((await post(okH(), body, "GET")).status).toBe(405);
      expect((await post(okH(), "{}")).status).toBe(400);
      expect((await post(okH(), "not json")).status).toBe(400);
      expect(shutdowns).toBe(0);
    });
    it("a confirmed request reaches the bridge once and relays its answer", async () => {
      shutdowns = 0;
      const r = await post(okH(), JSON.stringify({ confirm: true }));
      expect(r.status).toBe(202);
      expect(JSON.parse(r.body)).toEqual({ ok: true });
      expect(shutdowns).toBe(1);
    });
  });
  describe("permissions", () => {
    const okH = () => ({ origin: origin(), "content-type": "application/json" });
    const post = (headers: Record<string, string>, body: string, method = "POST") => get(dPort, "/desktop/v1/permissions/request", { method, headers, body });
    it("GET answers the live status and refuses other methods", async () => {
      const r = await get(dPort, "/desktop/v1/permissions");
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body).rows[0].status).toBe("missing");
      expect((await get(dPort, "/desktop/v1/permissions", { method: "POST", headers: okH(), body: "{}" })).status).toBe(405);
    });
    it("request is guarded by Origin, JSON type, method and confirm:true; nothing runs when refused", async () => {
      permRequests.length = 0;
      const body = JSON.stringify({ permission: "screen", confirm: true });
      expect((await post({ origin: "http://evil.com", "content-type": "application/json" }, body)).status).toBe(403);
      expect((await post({ "content-type": "application/json" }, body)).status).toBe(403);
      expect((await post({ origin: origin(), "content-type": "text/plain" }, body)).status).toBe(415);
      expect((await post(okH(), body, "GET")).status).toBe(405);
      expect((await post(okH(), JSON.stringify({ permission: "screen" }))).status).toBe(400);
      expect((await post(okH(), "not json")).status).toBe(400);
      expect(permRequests).toEqual([]);
    });
    it("a confirmed request reaches the bridge with the permission and never reports granted", async () => {
      permRequests.length = 0;
      const r = await post(okH(), JSON.stringify({ permission: "screen", confirm: true }));
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body)).toEqual({ result: "prompted" });
      expect(permRequests).toEqual(["screen"]);
      expect((await post(okH(), JSON.stringify({ permission: "camera", confirm: true }))).status).toBe(400);
    });
    it("a bridge without permissions 404s both paths", async () => {
      const p = await freePort();
      const bare = createFrontServer({ uiPort: p, apiPort, staticDir: join(dir, "ui"), desktop: { about: async () => ({}), requestUpgrade: () => ({ status: 202, body: {} }) } });
      await bare.listen();
      expect((await get(p, "/desktop/v1/permissions")).status).toBe(404);
      expect((await get(p, "/desktop/v1/permissions/request", { method: "POST", headers: { origin: `http://127.0.0.1:${p}`, "content-type": "application/json" }, body: "{}" })).status).toBe(404);
      await bare.close();
    });
  });
  it("a bridge without the engine methods 404s those paths", async () => {
    const p = await freePort();
    const bare = createFrontServer({ uiPort: p, apiPort, staticDir: join(dir, "ui"), desktop: { about: async () => ({}), requestUpgrade: () => ({ status: 202, body: {} }) } });
    await bare.listen();
    expect((await get(p, "/desktop/v1/engine/preflight")).status).toBe(404);
    expect((await get(p, "/desktop/v1/engine/disk")).status).toBe(404);
    expect((await get(p, "/desktop/v1/engine/disk/previous", { method: "POST", headers: { origin: `http://127.0.0.1:${p}`, "content-type": "application/json" }, body: "{}" })).status).toBe(404);
    expect((await get(p, "/desktop/v1/engine/reclaim", { method: "POST", headers: { origin: `http://127.0.0.1:${p}`, "content-type": "application/json" }, body: "{}" })).status).toBe(404);
    await bare.close();
  });
  it("without a bridge the path is plain static (SPA html), not JSON", async () => {
    const r = await get(uiPort, "/desktop/v1/about");
    expect(r.headers["content-type"]).toContain("text/html");
  });
});
