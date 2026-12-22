import { GrowDiskError, MAX_DISK_GIB } from "./localRuntime";

/** Sizes the picker offers; only those above the current disk and within host space are returned. */
export const DISK_SIZE_CHOICES_GIB = [80, 120, 160, 240, 320, 480, 640] as const;

/** Shown in Settings when the platform cannot grow the disk. */
export const GROW_UNSUPPORTED_REASON = "The disk size is not enforced on Windows, so there is nothing to grow here. The workspace can use the free space on this computer.";

/** Shown in Settings when the platform cannot shrink the disk. */
export const SHRINK_UNSUPPORTED_REASON_PLATFORM = "The disk size is not enforced on Windows, so there is nothing to shrink here. The workspace uses only the space it needs on this computer.";
/** Shown when this build of the app has no shrink. */
export const SHRINK_UNSUPPORTED_REASON_BUILD = "Shrinking the disk is not available in this version of AW Desktop.";

export { minDiskGiB } from "./localRuntime";

export interface PreviousDiskInfo {
  size_gib: number | null;
  /** What the kept disk occupies on this computer, null when unknown. */
  bytes_on_host: number | null;
}

export interface ShrinkState {
  supported: boolean;
  /** A plain sentence for the user when not supported. */
  reason?: string;
  /** Plain sentences naming what blocks a shrink right now (named volumes, a kept disk, ...). */
  blockers: string[];
  previous: PreviousDiskInfo | null;
}

export type DiskGrowPhase = "checking" | "stopping" | "resizing" | "building" | "starting";
export type DiskOperation = "grow" | "shrink" | "restore" | "delete";

export interface DiskGrowStatus {
  state: "idle" | "running" | "done" | "failed";
  operation?: DiskOperation;
  phase?: DiskGrowPhase;
  target_gib?: number;
  previous_gib?: number;
  message?: string;
  code?: string;
}

export interface DiskGrowOptions {
  current_gib: number | null;
  host_free_bytes: number | null;
  /** Sizes above current_gib that the host can hold. Empty when none fits. */
  options_gib: number[];
  max_gib: number;
  /** false where the platform cannot enforce a disk size (Windows/WSL): the UI hides Grow and shows the reason. */
  grow_supported: boolean;
  grow_unsupported_reason?: string;
  /** Space in use inside the machine, null when the engine did not answer. */
  used_bytes: number | null;
  /** Size of the filesystem inside the machine (what the workspace can really use), null when the engine did not answer. */
  fs_bytes: number | null;
  /** Smallest size a shrink may target, null when unknown. */
  min_gib: number | null;
  shrink_supported: boolean;
  shrink_unsupported_reason?: string;
  shrink_blockers: string[];
  /** The disk a shrink kept, null when none. */
  previous_disk: PreviousDiskInfo | null;
}

/** The runtime and app pieces the grower drives; the real ones are wired in index.ts. */
export interface DiskGrowDeps {
  plan(id: string, gib: number): Promise<{ currentGiB: number; hostFreeBytes: number }>;
  /** Stop, resize, verify. */
  grow(id: string, gib: number): Promise<{ previousGiB: number; newGiB: number }>;
  /** Start the workspace again. Runs after a failure too, so no outcome leaves the workspace down. */
  restart(id: string): Promise<boolean>;
  /** Read the current size and host free space without a target (for the picker). */
  read(id: string, light?: boolean): Promise<{ currentGiB: number | null; hostFreeBytes: number | null; usedBytes?: number | null; fsBytes?: number | null; minGiB?: number | null }>;
  /** Shrink availability and the kept disk. Absent = this build has no shrink. */
  shrinkState?(id: string): Promise<ShrinkState>;
  /** Shrink by rebuilding the machine. Absent = this build has no shrink (a smaller size is refused). */
  shrink?: {
    plan(id: string, gib: number): Promise<{ currentGiB: number }>;
    /** Check, save images, rebuild the machine at the new size. Rolls itself back on failure. */
    run(id: string, gib: number): Promise<unknown>;
    /** Put the old machine back after a good run whose workspace did not start. */
    rollback(id: string): Promise<void>;
    /** The workspace is healthy on the new machine: keep the old disk as the previous one. */
    commit(id: string): void | Promise<void>;
  };
  /** The disk a shrink kept. Absent = none supported. */
  previous?: {
    exists(id: string): boolean;
    restore(id: string): Promise<unknown>;
    delete(id: string): void | Promise<void>;
  };
  /** Whether this platform can resize the disk at all. Absent = supported. */
  supported?(): boolean;
  /** Claim and release the app-wide setup slot; claim false = another operation runs. */
  claim(): boolean;
  release(): void;
  /** Registers the whole background run as the in-flight runtime operation, so app quit waits for it (and never stops the VM under it). */
  track<T>(work: () => Promise<T>): Promise<T>;
}

