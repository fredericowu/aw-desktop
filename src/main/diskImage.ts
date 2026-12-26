// Create, mount and eject the APFS sparse image a workspace can live in when its drive is not APFS (card 4425bf3b).
// The image is only a way to get an APFS volume: once mounted, the existing storage flow (checkTarget, copy + verify, links,
// marker + token guard) runs on the mount point unchanged. Every hdiutil call goes through an injected runner.
import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, rmdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { IMAGE_EXT, validateImageRequest, type ImageCreateResult, type ImageRequest } from "../shared/diskImage";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type Hdiutil = (args: string[]) => Promise<RunResult>;

/** The real runner. An object so tests can spy on it. */
export const hostHdiutil: { run: Hdiutil } = {
  run: (args) =>
    new Promise((res) => {
      execFile("/usr/bin/hdiutil", args, { timeout: 10 * 60_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? ((err as unknown as { code: number }).code) : 1) : 0;
        res({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? (err ? err.message : "")) });
      });
    }),
};

// ---------------------------------------------------------------- plist (the small subset hdiutil prints)

type Plist = string | number | boolean | Plist[] | { [k: string]: Plist };

const unescapeXml = (s: string): string => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

export function parsePlist(xml: string): Plist | null {
  const tokens = xml.match(/<\/?[a-zA-Z]+(?:\s[^>]*?)?\/?>|[^<]+/g);
  if (!tokens) return null;
  let i = 0;
  const text = (): string => {
    let out = "";
    while (i < tokens.length && !tokens[i]!.startsWith("<")) out += tokens[i++];
    return unescapeXml(out);
  };
  const value = (): Plist | undefined => {
    while (i < tokens.length && tokens[i]!.trim() === "") i++;
    const t = tokens[i++];
    if (!t || !t.startsWith("<")) return undefined;
    const tag = /^<(\/?)([a-zA-Z]+)(?:\s[^>]*?)?(\/?)>$/.exec(t);
    if (!tag) return undefined;
    const name = tag[2]!;
    if (tag[3] === "/") return name === "true" ? true : name === "false" ? false : name === "dict" ? {} : name === "array" ? [] : "";
    switch (name) {
      case "dict": {
        const d: { [k: string]: Plist } = {};
        for (;;) {
          while (i < tokens.length && tokens[i]!.trim() === "") i++;
          if (tokens[i] === "</dict>") {
            i++;
            return d;
          }
          if (tokens[i] !== "<key>") return undefined;
          i++;
          const k = text();
          i++; // </key>
          const v = value();
          if (v === undefined) return undefined;
          d[k] = v;
        }
      }
      case "array": {
        const a: Plist[] = [];
        for (;;) {
          while (i < tokens.length && tokens[i]!.trim() === "") i++;
          if (tokens[i] === "</array>") {
            i++;
            return a;
          }
          const v = value();
          if (v === undefined) return undefined;
          a.push(v);
        }
      }
      case "string":
      case "data":
      case "date": {
        const s = text();
        i++;
        return s;
      }
      case "integer":
      case "real": {
        const s = text();
        i++;
        return Number(s);
      }
      case "plist":
        return value();
      default:
        return undefined;
    }
  };
  // Skip the xml declaration and doctype.
  while (i < tokens.length && !/^<plist\b/.test(tokens[i]!)) i++;
  return i < tokens.length ? (value() ?? null) : null;
}

const isObj = (v: Plist | null | undefined): v is { [k: string]: Plist } => !!v && typeof v === "object" && !Array.isArray(v);

/** `hdiutil attach -plist` output -> where the volume was mounted. */
export function parseAttach(xml: string): { mountPoint: string } | null {
  const p = parsePlist(xml);
  const ents = isObj(p) && Array.isArray(p["system-entities"]) ? p["system-entities"] : [];
  for (const e of ents) {
    if (isObj(e) && typeof e["mount-point"] === "string" && e["mount-point"]) return { mountPoint: e["mount-point"] };
  }
  return null;
}

