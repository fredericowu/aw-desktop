import { useCallback, useEffect, useState } from "react";
import type { PermissionKey, PermissionsSnapshot } from "../../shared/permissions";

const STATUS_COPY = { granted: "Granted", missing: "Not granted yet", unknown: "Unknown" } as const;

/** One-time, optional step after sign-in on a Mac: explains each access, asks only on a click, and can be skipped.
 * macOS needs the user to switch each toggle on in System Settings; nothing here changes a privacy setting. */
export function PermissionsSetup() {
  const [show, setShow] = useState(false);
  const [snap, setSnap] = useState<PermissionsSnapshot | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const r = await window.aw.permissions?.();
    if (r) setSnap(r.snapshot);
    return r;
  }, []);

  useEffect(() => {
    let live = true;
    void refresh().then((r) => {
      if (live && r?.setupNeeded) setShow(true);
    });
    return () => {
      live = false;
    };
  }, [refresh]);

  if (!show || !snap) return null;
  const close = () => {
    void window.aw.permissionsSetupDone?.();
    setShow(false);
  };
  const ask = async (key: PermissionKey) => {
    setBusy(key);
    await window.aw.requestPermission?.(key);
    setBusy(null);
  };

  return (
    <div role="dialog" aria-modal="true" aria-label="Optional permissions" className="perm-setup">
      <div className="perm-setup-card">
        <h2>Optional: let AW Desktop help with your Mac</h2>
        <p>These two accesses are optional. macOS only turns them on when you do it yourself in System Settings. You can skip this and change your mind later in Settings, AW Desktop, Permissions.</p>
        {snap.rows.map((r) => (
          <div key={r.key} className="perm-row">
            <div>
              <strong>{r.label}</strong> <span>{STATUS_COPY[r.status]}</span>
              <div>{r.purpose}</div>
            </div>
            <button type="button" disabled={busy !== null || r.status === "granted"} onClick={() => void ask(r.key)}>
              Allow
            </button>
          </div>
        ))}
        <div className="perm-actions">
          <button type="button" onClick={() => void refresh()}>
            Check now
          </button>
          <button type="button" onClick={close}>
            Not now
          </button>
          <button type="button" onClick={close}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