const msg = (e: unknown, fallback: string): string => (e instanceof GrowDiskError ? e.message : fallback);
const FALLBACK: Record<DiskOperation, string> = {
  grow: "The disk could not be grown. The workspace will be started again.",
  shrink: "The disk could not be shrunk. The workspace will be started again.",
  restore: "The previous disk could not be restored. The workspace will be started again.",
  delete: "The previous disk could not be deleted.",
};
const busy = { status: 409, body: { error: "busy", message: "Another operation is in progress. Try again when it finishes." } };

export class DiskGrower {
  /** Per workspace: the setup slot is app-wide, but a status and its message belong to the workspace that asked. */
  private readonly statuses = new Map<string, DiskGrowStatus>();
  constructor(private readonly deps: DiskGrowDeps, private readonly reserveBytes: number) {}

  current(id: string): DiskGrowStatus {
    return this.statuses.get(id) ?? { state: "idle" };
  }

  async options(id: string): Promise<DiskGrowOptions> {
    const read = await this.deps.read(id, this.current(id).state === "running");
    const { currentGiB, hostFreeBytes } = read;
    const facts = { used_bytes: read.usedBytes ?? null, fs_bytes: read.fsBytes ?? null, min_gib: read.minGiB ?? null };
    if (this.deps.supported && !this.deps.supported()) {
      return {
        current_gib: currentGiB, host_free_bytes: hostFreeBytes, options_gib: [], max_gib: MAX_DISK_GIB, grow_supported: false, grow_unsupported_reason: GROW_UNSUPPORTED_REASON,
        ...facts, shrink_supported: false, shrink_unsupported_reason: SHRINK_UNSUPPORTED_REASON_PLATFORM, shrink_blockers: [], previous_disk: null,
      };
    }
    const options =
      currentGiB === null || hostFreeBytes === null
        ? []
        : DISK_SIZE_CHOICES_GIB.filter((g) => g > currentGiB && g <= MAX_DISK_GIB && hostFreeBytes >= (g - currentGiB) * 1024 ** 3 + this.reserveBytes);
    let shrink: ShrinkState = { supported: false, reason: SHRINK_UNSUPPORTED_REASON_BUILD, blockers: [], previous: null };
    // While an operation runs the machine is down: report what is known without asking it.
    if (this.deps.shrinkState && this.current(id).state !== "running") {
      try {
        shrink = await this.deps.shrinkState(id);
      } catch {
        shrink = { supported: false, reason: "Shrinking could not be checked right now.", blockers: [], previous: null };
      }
    }
    return {
      current_gib: currentGiB, host_free_bytes: hostFreeBytes, options_gib: [...options], max_gib: MAX_DISK_GIB, grow_supported: true,
      ...facts, shrink_supported: shrink.supported, ...(shrink.supported || !shrink.reason ? {} : { shrink_unsupported_reason: shrink.reason }),
      shrink_blockers: shrink.blockers, previous_disk: shrink.previous,
    };
  }

