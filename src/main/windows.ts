import { BrowserWindow, shell, type WebContents } from "electron";
import { join } from "node:path";
import { is } from "./env";
import { isAllowedTarget, isChildNavAllowed, isPopoutTarget } from "./navPolicy";

const RENDERER_DEV_URL = process.env["ELECTRON_RENDERER_URL"];

/** The native (local) auth window — splash, login/signup, workspace
 * picker. Preload is scoped to THIS window only; it is never attached to
 * the shell window below (hardening default #9 on the Architect card). */
export function createAuthWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 480,
    height: 720,
    resizable: false,
    title: "AW Desktop",
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // The picker's runtime-install guidance links out (Docker Desktop /
  // Podman downloads): always the system browser, never a second window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });

  if (is.dev && RENDERER_DEV_URL) {
    win.loadURL(RENDERER_DEV_URL);
  } else {
    win.loadFile(join(__dirname, "../renderer/index.html"));
  }

  return win;
}

/** Hardening for every native pop-out: same as the shell (no preload, no node, sandboxed, no webview), no `parent`. */
const POPOUT_WEB_PREFERENCES = {
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webviewTag: false,
} as const;

/** The main shell window — a plain Chromium BrowserWindow loading the
 * hosted workspace UI UNMODIFIED. No preload, no nodeIntegration, no
 * webview tag: this frame renders remote content and must carry none of
 * this app's own privilege (hardening default #9). `will-navigate` is
 * allowlisted to the apex. `window.open` to a workspace-owned URL
 * (isPopoutTarget) becomes a hardened native window in the same session,
 * owned by this shell and closed with it; everything else goes to the
 * system browser. `onPopout` lets the caller watch each child too. */
export function createShellWindow(url: string, localOrigin?: string, onPopout?: (child: BrowserWindow) => void): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    title: "AW Desktop",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
    },
  });

  // child -> the window name / URL it was opened with (dedupe keys).
  const popouts = new Map<BrowserWindow, { name: string; url: string }>();

  const guardNavigation = (wc: WebContents, allowed: (u: string, o?: string) => boolean) => {
    wc.on("will-navigate", (event, targetUrl) => {
      if (!allowed(targetUrl, localOrigin)) {
        event.preventDefault();
        shell.openExternal(targetUrl);
      }
    });
  };

  const focusExisting = (child: BrowserWindow, targetUrl: string, navigate: boolean) => {
    if (child.isDestroyed()) return;
    if (navigate && child.webContents.getURL() !== targetUrl) child.loadURL(targetUrl);
    if (child.isMinimized()) child.restore();
    child.focus();
  };

  const openHandler = ({ url: targetUrl, frameName }: { url: string; frameName: string }) => {
    if (!isPopoutTarget(targetUrl, localOrigin)) {
      shell.openExternal(targetUrl);
      return { action: "deny" as const };
    }
    const named = frameName !== "" && frameName !== "_blank";
    for (const [child, meta] of popouts) {
      if (child.isDestroyed()) continue;
      // A named window is reused (new URL loaded into it); an unnamed one only if it is the same URL.
      if (named ? meta.name === frameName : meta.name === "" && meta.url === targetUrl) {
        focusExisting(child, targetUrl, named);
        return { action: "deny" as const };
      }
    }
    pendingMeta = { name: named ? frameName : "", url: targetUrl };
    return {
      action: "allow" as const,
      overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: { ...POPOUT_WEB_PREFERENCES } },
    };
  };
  // Handed from the handler to did-create-window (same tick, same webContents).
  let pendingMeta: { name: string; url: string } = { name: "", url: "" };

  const adopt = (wc: WebContents, allowed: (u: string, o?: string) => boolean) => {
    guardNavigation(wc, allowed);
    wc.setWindowOpenHandler(openHandler);
    wc.on("did-create-window", (child) => {
      popouts.set(child, pendingMeta);
      child.on("closed", () => popouts.delete(child));
      adopt(child.webContents, isChildNavAllowed);
      onPopout?.(child);
    });
  };
  adopt(win.webContents, isAllowedTarget);

  win.on("closed", () => {
    for (const child of [...popouts.keys()]) if (!child.isDestroyed()) child.close();
    popouts.clear();
  });

  win.loadURL(url);
  return win;
}
