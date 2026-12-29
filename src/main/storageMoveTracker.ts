// Live state of a storage move, kept in the main process so the workspace list can show it after the window is closed and
// reopened. Pure: no electron imports, time is injected. Card 4455bf3b.
import type { StorageMoveState, StorageProgress } from "../shared/types";

const WINDOW_MS = 30_000;
const MAX_SAMPLES = 400;
/** Progress arrives per copied chunk; keep about one sample per this many ms so the window really spans WINDOW_MS. */
const MIN_SAMPLE_GAP_MS = 500;
/** No new bytes for this long: the rate and ETA are unknown, not the last value. */
const STALL_MS = 10_000;

interface Entry {
  slug: string;
  target: string | null;
  status: "running" | "done" | "failed";
  phase: StorageProgress["phase"];
  doneBytes: number;
  totalBytes: number;
  startedAt: number;
  phaseStartedAt: number;
  endedAt: number | null;
  samples: Array<{ t: number; bytes: number }>;
  message: string | null;
  restored: boolean | null;
  code: string | null;
}

export class StorageMoveTracker {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly now: () => number = Date.now) {}

  /** The slug of the move that is running right now, if any. */
  get active(): { slug: string; target: string | null } | null {
    for (const e of this.entries.values()) if (e.status === "running") return { slug: e.slug, target: e.target };
    return null;
  }

  begin(slug: string, target: string | null): void {
    const t = this.now();
    this.entries.set(slug, { slug, target, status: "running", phase: "checking", doneBytes: 0, totalBytes: 0, startedAt: t, phaseStartedAt: t, endedAt: null, samples: [], message: null, restored: null, code: null });
  }

  progress(p: { slug: string; phase: StorageProgress["phase"]; doneBytes?: number; totalBytes?: number }): void {
    const e = this.entries.get(p.slug);
    if (!e || e.status !== "running") return;
    const t = this.now();
    if (p.phase !== e.phase) {
      e.phase = p.phase;
      e.phaseStartedAt = t;
      e.samples = [];
    }
    e.doneBytes = p.doneBytes ?? 0;
    e.totalBytes = p.totalBytes ?? e.totalBytes;
    if (p.doneBytes !== undefined) {
      const n = e.samples.length;
      if (n >= 2 && t - e.samples[n - 2].t < MIN_SAMPLE_GAP_MS) e.samples[n - 1] = { t, bytes: p.doneBytes };
      else e.samples.push({ t, bytes: p.doneBytes });
      while (e.samples.length > MAX_SAMPLES || (e.samples.length > 2 && t - e.samples[0].t > WINDOW_MS)) e.samples.shift();
    }
  }

  finish(slug: string, r: { ok: true; message: string } | { ok: false; message: string; code?: string; restored?: boolean }): void {
    const e = this.entries.get(slug);
    if (!e) return;
    e.status = r.ok ? "done" : "failed";
    e.endedAt = this.now();
    e.message = r.message;
    e.code = r.ok ? null : r.code ?? null;
    e.restored = r.ok ? null : r.restored ?? null;
  }

  /** Clears a finished result. A running move cannot be dismissed. */
  dismiss(slug: string): void {
    const e = this.entries.get(slug);
    if (e && e.status !== "running") this.entries.delete(slug);
  }

  snapshot(slug: string): StorageMoveState | null {
    const e = this.entries.get(slug);
    return e ? this.view(e) : null;
  }

  all(): StorageMoveState[] {
    return [...this.entries.values()].map((e) => this.view(e));
  }

  private view(e: Entry): StorageMoveState {
    const t = e.endedAt ?? this.now();
    const counted = e.phase === "copying" || e.phase === "verifying";
    let rate: number | null = null;
    if (e.status === "running" && counted && e.samples.length >= 2) {
      const a = e.samples[0];
      const b = e.samples[e.samples.length - 1];
      if (b.t > a.t && b.bytes >= a.bytes && this.now() - b.t <= STALL_MS) rate = ((b.bytes - a.bytes) * 1000) / (b.t - a.t);
    }
    const remaining = Math.max(0, e.totalBytes - e.doneBytes);
    return {
      slug: e.slug,
      target: e.target,
      status: e.status,
      phase: e.phase,
      doneBytes: counted ? e.doneBytes : null,
      totalBytes: counted && e.totalBytes > 0 ? e.totalBytes : null,
      percent: counted && e.totalBytes > 0 ? Math.min(100, Math.floor((e.doneBytes / e.totalBytes) * 100)) : null,
      rateBytesPerSec: rate !== null && rate > 0 ? Math.round(rate) : null,
      etaSec: e.status === "running" && rate !== null && rate > 0 ? Math.ceil(remaining / rate) : null,
      elapsedSec: Math.max(0, Math.floor((t - e.startedAt) / 1000)),
      message: e.message,
      code: e.code,
      restored: e.restored,
    };
  }
}