export interface AttachedImage {
  path: string;
  mountPoint: string | null;
  /** Whole-disk device node (`/dev/diskN`), used to detach an image that is attached without a mounted volume. */
  device: string | null;
}

/** `hdiutil info -plist` output -> every attached image and where its volume is mounted (null when attached without a mount). */
export function parseInfo(xml: string): AttachedImage[] {
  const p = parsePlist(xml);
  const images = isObj(p) && Array.isArray(p["images"]) ? p["images"] : [];
  const out: AttachedImage[] = [];
  for (const img of images) {
    if (!isObj(img) || typeof img["image-path"] !== "string") continue;
    const ents = Array.isArray(img["system-entities"]) ? img["system-entities"] : [];
    const mp = ents.find((e) => isObj(e) && typeof e["mount-point"] === "string");
    const dev = ents.find((e) => isObj(e) && typeof e["dev-entry"] === "string");
    out.push({ path: img["image-path"], mountPoint: isObj(mp) ? (mp["mount-point"] as string) : null, device: isObj(dev) ? (dev["dev-entry"] as string) : null });
  }
  return out;
}

const tail = (s: string): string => s.trim().split("\n").filter(Boolean).slice(-2).join(" ").slice(0, 200);
const samePath = (a: string, b: string): boolean => {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return real(a) === real(b);
};

export async function attachedImages(run: Hdiutil): Promise<AttachedImage[]> {
  const r = await run(["info", "-plist"]);
  return r.code === 0 ? parseInfo(r.stdout) : [];
}

/** The image whose volume contains `root`, or null when `root` is not on an attached image. */
export async function imageContaining(root: string, run: Hdiutil): Promise<AttachedImage | null> {
  const real = (() => {
    try {
      return realpathSync(root);
    } catch {
      return resolve(root);
    }
  })();
  for (const a of await attachedImages(run)) {
    if (!a.mountPoint) continue;
    const mp = (() => {
      try {
        return realpathSync(a.mountPoint);
      } catch {
        return a.mountPoint;
      }
    })();
    if (real === mp || real.startsWith(`${mp}/`)) return a;
  }
  return null;
}

// ---------------------------------------------------------------- create + attach

export interface CreateDeps {
  run: Hdiutil;
  freeBytes(path: string): number | null;
  platform: string;
}

/** Nearest ancestor of `p` that exists (the drive the file will land on). */
function existingAncestor(p: string): string {
  let cur = dirname(p);
  while (!existsSync(cur) && dirname(cur) !== cur) cur = dirname(cur);
  return cur;
}

const fail = (code: string, message: string): ImageCreateResult => ({ ok: false, code, message });

/**
 * Create a sparse APFS image at `req.path` and mount it. Refuses to overwrite anything. Touches only the file the owner chose
 * (and the folders leading to it, which are removed again if this call made them and the create failed).
 */
