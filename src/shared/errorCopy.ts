/**
 * The single source of user-facing failure copy (ADR 0001, decision 4).
 * Plain language only: no engine, VM, container or image wording reaches the user.
 * Shared by the silent preflight (main) and the error classifier (main), rendered by the renderer.
 */
import type { EnginePreflightAction, EnginePreflightCode, PreflightCode } from "./preflight";

export type FailureCode = PreflightCode | "download_failed" | "start_failed" | "engine_unresponsive" | "storage_unavailable";

/** Whose hardware the copy talks about. Mac copy is unchanged; Windows says "PC". */
export type Host = "mac" | "pc";
export const hostForPlatform = (platform: string): Host => (platform === "win32" ? "pc" : "mac");

/** Detail that is safe to show: the code's plain copy only. Raw stderr goes to the diagnostics log. */
export const FAILURE_COPY: Record<Exclude<FailureCode, "low_disk">, string> = {
  virtualization_unavailable: "This Mac can't run local workspaces.",
  low_memory: "Not enough memory to start a local workspace.",
  engine_missing: "AW Desktop is incomplete. Reinstall it and try again.",
  path_too_long: "This Mac's account name is too long to run local workspaces.",
  // Windows only. PO decision 3: the official feature name is allowed here (and only in prerequisite/recovery copy),
  // because the user has to find it in Windows. Administrator access and a restart are named where they are needed.
  wsl_missing: "Windows Subsystem for Linux (WSL) is not set up on this PC. It needs a one-time setup with administrator access and a restart.",
  ssh_missing: "The Windows OpenSSH Client is not installed. Add it under Settings, Apps, Optional features, then try again.",
  wsl_unresponsive: "Windows Subsystem for Linux (WSL) is not responding. Restart your PC, then try again.",
  engine_unresponsive: "The workspace did not respond in time. If this keeps happening, restart your PC and try again.",
  storage_unavailable: "The drive that holds this workspace's data is not connected. Connect it and try again. Nothing was created on this computer.",
  download_failed: "Couldn't download the workspace. Check your connection and try again.",
  start_failed: "The workspace couldn't start. Retry, or copy details for support.",
};

/** `gb` is the amount to free when known (preflight knows it; a classified failure does not). */
export function lowDiskCopy(gb?: number): string {
  return gb && gb > 0 ? `Not enough free disk space. Free up ${gb} GB and try again.` : "Not enough free disk space. Free up some space and try again.";
}

/** Setup steps for a missing prerequisite (Windows). */
export const WSL_SETUP_STEPS = [
  "Open the Start menu, search for Command Prompt, right-click it and choose Run as administrator.",
  "Run: wsl --install --no-distribution",
  "Restart your PC, then open AW Desktop and choose Check again.",
] as const;

