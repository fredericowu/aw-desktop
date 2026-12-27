import { useEffect, useRef, useState } from "react";
import { IMAGE_MAX_GB, IMAGE_MIN_GB, defaultImageRequest, planResize, validateImageRequest, validateVolname, type ImageStats } from "../../shared/diskImage";
import type { StorageCheck, StorageInfo, StorageProgress, StorageVolume, WorkspaceInfo } from "../../shared/types";

const gbUsed = (b: number): string => `${Math.ceil(b / 1024 ** 3)} GB`;
const gb = (b: number | null): string => (b === null ? "unknown" : `${Math.max(0, Math.floor(b / 1024 ** 3))} GB free`);

export const PHASE_COPY: Record<StorageProgress["phase"], string> = {
  checking: "Checking the new location",
  stopping: "Stopping the workspace",
  copying: "Copying data",
  verifying: "Checking the copy",
  switching: "Switching to the new location",
  starting: "Starting the workspace again",
};

export function progressText(p: StorageProgress): string {
  const base = PHASE_COPY[p.phase];
  if (p.totalBytes && p.doneBytes !== undefined && (p.phase === "copying" || p.phase === "verifying")) {
    return `${base}: ${Math.min(100, Math.floor((p.doneBytes / p.totalBytes) * 100))}%`;
  }
  return base;
}

/** macOS system volumes that are never a sensible place for workspace data (Recovery, Preboot, VM, ...). */
const SYSTEM_VOLUME = /^(recovery|.*\brecovery\b.*|preboot|update|xarts|iscpreboot|hardware|macos base system|com\.apple\..*)$/i;
export const isSystemVolume = (name: string): boolean => name.startsWith(".") || SYSTEM_VOLUME.test(name.trim());

/** Pick the host drive, then show the image form for it. Replaces the drive list so the file picker is in view. */
function DiskImageFlow({ volumes, preferred, onCreated, onBack }: { volumes: StorageVolume[]; preferred: string | null; onCreated: (mountPoint: string) => void; onBack: () => void }) {
  const first = volumes.find((v) => v.path === preferred) ?? volumes.find((v) => !v.allowed) ?? volumes[0];
  const [hostPath, setHostPath] = useState(first.path);
  const host = volumes.find((v) => v.path === hostPath) ?? first;
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => {
    top.current?.scrollIntoView?.({ block: "start" });
  }, []);
  return (
    <div className="image-flow" data-testid="image-flow" ref={top}>
      <button className="link" data-testid="image-back" onClick={onBack}>
        Back to drives
      </button>
      {volumes.length > 1 && (
        <label>
          Drive to hold the disk image
          <select data-testid="image-host" value={host.path} onChange={(e) => setHostPath(e.target.value)}>
            {volumes.map((v) => (
              <option key={v.path} value={v.path}>
                {v.name} ({gb(v.freeBytes)})
              </option>
            ))}
          </select>
        </label>
      )}
      <DiskImageForm key={host.path} volume={host} onCreated={onCreated} onCancel={onBack} />
    </div>
  );
}

