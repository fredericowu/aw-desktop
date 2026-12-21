// Install-readiness preflight on ONE running workspace's own storage (card 4265bf3b, design aw-desktop-engine-storage-v1-r2).
// Pure given a probe: no electron, no process spawning, so every failure order is unit-testable.
// Order, first failure wins: reachable, free space at or above the floor, tiny digest-pinned test pull.
import type { EnginePreflightResult } from "../shared/preflight";
import { ENGINE_PREFLIGHT_COPY, enginePreflightMessage } from "../shared/errorCopy";

const GIB = 1024 ** 3;
/** Free space a workspace must have before an app install is allowed. A starting value (card 4265bf3b): the largest
 * app image seen so far is about 14 GB unpacked, and sibling card 4265bf3b-9510-8147 is the real backstop. */
export const ENGINE_MIN_FREE_BYTES = 10 * GIB;
/** File in the workspace's OWN host data directory (workspacePaths().data) holding a number of GiB. The QA fixture:
 * it can only RAISE the floor, never lower it, and it has no UI. */
export const FLOOR_OVERRIDE_FILE = "min-free-gib";
/** A successful test pull is remembered this long; a failed one is never cached so "Try again" really retries. */
export const PULL_CACHE_MS = 5 * 60_000;
/** Raising the floor past this is nonsense, not a QA fixture. */
const MAX_OVERRIDE_GIB = 100_000;

export interface Floor {
  bytes: number;
  source: "default" | "override";
}

/** `raw` is the override file's content (null = absent or unreadable). Raise only: a value at or below the default,
 * non-numeric, negative or absurd is ignored. */
export function resolveFloor(raw: string | null): Floor {
  const base: Floor = { bytes: ENGINE_MIN_FREE_BYTES, source: "default" };
  if (raw === null) return base;
  const t = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(t)) return base;
  const gib = Number(t);
  if (!Number.isFinite(gib) || gib > MAX_OVERRIDE_GIB) return base;
  const bytes = Math.floor(gib * GIB);
  return bytes > ENGINE_MIN_FREE_BYTES ? { bytes, source: "override" } : base;
}

export interface StorageReading {
  totalBytes: number;
  freeBytes: number;
  /** What the engine itself reports as reclaimable image space, null when it could not say. An upper bound for display only. */
  reclaimableBytes: number | null;
  /** Space in use inside the engine's store (`df` used), null when the engine did not say. */
  usedBytes?: number | null;
}

export interface EngineProbe {
  reachable(): Promise<boolean>;
  storage(): Promise<StorageReading>;
  /** Read on every call: never cached. */
  floor(): Floor;
  testPull(): Promise<boolean>;
}

export interface EnginePreflight {
  run(workspaceId: string, probe: EngineProbe): Promise<EnginePreflightResult>;
}

const fail = (code: "engine_unreachable" | "engine_pull_failed"): EnginePreflightResult => {
  const action = code === "engine_unreachable" ? "restart_app" : "check_connection";
  return { ok: false, code, message: enginePreflightMessage(code), action: { kind: action, label: ENGINE_PREFLIGHT_COPY.actions[action] } };
};

export function createEnginePreflight(now: () => number = Date.now): EnginePreflight {
  const pulledAt = new Map<string, number>();
  return {
    async run(id, probe) {
      let up = false;
      try {
        up = await probe.reachable();
      } catch {
        up = false;
      }
      if (!up) return fail("engine_unreachable");

      const floor = probe.floor();
      let storage: StorageReading;
      try {
        storage = await probe.storage();
      } catch {
        return fail("engine_unreachable"); // an engine that cannot report its own storage cannot be trusted to install
      }
      if (storage.freeBytes < floor.bytes) {
        return {
          ok: false,
          code: "engine_low_space",
          free_bytes: storage.freeBytes,
          floor_bytes: floor.bytes,
          shortfall_bytes: floor.bytes - storage.freeBytes,
          message: enginePreflightMessage("engine_low_space", storage.freeBytes, floor.bytes),
          action: { kind: "free_up_space", label: ENGINE_PREFLIGHT_COPY.actions.free_up_space },
        };
      }

      const last = pulledAt.get(id);
      if (last !== undefined && now() - last < PULL_CACHE_MS) return { ok: true };
      let pulled = false;
      try {
        pulled = await probe.testPull();
      } catch {
        pulled = false;
      }
      if (!pulled) {
        pulledAt.delete(id);
        return fail("engine_pull_failed");
      }
      pulledAt.set(id, now());
      return { ok: true };
    },
  };
}
