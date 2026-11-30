import { WebContentsView, type BrowserWindow } from "electron";
import { join } from "node:path";
import { bannerBounds, bannerHtml, type BannerState, type BannerView } from "./recoveryBanner";

/** Non-blocking card floating at the bottom of the workspace window, clear of the workspace menu. Hidden = removed, so it never covers the UI. */
export function createBannerView(win: BrowserWindow): BannerView & { dispose(): void; webContentsId(): number } {
  const view = new WebContentsView({
    webPreferences: { preload: join(__dirname, "../preload/banner.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  view.setBackgroundColor("#00000000");
  let attached = false;
  const layout = () => {
    const { width, height } = win.getContentBounds();
    view.setBounds(bannerBounds(width, height));
  };
  win.on("resize", layout);
  return {
    webContentsId: () => view.webContents.id,
    render(state: BannerState) {
      if (win.isDestroyed()) return;
      if (state.kind === "hidden") {
        if (attached) win.contentView.removeChildView(view);
        attached = false;
        return;
      }
      void view.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(bannerHtml(state))}`);
      if (!attached) {
        win.contentView.addChildView(view);
        attached = true;
      }
      layout();
    },
    dispose() {
      win.off("resize", layout);
      if (attached && !win.isDestroyed()) win.contentView.removeChildView(view);
      attached = false;
      if (!view.webContents.isDestroyed()) view.webContents.close();
    },
  };
}
