// Recovery banner (VM-5 rework): while a local workspace is open, supervisor status must be visible
// INSIDE the workspace window, not only in the hidden picker. No electron imports: the view and the
// retry action are injected, so the state machine is unit-testable.
import { ENGINE_PREFLIGHT_COPY, SUPERVISOR_COPY } from "../shared/errorCopy";
import type { SupervisedStatus } from "./supervisorCore";

export type BannerState =
  | { kind: "hidden" }
  | { kind: "recovering"; text: string }
  | { kind: "attention"; title: string; text: string; canRetry: boolean }
  /** Low storage in the open workspace (card 4265bf3b). `working` = Free up space is running (no button then). */
  | { kind: "low_space"; text: string; working: boolean };

export const BANNER_HIDDEN: BannerState = { kind: "hidden" };

/** The banner is a floating card anchored to the BOTTOM of the window (owner report: a full-width top strip covered the
 * workspace menu and could not be got out of the way). It only ever occupies its own small rectangle. */
export const BANNER_HEIGHT = 48;
const BANNER_MAX_WIDTH = 640;
const BANNER_MARGIN = 12;

/** Pure layout of the banner card inside a window content area. Never taller than the window, never above its middle. */
export function bannerBounds(width: number, height: number): { x: number; y: number; width: number; height: number } {
  const w = Math.max(0, Math.min(BANNER_MAX_WIDTH, width - 2 * BANNER_MARGIN));
  const h = Math.min(BANNER_HEIGHT, Math.max(0, Math.floor(height / 2)));
  return { x: Math.max(0, Math.floor((width - w) / 2)), y: Math.max(0, height - h - BANNER_MARGIN), width: w, height: h };
}

export const BANNER_COPY = {
  recovering: SUPERVISOR_COPY.starting,
  attentionTitle: "Needs attention",
  attention: "We couldn't restart this workspace. Try again.",
  retry: "Retry",
  retrying: SUPERVISOR_COPY.starting,
} as const;

/** Pure mapping from supervisor status. `running` and unwatched (null) dismiss the banner. */
export function bannerFor(status: SupervisedStatus | null, retrying = false): BannerState {
  if (status === "starting" || retrying) return { kind: "recovering", text: BANNER_COPY.recovering };
  if (status === "needs_attention") return { kind: "attention", title: BANNER_COPY.attentionTitle, text: BANNER_COPY.attention, canRetry: true };
  return BANNER_HIDDEN;
}

export interface BannerView {
  render(state: BannerState): void;
}

export interface BannerDeps {
  view: BannerView;
  /** Current supervisor status of a workspace, used when a window opens mid-recovery. */
  statusOf(id: string): SupervisedStatus | null;
  /** Retry in recovery mode inside the setup slot. Resolves false when it could not run (slot busy, failed). */
  retry(id: string): Promise<boolean>;
  /** True when the workspace's free storage is below its floor. Absent = no low-space banner. */
  lowSpace?(id: string): Promise<boolean>;
  /** Free up space for one workspace (inside the setup slot). Resolves false when it could not run or failed. */
  reclaim?(id: string): Promise<boolean>;
}

/** Follows the one open local workspace; ignores every other workspace's status. */
export class RecoveryBanner {
  private openId: string | null = null;
  private retrying = false;
  private current: BannerState = BANNER_HIDDEN;
  private spaceLow = false;
  /** The last Free up space click did not run (busy or failed); the banner says so until space is back. */
  private reclaimOutcome: "none" | "failed" | "still_low" = "none";
  private freeing = false;
  /** The owner closed the low-storage notice. Stays closed until storage recovers or the window changes; supervisor states ignore it. */
  private lowDismissed = false;
  /** Storage looks are numbered in the order they START; a result older than one already applied is stale and dropped. */
  private lookSeq = 0;
  private appliedSeq = 0;

  constructor(private readonly deps: BannerDeps) {}

  state(): BannerState {
    return this.current;
  }

  private set(next: BannerState): void {
    if (next.kind === this.current.kind && JSON.stringify(next) === JSON.stringify(this.current)) return;
    this.current = next;
    this.deps.view.render(next);
  }

  /** Supervisor states win; only when the workspace is healthy does low storage show. */
  private compute(id: string, status: SupervisedStatus | null = this.deps.statusOf(id), retrying = this.retrying): BannerState {
    const sup = bannerFor(status, retrying);
    if (sup.kind !== "hidden") return sup;
    if (this.freeing) return { kind: "low_space", text: ENGINE_PREFLIGHT_COPY.bannerWorking, working: true };
    if (!this.spaceLow || this.lowDismissed) return BANNER_HIDDEN;
    return { kind: "low_space", text: this.reclaimOutcome === "failed" ? ENGINE_PREFLIGHT_COPY.reclaimFailed : this.reclaimOutcome === "still_low" ? ENGINE_PREFLIGHT_COPY.bannerStillLow : ENGINE_PREFLIGHT_COPY.banner, working: false };
  }

  /** A local workspace window opened (id) or closed (null). Syncs with the status it opens into. */
  setOpen(id: string | null): void {
    this.openId = id;
    this.retrying = false;
    this.spaceLow = false;
    this.reclaimOutcome = "none";
    this.freeing = false;
    this.lowDismissed = false;
    this.set(id ? this.compute(id) : BANNER_HIDDEN);
    if (id) void this.checkSpace();
  }

