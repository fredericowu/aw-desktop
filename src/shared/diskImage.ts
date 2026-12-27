// APFS disk image on a drive that cannot hold workspace data itself (ExFAT, FAT, NTFS...). Pure: shared by the picker form
// (live validation) and the main process (authoritative validation before hdiutil runs).
export const IMAGE_EXT = ".sparseimage";
export const IMAGE_MIN_GB = 20;
export const IMAGE_MAX_GB = 4096;
export const IMAGE_DEFAULT_GB = 200;
/** Space kept free on the host drive on top of the size cap. */
export const IMAGE_HOST_RESERVE_GB = 2;
export const IMAGE_DEFAULT_VOLNAME = "AW Disk";
const GIB = 1024 ** 3;

export interface ImageRequest {
  /** Absolute path of the sparse image file to create (must end in .sparseimage and must not exist). */
  path: string;
  /** Size cap in GiB: the file grows up to this and never beyond. */
  sizeGb: number;
  /** Name of the volume inside the image (mounted at /Volumes/<volname>). */
  volname: string;
}

export const defaultImageRequest = (volumePath: string, freeBytes: number | null): ImageRequest => {
  const room = freeBytes === null ? IMAGE_DEFAULT_GB : Math.floor(freeBytes / GIB) - IMAGE_HOST_RESERVE_GB;
  return {
    path: `${volumePath.replace(/\/+$/, "")}/aw-desktop/aw-disk${IMAGE_EXT}`,
    sizeGb: Math.max(IMAGE_MIN_GB, Math.min(IMAGE_DEFAULT_GB, room)),
    volname: IMAGE_DEFAULT_VOLNAME,
  };
};

/** The label of the volume inside an AW disk image (it is also the folder name under /Volumes). Null = acceptable. */
export function validateVolname(volname: string): string | null {
  if (typeof volname !== "string" || volname.trim() === "" || volname.length > 27) return "The name must be 1 to 27 characters.";
  if (/[\/:\0]/.test(volname) || volname.startsWith(".")) return "The name cannot contain / or : and cannot start with a dot.";
  if (volname !== volname.trim()) return "The name cannot start or end with a space.";
  return null;
}

/** Returns a plain-language problem, or null when the request is acceptable. `hostFreeBytes` null = unknown (not checked). */
export function validateImageRequest(r: ImageRequest, hostFreeBytes: number | null): string | null {
  if (typeof r.path !== "string" || !r.path.startsWith("/")) return "Choose a full path for the disk image, starting with /.";
  if (r.path.includes("\0")) return "That path is not valid.";
  if (!r.path.toLowerCase().endsWith(IMAGE_EXT)) return `The image file name must end in ${IMAGE_EXT}.`;
  if (r.path.endsWith("/")) return "Choose a file name for the disk image.";
  if (!Number.isInteger(r.sizeGb)) return "The size must be a whole number of GB.";
  if (r.sizeGb < IMAGE_MIN_GB) return `The size must be at least ${IMAGE_MIN_GB} GB.`;
  if (r.sizeGb > IMAGE_MAX_GB) return `The size must be at most ${IMAGE_MAX_GB} GB.`;
  const nameProblem = validateVolname(r.volname);
  if (nameProblem) return nameProblem;
  if (hostFreeBytes !== null && r.sizeGb * GIB + IMAGE_HOST_RESERVE_GB * GIB > hostFreeBytes) {
    return `That drive has ${Math.floor(hostFreeBytes / GIB)} GB free. Choose a size of at most ${Math.max(0, Math.floor(hostFreeBytes / GIB) - IMAGE_HOST_RESERVE_GB)} GB.`;
  }
  return null;
}

export type ImageCreateResult = { ok: true; mountPoint: string; imagePath: string } | { ok: false; code: string; message: string };

// ---------------------------------------------------------------- resize

