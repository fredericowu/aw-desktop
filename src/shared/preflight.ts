/** Silent preflight result. Copy is plain language: no engine or VM wording reaches the user. */
export type PreflightCode =
  | "virtualization_unavailable"
  | "low_disk"
  | "low_memory"
  | "engine_missing"
  | "path_too_long"
  | "wsl_missing"
  | "wsl_unresponsive"
  | "ssh_missing";

export interface PreflightResult {
  ok: boolean;
  code?: PreflightCode;
  /** User-facing message when !ok. */
  message?: string;
  /** Guided steps for a prerequisite the user can fix (Windows: WSL). Shown under the message. */
  steps?: string[];
}

/** Install-readiness preflight on a running workspace's own storage (card 4265bf3b). First failure wins, in this order. */
export type EnginePreflightCode = "engine_unreachable" | "engine_low_space" | "engine_pull_failed";

/** What the user can do about a failed install preflight. The page renders a button for `free_up_space`. */
export type EnginePreflightAction = "free_up_space" | "restart_app" | "check_connection";

export interface EnginePreflightResult {
  ok: boolean;
  code?: EnginePreflightCode;
  /** engine_low_space only: the measured free storage, the required floor and the gap, in bytes. */
  free_bytes?: number;
  floor_bytes?: number;
  shortfall_bytes?: number;
  /** Plain-language message when !ok (no engine wording). */
  message?: string;
  /** Plain-language corrective action when !ok. */
  action?: { kind: EnginePreflightAction; label: string };
}