  /** Look at the open workspace's free storage. A failed look changes nothing: unknown is never "low". */
  async checkSpace(): Promise<void> {
    const id = this.openId;
    if (!id || this.freeing || !this.deps.lowSpace) return;
    const status = this.deps.statusOf(id);
    if (status === "starting" || status === "needs_attention") return;
    const seq = ++this.lookSeq;
    let low: boolean;
    try {
      low = await this.deps.lowSpace(id);
    } catch {
      return;
    }
    if (this.openId !== id || seq < this.appliedSeq) return;
    this.appliedSeq = seq;
    this.spaceLow = low;
    if (!low) {
      this.reclaimOutcome = "none";
      this.lowDismissed = false; // a later dip below the floor is news again
    }
    this.set(this.compute(id));
  }

  /** The close button on the low-storage notice. Only that notice can be closed; Retry and recovery stay put. */
  dismissLowSpace(): void {
    const id = this.openId;
    if (!id || this.current.kind !== "low_space" || this.current.working) return;
    this.lowDismissed = true;
    this.set(this.compute(id));
  }

  /** The Free up space button. Shows progress at once, then looks again: still low keeps the button available. */
  async freeSpace(): Promise<void> {
    const id = this.openId;
    if (!id || !this.spaceLow || this.freeing || !this.deps.reclaim) return;
    this.freeing = true;
    this.set(this.compute(id));
    let started = true;
    try {
      started = (await this.deps.reclaim(id)) !== false;
    } catch {
      started = false;
    }
    const seq = ++this.lookSeq;
    // Look again BEFORE leaving the working state, so the banner goes straight to hidden (or back to the button) without a flash.
    let low = true; // a failed look keeps the action available
    try {
      low = (await this.deps.lowSpace?.(id)) ?? true;
    } catch {
      low = true;
    }
    this.freeing = false;
    if (this.openId !== id) return;
    if (seq >= this.appliedSeq) {
      this.appliedSeq = seq;
      this.spaceLow = low;
    }
    this.reclaimOutcome = !this.spaceLow ? "none" : started ? "still_low" : "failed";
    this.set(this.compute(id));
  }

  /** Supervisor status change for any workspace; only the open one drives the banner. */
  onStatus(id: string, status: SupervisedStatus | null): void {
    if (id !== this.openId) return;
    if (status !== "needs_attention") this.retrying = this.retrying && status === "starting";
    this.set(this.compute(id, status));
  }

  /** The Retry button. Shows progress at once; on failure returns to "needs attention" so Retry stays available. */
  async retry(): Promise<void> {
    const id = this.openId;
    if (!id || this.current.kind !== "attention" || this.retrying) return;
    this.retrying = true;
    this.set(this.compute(id, this.deps.statusOf(id), true));
    try {
      await this.deps.retry(id);
    } catch {
      // Falls through: the status below decides what the banner shows.
    }
    if (this.openId !== id) return;
    this.retrying = false;
    this.set(this.compute(id));
  }
}

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Self-contained page for the banner view. Plain copy only; Retry goes through the banner preload. */
export function bannerHtml(state: BannerState): string {
  if (state.kind === "hidden") return "<!doctype html><html><body></body></html>";
  const button =
    state.kind === "attention" && state.canRetry
      ? `<button id="r" onclick="window.awBanner.retry()">${esc(BANNER_COPY.retry)}</button>`
      : state.kind === "low_space" && !state.working
        ? `<button id="f" onclick="window.awBanner.freeSpace()">${esc(ENGINE_PREFLIGHT_COPY.bannerAction)}</button>`
        : "";
  const dismiss = state.kind === "low_space" && !state.working ? `<button id="x" class="x" aria-label="${esc(ENGINE_PREFLIGHT_COPY.bannerDismiss)}" title="${esc(ENGINE_PREFLIGHT_COPY.bannerDismiss)}" onclick="window.awBanner.dismiss()">&times;</button>` : "";
  const busy = state.kind === "recovering" || (state.kind === "low_space" && state.working);
  const spinner = busy ? `<span class="spin" role="progressbar" aria-label="${esc(state.text)}"></span>` : "";
  const heading = state.kind === "attention" ? `<b>${esc(state.title)}</b> ` : "";
  const bg = state.kind === "attention" ? "#7a2e0e" : state.kind === "low_space" ? "#6b4a00" : "#1f3a5f";
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"><style>html,body{margin:0;height:100%;font:13px -apple-system,system-ui,sans-serif;color:#fff;background:transparent}body{box-sizing:border-box;display:flex;align-items:center;justify-content:center;gap:12px;padding:0 12px;border-radius:10px;background:${bg};box-shadow:inset 0 0 0 1px rgba(255,255,255,.25)}.x{border:0;padding:0 4px;font-size:18px;line-height:1}.spin{width:14px;height:14px;border:2px solid rgba(255,255,255,.35);border-top-color:#fff;border-radius:50%;animation:s 0.9s linear infinite}@keyframes s{to{transform:rotate(360deg)}}b{font-weight:600}button{font:inherit;padding:3px 12px;border-radius:6px;border:1px solid #fff;background:transparent;color:#fff;cursor:pointer}</style></head><body>${spinner}<span role="status">${heading}${esc(state.text)}</span>${button}${dismiss}</body></html>`;
}
