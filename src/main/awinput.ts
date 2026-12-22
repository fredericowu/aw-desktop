import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { PERMISSION_COPY, PERMISSION_KEYS, isPermissionKey } from "../shared/permissions";
import type { PermissionKey, PermissionRow, PermissionStatus, PermissionsSnapshot } from "../shared/permissions";

/** Talks to the AWInput helper: the macOS process that holds Accessibility and Screen Recording (card 43e5bf3b).
 * Fixed verbs only (status, request, selftest). The helper authenticates this process by code signature, starts
 * on demand through LaunchServices (so macOS attributes the grants to it, not to AW Desktop) and exits when idle. */
export interface AwInputDeps {
  platform: NodeJS.Platform;
  /** Absolute path of the nested AWInput.app, or null when this build does not carry one (dev, Windows). */
  helperApp: () => string | null;
  /** A private (0700) directory the socket lives in. */
  socketDir: () => string;
  /** Start the helper through LaunchServices. Resolves once `open` has handed it off. */
  launch: (appPath: string, socketPath: string) => Promise<void>;
  /** How long to wait for a freshly launched helper to listen. */
  startTimeoutMs?: number;
  callTimeoutMs?: number;
}

type Verb = "status" | "request" | "selftest";
const SOCKET_NAME = "s";
// sockaddr_un.sun_path is 104 bytes on macOS.
const MAX_SOCKET_PATH = 100;

export function defaultLaunch(appPath: string, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // `open` (LaunchServices), never spawn: a spawned child is attributed to AW Desktop by TCC.
    execFile("/usr/bin/open", ["-g", "-a", appPath, "--args", "--socket", socketPath], (err) => (err ? reject(err) : resolve()));
  });
}

/** Create the socket directory as 0700 and refuse one that is not private. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const st = statSync(dir);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error("socket directory is not owned by this user");
  if ((st.mode & 0o077) !== 0) throw new Error("socket directory is not private");
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class AwInputClient {
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private readonly deps: AwInputDeps) {}

  get available(): boolean {
    return this.deps.platform === "darwin" && this.deps.helperApp() !== null;
  }

  /** Calls are serialized: one helper, one request in flight. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private exchange(socketPath: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const s = createConnection(socketPath);
      let buf = "";
      const timer = setTimeout(() => {
        s.destroy();
        reject(new Error("helper_timeout"));
      }, this.deps.callTimeoutMs ?? 15000);
      s.on("connect", () => s.write(JSON.stringify(payload) + "\n"));
      s.on("data", (d) => {
        buf += d.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        clearTimeout(timer);
        s.destroy();
        try {
          const v = JSON.parse(buf.slice(0, nl)) as unknown;
          if (v && typeof v === "object" && !Array.isArray(v)) resolve(v as Record<string, unknown>);
          else reject(new Error("helper_bad_reply"));
        } catch {
          reject(new Error("helper_bad_reply"));
        }
      });
      s.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      s.on("close", () => {
        clearTimeout(timer);
        if (!buf.includes("\n")) reject(new Error("helper_closed"));
      });
    });
  }

  private async call(verb: Verb, permission?: PermissionKey): Promise<Record<string, unknown>> {
    const app = this.deps.helperApp();
    if (this.deps.platform !== "darwin" || !app) throw new Error("helper_unavailable");
    const dir = this.deps.socketDir();
    const socketPath = join(dir, SOCKET_NAME);
    if (socketPath.length > MAX_SOCKET_PATH) throw new Error("helper_unavailable");
    ensurePrivateDir(dir);
    const payload: Record<string, unknown> = { verb };
    if (permission) payload.permission = permission;
    try {
      return await this.exchange(socketPath, payload);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ECONNREFUSED") throw e;
    }
    await this.deps.launch(app, socketPath);
    const deadline = Date.now() + (this.deps.startTimeoutMs ?? 8000);
    let last: unknown = new Error("helper_unavailable");
    while (Date.now() < deadline) {
      await sleep(150);
      if (!existsSync(socketPath)) continue;
      try {
        return await this.exchange(socketPath, payload);
      } catch (e) {
        last = e;
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ECONNREFUSED") throw e;
      }
    }
    throw last;
  }

  private static rows(status: Partial<Record<PermissionKey, PermissionStatus>>): PermissionRow[] {
    return PERMISSION_KEYS.map((key) => ({ key, ...PERMISSION_COPY[key], component: "AWInput" as const, status: status[key] ?? "unknown" }));
  }

  /** Live status of every row. Never prompts. Anything that is not a clean reply from the helper is "unknown". */
  snapshot(): Promise<PermissionsSnapshot> {
    if (this.deps.platform !== "darwin") return Promise.resolve({ supported: false, rows: [], reason: "unsupported_platform" });
    if (!this.available) return Promise.resolve({ supported: false, rows: AwInputClient.rows({}), reason: "helper_unavailable" });
    return this.enqueue(async () => {
      try {
        const r = await this.call("status");
        if (r.ok !== true) throw new Error("helper_refused");
        const status: Partial<Record<PermissionKey, PermissionStatus>> = {};
        for (const k of PERMISSION_KEYS) status[k] = r[k] === "granted" ? "granted" : r[k] === "missing" ? "missing" : "unknown";
        return { supported: true, rows: AwInputClient.rows(status) };
      } catch {
        return { supported: true, rows: AwInputClient.rows({}), reason: "helper_unavailable" as const };
      }
    });
  }

  /** Re-fire the prompt or open the matching System Settings pane. The reply never claims the grant happened. */
  request(permission: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    if (!isPermissionKey(permission)) return Promise.resolve({ status: 400, body: { error: "invalid_permission", message: "permission must be accessibility or screen." } });
    if (!this.available) return Promise.resolve({ status: 503, body: { error: "helper_unavailable" } });
    return this.enqueue(async () => {
      try {
        const r = await this.call("request", permission);
        const result = r.result;
        if (r.ok === true && (result === "prompted" || result === "opened_settings")) return { status: 200, body: { result } };
        return { status: 502, body: { error: "helper_refused" } };
      } catch {
        return { status: 503, body: { error: "helper_unavailable" } };
      }
    });
  }

  /** Does the grant work? Main-process only: not exposed on the web bridge. A no-op input event or a tiny capture. */
  selftest(permission: PermissionKey): Promise<"ok" | "missing" | "failed" | "unavailable"> {
    if (!this.available) return Promise.resolve("unavailable");
    return this.enqueue(async () => {
      try {
        const r = await this.call("selftest", permission);
        return r.ok === true && (r.result === "ok" || r.result === "missing" || r.result === "failed") ? r.result : "failed";
      } catch {
        return "unavailable";
      }
    });
  }
}
