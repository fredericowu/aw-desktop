// Mock workspace core for the banner smoke: answers what the bundled UI needs to render its top bar, and /api/health
// for the supervisor and LocalRuntime.waitFor. Plain HTTP on the registry's apiPort; the app's front server proxies to it.
import { createServer } from "node:http";

export const MOCK_USER = {
  id: 1, email: "e2e@example.invalid", is_active: true, platform_role: null, is_aw_owner: true,
  glasses_workspace: null, memberships: [{ workspace: "banner-smoke", role: "owner" }],
};

const j = (res, code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };

/** Pure router so test/bannerSmoke.test.ts can exercise it without a socket. Returns [status, body]. */
export function route(method, url) {
  const p = url.split("?")[0];
  if (p === "/api/health") return [200, { status: "ok" }];
  if (p === "/api/auth/status") return [200, { authenticated: true, mode: "identity", user: MOCK_USER }];
  if (p === "/api/identity/me") return [200, MOCK_USER];
  if (p === "/api/components" || p === "/api/apps" || p === "/api/workspaces") return [200, []];
  return method === "GET" ? [200, {}] : [200, { ok: true }];
}

/** Start listening on `port` (127.0.0.1). Resolves with the server and the request log array. */
export function startMockCore(port) {
  const log = [];
  const server = createServer((req, res) => {
    log.push(`${req.method} ${req.url}`);
    const [code, body] = route(req.method ?? "GET", req.url ?? "/");
    j(res, code, body);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve({ server, log, close: () => new Promise((r) => server.close(() => r())) }));
  });
}