export async function createAndMountImage(req: ImageRequest, d: CreateDeps): Promise<ImageCreateResult> {
  if (d.platform !== "darwin") return fail("unsupported_platform", "Disk images are only available on a Mac.");
  const path = resolve(req.path);
  const anc = existingAncestor(path);
  const problem = validateImageRequest({ ...req, path }, d.freeBytes(anc));
  if (problem) return fail("invalid_request", problem);
  // A path on a drive that is not connected must never turn into a folder on the internal disk.
  const vol = /^\/Volumes\/[^/]+/.exec(path);
  if (vol && !existsSync(vol[0])) return fail("drive_missing", "That drive is not connected. Connect it and try again.");
  try {
    lstatSync(path);
    return fail("path_exists", "A file already exists at that path. Choose a different file name.");
  } catch {
    // free to use
  }
  if (existsSync(`/Volumes/${req.volname}`)) return fail("volume_name_taken", "A volume with that name is already mounted. Choose a different volume name.");

  const madeDirs: string[] = [];
  const undoDirs = () => {
    for (const p of madeDirs.reverse()) {
      try {
        rmdirSync(p);
      } catch {
        // not empty or gone
      }
    }
  };
  try {
    let cur = dirname(path);
    const chain: string[] = [];
    while (!existsSync(cur) && dirname(cur) !== cur) {
      chain.unshift(cur);
      cur = dirname(cur);
    }
    for (const c of chain) {
      mkdirSync(c);
      madeDirs.push(c);
    }
  } catch (err) {
    undoDirs();
    return fail("folder_failed", `Could not create the folder for the image (${(err as NodeJS.ErrnoException).code ?? "error"}).`);
  }

  const created = await d.run(["create", "-type", "SPARSE", "-fs", "APFS", "-size", `${req.sizeGb}g`, "-volname", req.volname, path]);
  if (created.code !== 0) {
    rmSync(path, { force: true });
    undoDirs();
    return fail("hdiutil_failed", `The disk image could not be created: ${tail(created.stderr || created.stdout) || "unknown error"}`);
  }
  const attached = await d.run(["attach", "-noverify", "-noautoopen", "-plist", path]);
  const mount = attached.code === 0 ? parseAttach(attached.stdout) : null;
  if (!mount) {
    // We just made this file and nothing is stored in it: take it away so the owner can retry cleanly.
    rmSync(path, { force: true });
    undoDirs();
    return fail("attach_failed", `The disk image was created but could not be mounted, so it was removed: ${tail(attached.stderr || attached.stdout) || "unknown error"}`);
  }
  return { ok: true, mountPoint: mount.mountPoint, imagePath: path };
}

// ---------------------------------------------------------------- remount and eject

export class ImageUnavailableError extends Error {
  constructor(public readonly reason: string, public readonly imagePath: string) {
    super(reason);
    this.name = "ImageUnavailableError";
  }
}

/** Make sure the image is attached at its recorded mount point. Throws ImageUnavailableError with a plain reason when it cannot be. */
export async function ensureImageMounted(image: { path: string; mountPoint: string }, run: Hdiutil): Promise<void> {
  const cur = (await attachedImages(run)).find((a) => samePath(a.path, image.path));
  if (cur) {
    if (cur.mountPoint && samePath(cur.mountPoint, image.mountPoint)) return;
    if (cur.mountPoint) throw new ImageUnavailableError("the AW disk image is mounted somewhere else", image.path);
    // Attached with no mounted volume (half-failed attach, or the volume was unmounted by hand): detach it, then attach normally below.
    const d = cur.device ? await run(["detach", cur.device]) : null;
    if (!d || d.code !== 0) throw new ImageUnavailableError(`the AW disk image is attached but not mounted and could not be reset (${d ? tail(d.stderr || d.stdout) : "no device"})`, image.path);
  }
  if (!existsSync(image.path)) throw new ImageUnavailableError("the drive that holds the AW disk image is not connected", image.path);
  const r = await run(["attach", "-noverify", "-noautoopen", "-plist", image.path]);
  const m = r.code === 0 ? parseAttach(r.stdout) : null;
  if (!m) throw new ImageUnavailableError(`the AW disk image could not be mounted (${tail(r.stderr || r.stdout) || "unknown error"})`, image.path);
  if (!samePath(m.mountPoint, image.mountPoint)) {
    await run(["detach", m.mountPoint]);
    throw new ImageUnavailableError(`the AW disk image mounted at ${m.mountPoint} instead of ${image.mountPoint} (a volume with that name is already mounted)`, image.path);
  }
}

/** Detach without force: a busy image stays mounted and the owner is told why. */
export async function detachImage(mountPoint: string, run: Hdiutil): Promise<{ ok: true } | { ok: false; message: string }> {
  const r = await run(["detach", mountPoint]);
  if (r.code === 0) return { ok: true };
  return { ok: false, message: `The disk image is in use and was not ejected. Close anything using it and try again. (${tail(r.stderr || r.stdout) || "busy"})` };
}

export { IMAGE_EXT };