/** Form to create an APFS disk image on a drive. Validation runs live; main re-validates before hdiutil runs. */
export function DiskImageForm({ volume, onCreated, onCancel }: { volume: StorageVolume; onCreated: (mountPoint: string) => void; onCancel: () => void }) {
  const def = defaultImageRequest(volume.path, volume.freeBytes);
  const [path, setPath] = useState(def.path);
  const [size, setSize] = useState(String(def.sizeGb));
  const [volname, setVolname] = useState(def.volname);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sizeGb = Number(size);
  const problem = validateImageRequest({ path, sizeGb: size.trim() === "" ? NaN : sizeGb, volname }, volume.freeBytes);

  async function create() {
    if (problem || busy) return;
    setBusy(true);
    setError(null);
    const r = (await window.aw.storageImageCreate?.({ path, sizeGb, volname })) ?? { ok: false as const, code: "unsupported", message: "Disk images are not available in this version." };
    setBusy(false);
    if (r.ok) onCreated(r.mountPoint);
    else setError(r.message);
  }

  return (
    <div className="image-form" data-testid="image-form">
      <strong>Create an AW disk image on “{volume.name}”</strong>
      <span className="dim">
        The disk image is one file that grows as the workspace uses space, up to the size you choose. Keep this drive connected: the workspace cannot start without it. Nothing else on the drive is changed.
      </span>
      <label>
        Image file
        <input data-testid="image-path" value={path} disabled={busy} onChange={(e) => setPath(e.target.value)} />
      </label>
      <button
        className="secondary"
        data-testid="image-browse"
        disabled={busy}
        onClick={async () => {
          const p = await window.aw.storageChooseImagePath?.(path);
          if (p) setPath(p);
        }}
      >
        Choose file location...
      </button>
      <label>
        Size cap (GB, {IMAGE_MIN_GB} to {IMAGE_MAX_GB})
        <input data-testid="image-size" inputMode="numeric" value={size} disabled={busy} onChange={(e) => setSize(e.target.value)} />
      </label>
      <label>
        Name / label
        <input data-testid="image-volname" value={volname} disabled={busy} maxLength={27} onChange={(e) => setVolname(e.target.value)} />
      </label>
      <span className="dim">This is how the disk image shows up in Finder and in the drive list. You can rename it later.</span>
      {problem && <span className="dim" data-testid="image-problem">{problem}</span>}
      {error && <span className="error" role="alert" data-testid="image-error">{error}</span>}
      {busy && <span className="dim" data-testid="image-busy">Creating the disk image...</span>}
      <button className="primary" data-testid="image-create" disabled={!!problem || busy} onClick={() => void create()}>
        Create disk image
      </button>
      <button className="link" data-testid="image-cancel" disabled={busy} onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}

/** Choose a destination: this Mac (optional) or a mounted drive or any folder. Runs the dry-run checks before it reports a pick. */
export function StoragePicker({
  slug,
  allowDefault,
  onPick,
}: {
  /** Workspace being moved, or null while creating one. */
  slug: string | null;
  /** Offer "This Mac" (moving back). First-run already starts there. */
  allowDefault: boolean;
  /** `root` null = this Mac. `ok` false = the destination cannot be used (message shown). */
  onPick: (root: string | null, ok: boolean) => void;
}) {
  const [volumes, setVolumes] = useState<StorageVolume[]>([]);
  const [selected, setSelected] = useState<string | null | undefined>(undefined);
  const [check, setCheck] = useState<StorageCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [imageOpen, setImageOpen] = useState(false);

  const loadVolumes = () => window.aw.storageVolumes?.().then((v) => setVolumes(v ?? []));
  useEffect(() => {
    void loadVolumes();
  }, []);

  async function choose(root: string | null) {
    setSelected(root);
    setCheck(null);
    if (root === null) return onPick(null, true);
    setChecking(true);
    onPick(root, false);
    const r = (await window.aw.storageCheck?.(slug, root)) ?? { ok: false as const, code: "unsupported", message: "Choosing a location is not available in this version." };
    setChecking(false);
    setCheck(r);
    onPick(root, r.ok);
  }

  const shown = volumes.filter((v) => !isSystemVolume(v.name));
  if (imageOpen && shown.length > 0) {
    return (
      <div className="storage-picker" data-testid="storage-picker">
        <DiskImageFlow
          volumes={shown}
          preferred={typeof selected === "string" ? selected : null}
          onBack={() => setImageOpen(false)}
          onCreated={(mountPoint) => {
            setImageOpen(false);
            void loadVolumes();
            void choose(mountPoint);
          }}
        />
      </div>
    );
  }

  return (
    <div className="storage-picker" data-testid="storage-picker">
      {allowDefault && (
        <button className={selected === null ? "primary" : "secondary"} data-testid="storage-default" onClick={() => void choose(null)}>
          This Mac (default location)
        </button>
      )}
      {shown.map((v) => (
        <button
          key={v.path}
          className={selected === v.path ? "primary" : "secondary"}
          data-testid={`storage-volume-${v.name}`}
          disabled={!v.allowed}
          title={v.allowed ? undefined : "This drive needs APFS or Mac OS Extended format. You can create an AW disk image on it instead."}
          onClick={() => void choose(v.path)}
        >
          {v.name} <span className="dim">· {v.image ? `image on ${v.image.hostName} · ` : ""}{gb(v.freeBytes)}{v.allowed ? "" : " · needs a disk image"}</span>
        </button>
      ))}
      {shown.length > 0 && (
        <button className="secondary" data-testid="storage-image-open" onClick={() => setImageOpen(true)}>
          Create an AW disk image...
        </button>
      )}
      <button
        className="secondary"
        data-testid="storage-browse"
        onClick={async () => {
          const p = await window.aw.storageChooseFolder?.();
          if (p) void choose(p);
        }}
      >
        Choose another folder...
      </button>
      {typeof selected === "string" && <span className="dim" data-testid="storage-selected">{selected}</span>}
      {checking && <span className="dim">Checking...</span>}
      {check && !check.ok && (
        <span className="error" role="alert" data-testid="storage-check-error">
          {check.message}
        </span>
      )}
      {check && check.ok && (
        <span className="dim" data-testid="storage-check-ok">
          This location can hold the workspace ({gb(check.freeBytes)}).
        </span>
      )}
    </div>
  );
}

/** Rename and resize the AW disk image a workspace lives on. Only shown while the image is mounted. */
export function ImageManager({ slug, volname, onChanged }: { slug: string; volname: string; onChanged: () => void }) {
  const [stats, setStats] = useState<ImageStats | null | undefined>(undefined);
  const [name, setName] = useState(volname);
  const [size, setSize] = useState("");
  const [confirmShrink, setConfirmShrink] = useState(false);
  const [busy, setBusy] = useState<"rename" | "resize" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const load = () =>
    void window.aw.storageImageStats?.(slug).then((s) => {
      setStats(s);
      if (s) setSize(String(s.capGb));
    });
  useEffect(load, [slug]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setName(volname), [volname]);

  const nameProblem = name === volname ? null : validateVolname(name);
  const newGb = size.trim() === "" ? NaN : Number(size);
  const shrinking = !!stats && Number.isInteger(newGb) && newGb < stats.capGb;
  const sizeProblem = (() => {
    if (!stats || !Number.isInteger(newGb) || newGb === stats.capGb) return null;
    if (shrinking) {
      if (newGb < stats.minGb) return `The image holds ${gbUsed(stats.usedBytes)}. It cannot be made smaller than ${stats.minGb} GB.`;
      return null;
    }
    const p = planResize(newGb, { limits: { minBytes: 0, capBytes: stats.capGb * 1024 ** 3, maxBytes: stats.maxGb * 1024 ** 3 }, usedBytes: stats.usedBytes, fileBytes: stats.fileBytes, hostFreeBytes: null }, false);
    return p.ok ? null : p.message;
  })();

  async function rename() {
    if (busy || nameProblem || name === volname) return;
    setBusy("rename");
    setError(null);
    setDone(null);
    const r = (await window.aw.storageImageRename?.(slug, name)) ?? { ok: false as const, code: "unsupported", message: "Renaming is not available in this version." };
    setBusy(null);
    if (r.ok) {
      setDone(`The disk image is now called “${name}”.`);
      onChanged();
    } else setError(r.message);
  }

  async function resize() {
    if (busy || sizeProblem || !stats || !Number.isInteger(newGb) || newGb === stats.capGb) return;
    if (shrinking && !confirmShrink) return setConfirmShrink(true);
    setBusy("resize");
    setError(null);
    setDone(null);
    const r = (await window.aw.storageImageResize?.(slug, newGb, shrinking)) ?? { ok: false as const, code: "unsupported", message: "Resizing is not available in this version." };
    setBusy(null);
    setConfirmShrink(false);
    if (r.ok) setDone(`The disk image now has a ${newGb} GB cap. The workspaces on it were stopped; open a workspace to start it again.`);
    else setError(r.message);
    onChanged();
    load();
  }

  if (stats === undefined) return null;
  return (
    <div className="image-manager" data-testid="image-manager">
      <strong>AW disk image</strong>
      <label>
        Name / label
        <input data-testid="image-rename-input" value={name} maxLength={27} disabled={!!busy} onChange={(e) => setName(e.target.value)} />
      </label>
      {nameProblem && <span className="dim" data-testid="image-rename-problem">{nameProblem}</span>}
      <button className="secondary" data-testid="image-rename" disabled={!!busy || !!nameProblem || name === volname} onClick={() => void rename()}>
        {busy === "rename" ? "Renaming..." : "Rename"}
      </button>
      {stats ? (
        <>
          <span className="dim" data-testid="image-stats">
            Size cap {stats.capGb} GB · {gbUsed(stats.usedBytes)} used · can shrink to {stats.minGb} GB
          </span>
          <label>
            New size cap (GB)
            <input data-testid="image-resize-input" inputMode="numeric" value={size} disabled={!!busy} onChange={(e) => { setSize(e.target.value); setConfirmShrink(false); }} />
          </label>
          {sizeProblem && <span className="dim" data-testid="image-resize-problem">{sizeProblem}</span>}
          {confirmShrink && (
            <span className="dim" data-testid="image-shrink-confirm-text">
              Shrinking keeps your data but rewrites the image, which can take a while. The workspaces on it stop first. Press Shrink again to confirm.
            </span>
          )}
          <button className="secondary" data-testid="image-resize" disabled={!!busy || !!sizeProblem || !Number.isInteger(newGb) || newGb === stats.capGb} onClick={() => void resize()}>
            {busy === "resize" ? "Resizing..." : shrinking ? (confirmShrink ? "Confirm shrink" : "Shrink") : "Resize this AW disk image"}
          </button>
          <span className="dim">Resizing stops every workspace on this image first. It never forces the image to eject.</span>
        </>
      ) : (
        <span className="dim">The size of this disk image could not be read.</span>
      )}
      {error && <span className="error" role="alert" data-testid="image-manager-error">{error}</span>}
      {done && <span className="dim" data-testid="image-manager-done">{done}</span>}
    </div>
  );
}

/** Settings-style "Move storage" for one workspace. The move stops only this workspace; the old copy is kept until deleted here. */
export function StorageModal({ ws, onClose, onChanged }: { ws: WorkspaceInfo; onClose: () => void; onChanged: () => void }) {
  const name = ws.display_name ?? ws.name;
  const [info, setInfo] = useState<StorageInfo | null | undefined>(undefined);
  const [pick, setPick] = useState<{ root: string | null; ok: boolean } | null>(null);
  const [progress, setProgress] = useState<StorageProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const reload = () => void window.aw.storageInfo?.(ws.name).then(setInfo);
  useEffect(reload, [ws.name]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => window.aw.onStorageProgress?.((p) => p.slug === ws.name && setProgress(p)), [ws.name]);

  async function move() {
    if (!pick || !pick.ok || busy) return;
    setBusy(true);
    setError(null);
    setDone(null);
    const r = await window.aw.storageMove!(ws.name, pick.root);
    setBusy(false);
    setProgress(null);
    if (r.ok) {
      setDone(r.data?.location === "external" ? "Done. The workspace now keeps its data on the new drive. The old copy is still on this Mac until you delete it." : "Done. The workspace keeps its data on this Mac again. The old copy is still on the drive until you delete it.");
      setPick(null);
      onChanged();
    } else {
      setError(r.error ?? "The move failed. Nothing was changed.");
    }
    reload();
  }

  async function eject() {
    if (busy) return;
    setBusy(true);
    setError(null);
    const r = await window.aw.storageEject!(ws.name);
    setBusy(false);
    if (r.ok) setDone("The disk image was ejected and the workspaces on it were stopped. Open this workspace again to mount it and start it.");
    else setError(r.error ?? "The disk image could not be ejected.");
    onChanged();
    reload();
  }

  async function deleteOld() {
    setBusy(true);
    const r = await window.aw.storageDeletePrevious!(ws.name);
    setBusy(false);
    setConfirmDelete(false);
    if (!r.ok) setError(r.error ?? "Could not delete the old copy.");
    reload();
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" data-testid="storage-modal">
      <div className="card modal">
        <strong>Move storage for “{name}”</strong>
        {info === undefined && <span className="dim">Loading...</span>}
        {info === null && <span className="error">Storage settings are not available for this workspace.</span>}
        {info && !info.supported && <span className="dim" data-testid="storage-unsupported">Moving a workspace to another drive is only available on a Mac for now.</span>}
        {info && info.supported && (
          <>
            <span className="dim" data-testid="storage-current">
              Now stored: {info.location === "external" ? info.root : `on this Mac (${gb(info.defaultFreeBytes)})`}
            </span>
            {!info.available && (
              <span className="error" role="alert" data-testid="storage-unavailable">
                The drive that holds this workspace is not connected, so it cannot start. Connect it, or restore it from your backup.
              </span>
            )}
            {info.available && !busy && (
              <>
                <span className="dim">
                  Pick where “{name}” should keep its database, files and virtual disk. Only this workspace stops while it is copied; the others keep running. The old copy stays until you delete it.
                </span>
                <StoragePicker slug={ws.name} allowDefault={info.location === "external"} onPick={(root, ok) => setPick({ root, ok })} />
              </>
            )}
            {info.image && (
              <span className="dim" data-testid="storage-image-info">
                Disk image: {info.image.path} ({info.image.mounted ? "mounted" : "not mounted"})
              </span>
            )}
            {info.image?.mounted && !busy && <ImageManager slug={ws.name} volname={info.image.volname ?? ""} onChanged={() => { onChanged(); reload(); }} />}
            {info.image?.mounted && !busy && (
              <button className="link" data-testid="storage-eject" onClick={() => void eject()}>
                Eject the disk image
              </button>
            )}
            {busy && progress && <span className="dim" data-testid="storage-progress">{progressText(progress)}</span>}
            {busy && !progress && <span className="dim">Working...</span>}
            {error && <span className="error" role="alert" data-testid="storage-error">{error}</span>}
            {done && <span className="dim" data-testid="storage-done">{done}</span>}
            {info.available && (
              <button className="primary" data-testid="storage-move" disabled={busy || !pick?.ok} onClick={() => void move()}>
                {busy ? "Moving..." : pick?.root === null ? "Move back to this Mac" : "Move workspace"}
              </button>
            )}
            {info.previous && !confirmDelete && (
              <button className="link" data-testid="storage-delete-old" disabled={busy} onClick={() => setConfirmDelete(true)}>
                Delete the old copy
              </button>
            )}
            {info.previous && confirmDelete && (
              <>
                <span className="dim" data-testid="storage-delete-confirm-text">
                  This permanently deletes the previous copy of “{name}”'s data ({info.previous.paths.length} folders). The workspace keeps running from its current location. This cannot be undone.
                </span>
                <button className="primary" data-testid="storage-delete-confirm" disabled={busy} onClick={() => void deleteOld()}>
                  Delete the old copy
                </button>
                <button className="link" onClick={() => setConfirmDelete(false)}>Keep it</button>
              </>
            )}
          </>
        )}
        <button className="link" data-testid="storage-close" disabled={busy} onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}