export function failureCopy(code: FailureCode, gb?: number, host: Host = "mac"): string {
  if (code === "low_disk") return lowDiskCopy(gb);
  const text = FAILURE_COPY[code];
  return host === "pc" ? text.replace(/This Mac's account name/, "Your account name").replace(/This Mac/, "This PC") : text;
}

/** Progress copy: the six internal step ids collapse to two phases (ADR 0001). */
export const PHASE_LABEL = { preparing: "Preparing your workspace", starting: "Starting workspace" } as const;

/** Supervisor status copy (ADR 0001): same plain-language rule as the failure copy above. */
export const SUPERVISOR_COPY = {
  starting: "Starting workspace...",
  needs_attention: "This workspace needs attention. Retry, or copy details for support.",
} as const;

/** Upgrade copy (same plain-language rule): never engine, image or container wording. */
export const UPGRADE_COPY = {
  title: "Upgrade workspace",
  confirm: "This updates the workspace to the version bundled with this app. Your data and installed apps are kept. The workspace is unavailable for a few minutes, and if anything goes wrong it is restored to how it is now.",
  progress: "Upgrading your workspace",
  failedRestored: "The upgrade didn't complete. Your workspace was restored and works as before. Retry, or copy details for support.",
  failedAttention: "The upgrade didn't complete and the workspace needs attention. Retry to finish restoring it, or copy details for support.",
} as const;

/** Install preflight and storage recovery copy (card 4265bf3b): same plain-language rule, no engine, image or container wording. */
export const ENGINE_PREFLIGHT_COPY = {
  engine_unreachable: "The workspace is not responding, so apps can't be installed right now.",
  engine_pull_failed: "Couldn't reach the download service. Check your internet connection, then try again.",
  actions: {
    free_up_space: "Free up space",
    restart_app: "Restart AW Desktop, then try again.",
    check_connection: "Try again",
  } satisfies Record<EnginePreflightAction, string>,
  banner: "This workspace is running low on storage.",
  bannerAction: "Free up space",
  bannerDismiss: "Dismiss",
  bannerWorking: "Freeing up space...",
  reclaimFailed: "Couldn't free up space. Try again, or copy details for support.",
  reclaimUnverified: "Free up space ran, but the result could not be checked. Try again to see how much storage is left.",
  bannerStillLow: "This workspace is still low on storage after freeing up space.",
} as const;

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const down = (bytes: number, unit: number, dec: number): number => Math.floor(Math.max(0, bytes) / (unit / 10 ** dec)) / 10 ** dec;
const up = (bytes: number, unit: number, dec: number): number => Math.ceil(Math.max(0, bytes) / (unit / 10 ** dec)) / 10 ** dec;

/** Free and required figures for one sentence. Uses the coarsest precision (whole, 1 or 2 decimals of GB, then MB) at
 * which the two still differ when rounded to nearest: free rounds DOWN and required rounds UP, so a blocked pair never renders equal.
 * `shortfall` is rounded up at the same precision. */
export function formatStoragePair(freeBytes: number, requiredBytes: number): { free: string; required: string; shortfall: string } {
  const short = Math.max(0, requiredBytes - freeBytes);
  for (const dec of [0, 1, 2]) {
    // Move to a finer precision until the NEAREST roundings differ, so "43 GB and 44 GB" is never shown for 43.92 and 44.
    const nearest = (b: number) => Math.round(b / (GIB / 10 ** dec));
    if (nearest(freeBytes) !== nearest(requiredBytes) || requiredBytes <= freeBytes) {
      return { free: `${down(freeBytes, GIB, dec).toFixed(dec)} GB`, required: `${up(requiredBytes, GIB, dec).toFixed(dec)} GB`, shortfall: `${up(short, GIB, dec).toFixed(dec)} GB` };
    }
  }
  const f = down(freeBytes, MIB, 0);
  const r = up(requiredBytes, MIB, 0);
  return { free: `${f} MB`, required: `${r} MB`, shortfall: `${Math.max(1, up(short, MIB, 0))} MB` };
}

/** `freeBytes` and `floorBytes` are the measured free storage and the required minimum. */
export function lowSpaceCopy(freeBytes: number, floorBytes: number): string {
  const p = formatStoragePair(freeBytes, floorBytes);
  return `This workspace has ${p.free} of storage left and apps need at least ${p.required} to install safely (about ${p.shortfall} more). Free up space, then try again.`;
}

/** Message after Free up space, from the measured change in free storage. `shortfallBytes` > 0 means still below the floor.
 * Never claims success on a zero (or sub-megabyte) change. */
export function reclaimedCopy(freedBytes: number, shortfallBytes = 0): string {
  const freed =
    freedBytes >= GIB ? `Freed up ${down(freedBytes, GIB, 1).toFixed(1)} GB.`
    : freedBytes >= MIB ? `Freed up ${down(freedBytes, MIB, 0)} MB.`
    : "Nothing more could be freed.";
  if (shortfallBytes <= 0) return freed;
  const short = formatStoragePair(0, shortfallBytes).required;
  return `${freed} Apps still need about ${short} more free storage to install.`;
}

export function enginePreflightMessage(code: EnginePreflightCode, freeBytes = 0, floorBytes = 0): string {
  return code === "engine_low_space" ? lowSpaceCopy(freeBytes, floorBytes) : ENGINE_PREFLIGHT_COPY[code];
}
