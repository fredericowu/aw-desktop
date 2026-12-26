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

/** Returns a plain-language problem, or null when the request is acceptable. `hostFreeBytes` null = unknown (not checked). */
export function validateImageRequest(r: ImageRequest, hostFreeBytes: number | null): string | null {
  if (typeof r.path !== "string" || !r.path.startsWith("/")) return "Choose a full path for the disk image, starting with /.";
  if (r.path.includes("\0")) return "That path is not valid.";
  if (!r.path.toLowerCase().endsWith(IMAGE_EXT)) return `The image file name must end in ${IMAGE_EXT}.`;
  if (r.path.endsWith("/")) return "Choose a file name for the disk image.";
  if (!Number.isInteger(r.sizeGb)) return "The size must be a whole number of GB.";
  if (r.sizeGb < IMAGE_MIN_GB) return `The size must be at least ${IMAGE_MIN_GB} GB.`;
  if (r.sizeGb > IMAGE_MAX_GB) return `The size must be at most ${IMAGE_MAX_GB} GB.`;
  if (typeof r.volname !== "string" || r.volname.trim() === "" || r.volname.length > 27) return "The volume name must be 1 to 27 characters.";
  if (/[\/:\0]/.test(r.volname) || r.volname.startsWith(".")) return "The volume name cannot contain / or : and cannot start with a dot.";
  if (hostFreeBytes !== null && r.sizeGb * GIB + IMAGE_HOST_RESERVE_GB * GIB > hostFreeBytes) {
    return `That drive has ${Math.floor(hostFreeBytes / GIB)} GB free. Choose a size of at most ${Math.max(0, Math.floor(hostFreeBytes / GIB) - IMAGE_HOST_RESERVE_GB)} GB.`;
  }
  return null;
}

export type ImageCreateResult = { ok: true; mountPoint: string; imagePath: string } | { ok: false; code: string; message: string };