  /**
   * Validate, claim the slot, and run the resize in the background. Resolves with the HTTP answer: 202 once it is
   * running, 409 when another operation holds the slot, 400 for a refusal. A size below the current one is a shrink and
   * needs `confirmShrink`. Nothing is stopped before the checks pass.
   */
  async start(id: string, gib: number, opts: { confirmShrink?: boolean } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
    if (!this.deps.claim()) return busy;
    let handedOff = false;
    try {
      const { currentGiB } = await this.deps.read(id, true);
      const shrinking = currentGiB !== null && gib < currentGiB;
      if (shrinking && opts.confirmShrink !== true) {
        return { status: 400, body: { ok: false, error: "shrink_confirm_required", message: "Shrinking needs a separate confirmation: it rebuilds the machine and takes 5 to 15 minutes." } };
      }
      if (shrinking && !this.deps.shrink) {
        return { status: 400, body: { ok: false, error: "unsupported", message: SHRINK_UNSUPPORTED_REASON_BUILD } };
      }
      const plan = shrinking ? await this.deps.shrink!.plan(id, gib) : await this.deps.plan(id, gib);
      const operation: DiskOperation = shrinking ? "shrink" : "grow";
      this.set(id, { state: "running", operation, phase: "checking", target_gib: gib, previous_gib: plan.currentGiB });
      handedOff = true;
      void this.deps.track(() => (shrinking ? this.runShrink(id, gib, plan.currentGiB) : this.run(id, gib, plan.currentGiB))).catch(() => undefined);
      return { status: 202, body: { ok: true, operation, target_gib: gib, previous_gib: plan.currentGiB } };
    } catch (err) {
      const code = err instanceof GrowDiskError ? err.code : "check_failed";
      return { status: 400, body: { ok: false, error: code, message: err instanceof GrowDiskError ? err.message : "The disk size could not be checked, so nothing was changed." } };
    } finally {
      if (!handedOff) this.deps.release();
    }
  }

  /** Restore or delete the disk a shrink kept. Same slot, background run and restart as a resize. */
  async startPrevious(id: string, action: "restore" | "delete"): Promise<{ status: number; body: Record<string, unknown> }> {
    if (!this.deps.previous) return { status: 400, body: { ok: false, error: "unsupported", message: SHRINK_UNSUPPORTED_REASON_BUILD } };
    if (!this.deps.claim()) return busy;
    let handedOff = false;
    try {
      if (!this.deps.previous.exists(id)) return { status: 400, body: { ok: false, error: "previous_missing", message: "There is no previous disk." } };
      this.set(id, { state: "running", operation: action, phase: "checking" });
      handedOff = true;
      void this.deps.track(() => this.runPrevious(id, action)).catch(() => undefined);
      return { status: 202, body: { ok: true, operation: action } };
    } catch {
      return { status: 400, body: { ok: false, error: "check_failed", message: "The previous disk could not be checked, so nothing was changed." } };
    } finally {
      if (!handedOff) this.deps.release();
    }
  }

  private set(id: string, s: DiskGrowStatus): void {
    this.statuses.set(id, s);
  }

  private async restartQuietly(id: string): Promise<boolean> {
    try {
      return await this.deps.restart(id);
    } catch {
      return false;
    }
  }

