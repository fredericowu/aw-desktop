import { app } from "electron";
import { appendDiagnostic } from "./diagnostics";
import { join } from "node:path";

/** How long quitAndInstall gets to take the app down before we exit ourselves. */
export const INSTALL_QUIT_GRACE_MS = 15_000;
export const UPDATE_RECHECK_MS = 4 * 60 * 60 * 1000;

let updateDownloaded: string | null = null;

const logFile = (): string => join(app.getPath("userData"), "diagnostics.log");
function record(code: string, raw: string): void {
  appendDiagnostic(logFile(), { context: "updater", code, raw, account: "" });
}

/** electron-updater logger that writes into the diagnostics log instead of being null. */
export const updaterLogger = {
  info: (m?: unknown) => record("info", String(m)),
  warn: (m?: unknown) => record("warn", String(m)),
  error: (m?: unknown) => record("error", String(m)),
  debug: () => undefined,
};

let wired = false;

type UpdaterNs = { autoUpdater?: unknown; default?: { autoUpdater?: unknown } };

/** Pick autoUpdater off a dynamic import() of electron-updater. The package is CJS and defines
 * autoUpdater as a lazy getter, which Node's native import() cannot see as a named export, so the
 * namespace has it undefined and only `default` (module.exports) carries it. */
export function pickAutoUpdater<T>(ns: UpdaterNs): T {
  const u = ns.autoUpdater ?? ns.default?.autoUpdater;
  if (!u) throw new Error("electron-updater exposes no autoUpdater");
  return u as T;
}

async function loadAutoUpdater() {
  const ns = await import("electron-updater");
  return pickAutoUpdater<typeof import("electron-updater").autoUpdater>(ns as UpdaterNs);
}

/** electron-updater against GitHub Releases. Every attempt and failure lands in diagnostics.log;
 * failures are never fatal. Safe to call repeatedly (launch, timer, resume). */
export async function checkForUpdates(): Promise<void> {
  if (!app.isPackaged) return;
  try {
    const autoUpdater = await loadAutoUpdater();
    if (!wired) {
      wired = true;
      autoUpdater.logger = updaterLogger as never;
      // CI smoke only (e2e/updater-smoke.mjs): check the live feed without ever downloading.
      if (process.env.AW_UPDATER_NO_DOWNLOAD === "1") autoUpdater.autoDownload = false;
      autoUpdater.on("update-downloaded", (info) => {
        updateDownloaded = info.version;
        record("downloaded", `update ${info.version} downloaded; installs on restart`);
      });
      autoUpdater.on("error", (err) => record("error", `${err?.stack ?? err}`));
    }
    record("check", `checking from ${app.getVersion()}`);
    const r = await autoUpdater.checkForUpdatesAndNotify();
    record("result", r?.updateInfo ? `latest feed version ${r.updateInfo.version}` : "no update info");
  } catch (err) {
    record("error", `update check failed: ${(err as Error)?.stack ?? err}`);
  }
}

/** Install a downloaded update now (restarts the app). Returns false when none is pending. */
export async function installPendingUpdate(): Promise<boolean> {
  if (!updateDownloaded) return false;
  const autoUpdater = await loadAutoUpdater();
  autoUpdater.quitAndInstall(false, true);
  return true;
}
