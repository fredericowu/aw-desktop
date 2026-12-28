// Two guards around a podman machine whose folders may sit behind symlinks (Move storage to the AW Disk). Pure logic, no electron.
//
// 1. Mount sources. The VM shares `<dataRoot>/<id>` over virtio-fs at the SAME path inside the guest. After a move that path is a
//    symlink to the real folder on the drive. libkrun hands the symlink to krunkit as the virtio-fs `sharedDir`, and the guest
//    kernel then stalls forever on the mount (measured on the Mac mini, podman 6.0.2 / krunkit: a fresh VM boots in ~15s with a real
//    shared dir, a disk image behind a symlink, or both on the AW Disk, and never boots with a symlinked shared dir). So `Source`
//    in the machine config is kept at the REAL path; `Target` stays the default path, which is what containers bind-mount.
// 2. Hung machine. `podman machine stop` cannot stop a VM whose guest never answers, so its helpers are found and killed.

import { realpathSync } from "node:fs";

interface MachineMount {
  Source?: string;
  Target?: string;
  Type?: string;
  [k: string]: unknown;
}

export interface MountPinResult {
  json: string;
  /** `Source` values rewritten, as `from -> to`. */
  changed: string[];
}

/** Rewrite each virtiofs mount's Source to the real path of its Target (AW Desktop only creates same-path mounts).
 * A Target that does not resolve (drive missing) is left alone: the storage guard reports that case. */
export function pinMountSources(configJson: string, realpath: (p: string) => string = realpathSync): MountPinResult {
  const cfg = JSON.parse(configJson) as { Mounts?: MachineMount[] | null };
  const changed: string[] = [];
  for (const m of cfg.Mounts ?? []) {
    if (m.Type !== "virtiofs" || typeof m.Source !== "string" || typeof m.Target !== "string" || !m.Target.startsWith("/")) continue;
    let real: string;
    try {
      real = realpath(m.Target);
    } catch {
      continue;
    }
    if (real !== m.Source) {
      changed.push(`${m.Source} -> ${real}`);
      m.Source = real;
    }
  }
  return { json: changed.length === 0 ? configJson : JSON.stringify(cfg), changed };
}

/** `<home>/.config/containers/podman/machine/<provider>/<machine>.json` */
export const machineConfigPath = (home: string, provider: string, machine: string): string => `${home}/.config/containers/podman/machine/${provider}/${machine}.json`;

const HELPERS = new Set(["krunkit", "gvproxy", "vfkit"]);

/** Pids of the VM helpers (krunkit, gvproxy, vfkit) that belong to `machine`, from `ps -axo pid=,command=` output. The machine name
 * appears in their arguments (disk, EFI store, socket paths); matching is on the whole name so `aw-local1` never matches `aw-local12`. */
export function machineHelperPids(psOut: string, machine: string, selfPid: number): number[] {
  const esc = machine.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const name = new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`);
  const pids: number[] = [];
  for (const line of psOut.split("\n")) {
    const m = /^\s*(\d+)\s+(\S.*)$/.exec(line);
    if (!m || !m[1] || !m[2]) continue;
    const pid = Number(m[1]);
    const exe = m[2].split(/\s+--?\w|\s+-/)[0] ?? m[2];
    const base = exe.slice(exe.lastIndexOf("/") + 1).trim();
    if (pid !== selfPid && HELPERS.has(base) && name.test(m[2])) pids.push(pid);
  }
  return pids;
}
