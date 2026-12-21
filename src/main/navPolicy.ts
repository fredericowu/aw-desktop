import { APEX } from "./config";
import { appHostRe } from "./frontServer";

/** A local workspace window also allows its own loopback origin (and nothing else on 127.0.0.1). */
export function isAllowedTarget(targetUrl: string, localOrigin?: string): boolean {
  if (localOrigin) {
    try {
      if (new URL(targetUrl).origin === new URL(localOrigin).origin) return true;
    } catch {
      return false;
    }
  }
  return isAllowedHost(targetUrl);
}

function isAllowedHost(targetUrl: string): boolean {
  try {
    const host = new URL(targetUrl).hostname;
    return host === APEX || host.endsWith(`.${APEX}`);
  } catch {
    return false;
  }
}

/** Narrower than isAllowedTarget on purpose: what a workspace window may open as a
 * native pop-out window (everything else goes to the system browser).
 * Hosted: https on `workspace.<APEX>` or any subdomain of it (`host` keeps a port, as APEX may carry one).
 * Local (localOrigin set): ONLY the exact loopback origin or `<app>.app.localhost:<uiPort>`; the hosted rule does not apply. */
export function isPopoutTarget(targetUrl: string, localOrigin?: string): boolean {
  try {
    const u = new URL(targetUrl);
    if (localOrigin) {
      const o = new URL(localOrigin);
      if (u.origin === o.origin) return true;
      return u.protocol === "http:" && appHostRe(Number(o.port)).test(u.host);
    }
    if (u.protocol !== "https:") return false;
    return u.host === `workspace.${APEX}` || u.host.endsWith(`.workspace.${APEX}`);
  } catch {
    return false;
  }
}

/** Pop-out children may navigate wherever they could have been opened, plus what the shell itself may reach. */
export function isChildNavAllowed(targetUrl: string, localOrigin?: string): boolean {
  return isAllowedTarget(targetUrl, localOrigin) || isPopoutTarget(targetUrl, localOrigin);
}