  private async run(id: string, gib: number, previous: number): Promise<void> {
    let failure: unknown = null;
    try {
      this.set(id, { state: "running", operation: "grow", phase: "stopping", target_gib: gib, previous_gib: previous });
      await this.deps.grow(id, gib);
    } catch (err) {
      failure = err;
    }
    let restarted = false;
    try {
      this.set(id, { state: "running", operation: "grow", phase: "starting", target_gib: gib, previous_gib: previous });
      restarted = await this.deps.restart(id);
    } catch {
      restarted = false;
    }
    try {
      if (failure) {
        const code = failure instanceof GrowDiskError ? failure.code : "grow_failed";
        const tail = restarted ? "" : " The workspace did not start again: use Retry in the banner.";
        this.set(id, { state: "failed", operation: "grow", target_gib: gib, previous_gib: previous, code, message: msg(failure, FALLBACK.grow) + tail });
      } else if (!restarted) {
        this.set(id, { state: "failed", operation: "grow", target_gib: gib, previous_gib: previous, code: "restart_failed", message: `The disk is now ${gib} GiB, but the workspace did not start again. Use Retry in the banner.` });
      } else {
        this.set(id, { state: "done", operation: "grow", target_gib: gib, previous_gib: previous, message: `The disk is now ${gib} GiB.` });
      }
    } finally {
      this.deps.release();
    }
  }

  private async runShrink(id: string, gib: number, previous: number): Promise<void> {
    const shrink = this.deps.shrink!;
    const base = { operation: "shrink" as const, target_gib: gib, previous_gib: previous };
    let failure: unknown = null;
    try {
      this.set(id, { state: "running", phase: "building", ...base });
      await shrink.run(id, gib); // rolls itself back when it throws
    } catch (err) {
      failure = err;
    }
    this.set(id, { state: "running", phase: "starting", ...base });
    let restarted = await this.restartQuietly(id);
    let commitFailed = false;
    if (!failure && restarted) {
      try {
        await shrink.commit(id);
      } catch {
        commitFailed = true;
      }
    } else if (!failure) {
      // The smaller machine is up but the workspace did not come healthy on it: back to the old machine, then start that.
      try {
        await shrink.rollback(id);
        failure = new GrowDiskError("shrink_failed", "The workspace did not start on the smaller disk. The previous disk is back.");
      } catch (err) {
        failure = err;
      }
      restarted = await this.restartQuietly(id);
    }
    try {
      if (failure) {
        const code = failure instanceof GrowDiskError ? failure.code : "shrink_failed";
        const tail = restarted ? "" : " The workspace did not start again: use Retry in the banner.";
        this.set(id, { state: "failed", ...base, code, message: msg(failure, FALLBACK.shrink) + tail });
      } else if (commitFailed) {
        this.set(id, { state: "failed", ...base, code: "commit_failed", message: `The disk is now ${gib} GiB, but the change could not be finalised. Restart AW Desktop; it may go back to the previous disk.` });
      } else {
        this.set(id, { state: "done", ...base, message: `The disk is now ${gib} GiB. The previous disk is kept until you delete it.` });
      }
    } finally {
      this.deps.release();
    }
  }

  private async runPrevious(id: string, action: "restore" | "delete"): Promise<void> {
    const prev = this.deps.previous!;
    const base = { operation: action };
    let failure: unknown = null;
    try {
      this.set(id, { state: "running", phase: action === "restore" ? "stopping" : "checking", ...base });
      if (action === "restore") await prev.restore(id);
      else await prev.delete(id);
    } catch (err) {
      failure = err;
    }
    let restarted = true; // Deleting the kept disk never touches the running machine, so only a restore restarts.
    if (action === "restore") {
      this.set(id, { state: "running", phase: "starting", ...base });
      restarted = await this.restartQuietly(id);
    }
    try {
      if (failure) {
        const code = failure instanceof GrowDiskError ? failure.code : `${action}_failed`;
        const tail = restarted ? "" : " The workspace did not start again: use Retry in the banner.";
        this.set(id, { state: "failed", ...base, code, message: msg(failure, FALLBACK[action]) + tail });
      } else if (!restarted) {
        this.set(id, { state: "failed", ...base, code: "restart_failed", message: "The workspace did not start again. Use Retry in the banner." });
      } else {
        this.set(id, { state: "done", ...base, message: action === "restore" ? "The workspace is back on the previous disk." : "The previous disk was deleted." });
      }
    } finally {
      this.deps.release();
    }
  }
}
