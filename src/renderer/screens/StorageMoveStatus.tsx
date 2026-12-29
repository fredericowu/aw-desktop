import type { StorageMoveState } from "../../shared/types";

const PHASE_LABEL: Record<StorageMoveState["phase"], string> = {
  checking: "Checking the new location",
  stopping: "Stopping the workspace",
  copying: "Copying",
  verifying: "Verifying the copy",
  switching: "Switching",
  starting: "Test boot from the new location",
};

export function fmtBytes(b: number): string {
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(b >= 10 * 1024 ** 3 ? 0 : 1)} GB`;
  if (b >= 1024 ** 2) return `${Math.round(b / 1024 ** 2)} MB`;
  return `${Math.max(0, Math.round(b / 1024))} KB`;
}

export function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h} h ${m} min`;
  if (m > 0) return `${m} min`;
  return `${s} s`;
}

export const targetLabel = (target: string | null): string => (target ? target : "this Mac");

/** Live progress of a storage move: phase, bytes, percent, rate, ETA, elapsed. */
export function MoveProgress({ move }: { move: StorageMoveState }) {
  const counted = move.percent !== null && move.doneBytes !== null && move.totalBytes !== null;
  const parts: string[] = [];
  if (counted) parts.push(`${fmtBytes(move.doneBytes!)} of ${fmtBytes(move.totalBytes!)} (${move.percent}%)`);
  if (move.rateBytesPerSec !== null) parts.push(`${fmtBytes(move.rateBytesPerSec)}/s`);
  if (move.etaSec !== null) parts.push(`about ${fmtDuration(move.etaSec)} left`);
  parts.push(`${fmtDuration(move.elapsedSec)} elapsed`);
  return (
    <div className="move-progress" data-testid={`move-progress-${move.slug}`}>
      <strong>Moving storage to {targetLabel(move.target)}</strong>
      <span data-testid={`move-phase-${move.slug}`}>{PHASE_LABEL[move.phase]}</span>
      <div
        className="move-bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={move.percent ?? undefined}
        style={{ height: 8, borderRadius: 4, background: "rgba(128,128,128,0.25)", overflow: "hidden" }}
      >
        <div style={{ height: "100%", width: `${move.percent ?? 0}%`, background: "#f5c400" }} />
      </div>
      <span className="dim" data-testid={`move-detail-${move.slug}`}>{parts.join(" · ")}</span>
      <span className="dim">Keep the app open. Start, Stop and Remove are off until the move finishes.</span>
    </div>
  );
}

/** Final result of a move; stays until the user dismisses it. */
export function MoveResult({ move, onDismiss }: { move: StorageMoveState; onDismiss: () => void }) {
  const ok = move.status === "done";
  return (
    <div className="move-result" data-testid={`move-result-${move.slug}`} role={ok ? "status" : "alert"}>
      <strong>{ok ? "Storage move finished" : "Storage move failed"}</strong>
      <span className={ok ? "dim" : "error"}>{move.message}</span>
      {!ok && move.restored === false && <span className="error">The workspace is not running. Use Start.</span>}
      <button className="link" data-testid={`move-dismiss-${move.slug}`} onClick={onDismiss}>Dismiss</button>
    </div>
  );
}