const SECTOR = 512;
/** Free space kept inside the image on a shrink, on top of what is stored. */
export const IMAGE_SHRINK_MARGIN_GB = 2;

export interface ImageLimits {
  /** Smallest size hdiutil can shrink the image to (bytes). */
  minBytes: number;
  /** Current size cap (bytes). */
  capBytes: number;
  /** Largest size hdiutil accepts (bytes). */
  maxBytes: number;
}

/** `hdiutil resize -limits` prints `min cur max` in 512-byte sectors. */
export function parseLimits(out: string): ImageLimits | null {
  const m = /(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(out.trim());
  if (!m) return null;
  return { minBytes: Number(m[1]) * SECTOR, capBytes: Number(m[2]) * SECTOR, maxBytes: Number(m[3]) * SECTOR };
}

export interface ResizeFacts {
  limits: ImageLimits;
  /** Bytes stored on the volume. */
  usedBytes: number;
  /** Bytes the image file takes on the host drive now. */
  fileBytes: number;
  /** Free bytes on the host drive; null = unknown. */
  hostFreeBytes: number | null;
}

export type ResizePlan = { ok: true; direction: "grow" | "shrink" | "same"; needsConfirm: boolean } | { ok: false; message: string };

/** Lowest cap (GB) a shrink may use: never below what hdiutil allows nor below what is stored plus a margin. */
export function minShrinkGb(f: Pick<ResizeFacts, "limits" | "usedBytes">): number {
  const need = Math.max(f.limits.minBytes, f.usedBytes + IMAGE_SHRINK_MARGIN_GB * GIB);
  return Math.ceil(need / GIB);
}

/** Pure decision for a resize request. Grow is plain; shrink needs `confirmShrink`. */
export function planResize(newGb: number, f: ResizeFacts, confirmShrink: boolean, minGb: number = IMAGE_MIN_GB): ResizePlan {
  if (!Number.isInteger(newGb)) return { ok: false, message: "The size must be a whole number of GB." };
  if (newGb < minGb) return { ok: false, message: `The size must be at least ${minGb} GB.` };
  if (newGb > IMAGE_MAX_GB) return { ok: false, message: `The size must be at most ${IMAGE_MAX_GB} GB.` };
  const target = newGb * GIB;
  // hdiutil reports a cap a few sectors under the nominal size (2 GB reads as 4194224 sectors): compare in whole GB.
  const cur = Math.round(f.limits.capBytes / GIB) * GIB;
  if (target === cur) return { ok: false, message: "The disk image already has that size." };
  if (target > cur) {
    if (target > f.limits.maxBytes) return { ok: false, message: "That size is larger than this disk image can be resized to." };
    const room = target - f.fileBytes + IMAGE_HOST_RESERVE_GB * GIB;
    if (f.hostFreeBytes !== null && room > f.hostFreeBytes) {
      const ok = Math.max(0, Math.floor((f.hostFreeBytes - IMAGE_HOST_RESERVE_GB * GIB + f.fileBytes) / GIB));
      return { ok: false, message: `The drive holding the image has ${Math.floor(f.hostFreeBytes / GIB)} GB free. Choose a size of at most ${ok} GB.` };
    }
    return { ok: true, direction: "grow", needsConfirm: false };
  }
  const floor = Math.max(minGb, minShrinkGb(f));
  if (newGb < floor) return { ok: false, message: `The image holds ${Math.ceil(f.usedBytes / GIB)} GB. It cannot be made smaller than ${floor} GB.` };
  if (!confirmShrink) return { ok: false, message: "Confirm the shrink to continue." };
  return { ok: true, direction: "shrink", needsConfirm: true };
}

export const capGb = (l: ImageLimits): number => Math.round(l.capBytes / GIB);

export type ImageStats = { volname: string; capGb: number; usedBytes: number; minGb: number; maxGb: number; fileBytes: number };
export type ImageOpResult = { ok: true } | { ok: false; code: string; message: string };
