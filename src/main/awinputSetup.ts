import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { PermissionsSnapshot } from "../shared/permissions";

/** The guided permissions step is offered once per install. "Not now" counts: the user can always use
 * Settings > AW Desktop > Permissions later, so we never nag. */
export function setupSeen(file: string): boolean {
  try {
    return existsSync(file) && (JSON.parse(readFileSync(file, "utf8")) as { seen?: unknown }).seen === true;
  } catch {
    return false;
  }
}

export function markSetupSeen(file: string): void {
  writeFileSync(file, JSON.stringify({ seen: true }), { mode: 0o600 });
}

/** Show the step only for a packaged build whose helper answered, with something still not granted. */
export function setupNeeded(snapshot: PermissionsSnapshot, opts: { packaged: boolean; seen: boolean }): boolean {
  if (!opts.packaged || opts.seen || !snapshot.supported || snapshot.reason) return false;
  return snapshot.rows.some((r) => r.status !== "granted");
}
