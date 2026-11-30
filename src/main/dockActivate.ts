/** What a macOS Dock click (app "activate") should do, given which windows are alive.
 * Pure so it is testable without Electron: `openWorkspace()` hides (not closes) the
 * picker window, so a window count of 0 is not a usable "nothing on screen" signal. */
export type ActivateAction = "show-shell" | "show-auth" | "show-auth-as-picker" | "bootstrap";

export function decideActivate(opts: {
  shellAlive: boolean;
  authAlive: boolean;
  stage: string;
  /** A workspace open is in flight; keep the loading screen rather than resetting to the picker. */
  openPending?: boolean;
}): ActivateAction {
  if (opts.shellAlive) return "show-shell";
  if (opts.authAlive) {
    if (opts.openPending) return "show-auth";
    // A hidden picker is left in "loading-workspace"; reveal it as the picker, not a stuck spinner.
    return opts.stage === "loading-workspace" ? "show-auth-as-picker" : "show-auth";
  }
  return "bootstrap";
}
