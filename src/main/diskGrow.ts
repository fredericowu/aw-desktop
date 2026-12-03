import { GrowDiskError, MAX_DISK_GIB } from "./localRuntime";

/** Sizes the picker offers; only those above the current disk and within host space are returned. */
export const DISK_SIZE_CHOICES_GIB = [80, 120, 160, 240, 320, 480, 640] as const;

/** Shown in Settings when the platform cannot grow the disk. */
export const GROW_UNSUPPORTED_REASON = "The disk size is not enforced on Windows, so there is nothing to grow here. The workspace can use the free space on this computer.";

export type DiskGrowPhase = "checking" | "stopping" | "resizing" | "starting";

export interface DiskGrowStatus {
  state: "idle" | "running" | "done" | "failed";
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
}

/** The runtime and app pieces the grower drives; the real ones are wired in index.ts. */
export interface DiskGrowDeps {
  plan(id: string, gib: number): Promise<{ currentGiB: number; hostFreeBytes: number }>;
  /** Stop, resize, verify. */
  grow(id: string, gib: number): Promise<{ previousGiB: number; newGiB: number }>;
  /** Start the workspace again. Runs after a failure too, so no outcome leaves the workspace down. */
  restart(id: string): Promise<boolean>;
  /** Read the current size and host free space without a target (for the picker). */
  read(id: string): Promise<{ currentGiB: number | null; hostFreeBytes: number | null }>;
  /** Whether this platform can resize the disk at all. Absent = supported. */
  supported?(): boolean;
  /** Claim and release the app-wide setup slot; claim false = another operation runs. */
  claim(): boolean;
  release(): void;
  /** Registers the whole background run as the in-flight runtime operation, so app quit waits for it (and never stops the VM under it). */
  track<T>(work: () => Promise<T>): Promise<T>;
}

const msg = (e: unknown): string => (e instanceof GrowDiskError ? e.message : "The disk could not be grown. The workspace will be started again.");

export class DiskGrower {
  /** Per workspace: the setup slot is app-wide, but a status and its message belong to the workspace that asked. */
  private readonly statuses = new Map<string, DiskGrowStatus>();
  constructor(private readonly deps: DiskGrowDeps, private readonly reserveBytes: number) {}

  current(id: string): DiskGrowStatus {
    return this.statuses.get(id) ?? { state: "idle" };
  }

  async options(id: string): Promise<DiskGrowOptions> {
    if (this.deps.supported && !this.deps.supported()) {
      const { currentGiB, hostFreeBytes } = await this.deps.read(id);
      return { current_gib: currentGiB, host_free_bytes: hostFreeBytes, options_gib: [], max_gib: MAX_DISK_GIB, grow_supported: false, grow_unsupported_reason: GROW_UNSUPPORTED_REASON };
    }
    const { currentGiB, hostFreeBytes } = await this.deps.read(id);
    const options =
      currentGiB === null || hostFreeBytes === null
        ? []
        : DISK_SIZE_CHOICES_GIB.filter((g) => g > currentGiB && g <= MAX_DISK_GIB && hostFreeBytes >= (g - currentGiB) * 1024 ** 3 + this.reserveBytes);
    return { current_gib: currentGiB, host_free_bytes: hostFreeBytes, options_gib: [...options], max_gib: MAX_DISK_GIB, grow_supported: true };
  }

  /**
   * Validate, claim the slot, and run the grow in the background. Resolves with the HTTP answer: 202 once the grow is
   * running, 409 when another operation holds the slot, 400 for a refusal. Nothing is stopped before the checks pass.
   */
  async start(id: string, gib: number): Promise<{ status: number; body: Record<string, unknown> }> {
    if (!this.deps.claim()) return { status: 409, body: { error: "busy", message: "Another operation is in progress. Try again when it finishes." } };
    let handedOff = false;
    try {
      const plan = await this.deps.plan(id, gib);
      this.set(id, { state: "running", phase: "checking", target_gib: gib, previous_gib: plan.currentGiB });
      handedOff = true;
      void this.deps.track(() => this.run(id, gib, plan.currentGiB)).catch(() => undefined);
      return { status: 202, body: { ok: true, target_gib: gib, previous_gib: plan.currentGiB } };
    } catch (err) {
      const code = err instanceof GrowDiskError ? err.code : "check_failed";
      return { status: 400, body: { ok: false, error: code, message: err instanceof GrowDiskError ? err.message : "The disk size could not be checked, so nothing was changed." } };
    } finally {
      if (!handedOff) this.deps.release();
    }
  }

  private set(id: string, s: DiskGrowStatus): void {
    this.statuses.set(id, s);
  }

  private async run(id: string, gib: number, previous: number): Promise<void> {
    let failure: unknown = null;
    try {
      this.set(id, { state: "running", phase: "stopping", target_gib: gib, previous_gib: previous });
      await this.deps.grow(id, gib);
    } catch (err) {
      failure = err;
    }
    let restarted = false;
    try {
      this.set(id, { state: "running", phase: "starting", target_gib: gib, previous_gib: previous });
      restarted = await this.deps.restart(id);
    } catch {
      restarted = false;
    }
    try {
      if (failure) {
        const code = failure instanceof GrowDiskError ? failure.code : "grow_failed";
        const tail = restarted ? "" : " The workspace did not start again: use Retry in the banner.";
        this.set(id, { state: "failed", target_gib: gib, previous_gib: previous, code, message: msg(failure) + tail });
      } else if (!restarted) {
        this.set(id, { state: "failed", target_gib: gib, previous_gib: previous, code: "restart_failed", message: `The disk is now ${gib} GiB, but the workspace did not start again. Use Retry in the banner.` });
      } else {
        this.set(id, { state: "done", target_gib: gib, previous_gib: previous, message: `The disk is now ${gib} GiB.` });
      }
    } finally {
      this.deps.release();
    }
  }
}
