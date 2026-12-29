import type { ImageCreateResult, ImageOpResult, ImageRequest, ImageStats } from "./diskImage";
import type { PreflightResult } from "./preflight";
import type { FailureCode } from "./errorCopy";
export interface AwUser {
  id: number;
  email: string;
  is_active: boolean;
  memberships: Membership[];
  platform_role: string | null;
  is_aw_owner: boolean;
  glasses_workspace: string | null;
}

export interface Membership {
  workspace: string;
  role: string;
}

/** A row of GET /api/workspaces (subset of aw-backend's _serialize). */
export interface WorkspaceInfo {
  name: string;
  placement_driver: string;
  is_hosted: boolean;
  status: string;
  /** Host this row is bound to once the control plane registered it. */
  remote_host_id?: string | null;
  /** Local (desktop-managed) rows only: the name the user typed (`name` is the registry id). */
  display_name?: string;
  /** Local rows only: plain-language line for "starting" / "needs_attention" (never raw engine text). */
  detail?: string;
  /** Local rows only: the workspace runs an older core than the one bundled with this app (offer "Upgrade workspace"). */
  upgrade_available?: boolean;
}

/** GET /api/accounts/me — limits + local_count are added by aw-backend's
 * max_local_workspaces change; absent on an older backend. */
export interface AccountInfo {
  limits?: { max_workspaces?: number; max_local_workspaces?: number };
  local_count?: number;
}

/** Result of a call that can fail with a backend error: `code` is the
 * backend's `error` field (e.g. plan_limit_local_workspaces), `status` the
 * HTTP status. */
export interface ApiResult<T> {
  ok: boolean;
  data?: T;
  error?: string;
  code?: string;
  status?: number;
  limit?: number;
}

export interface WorkspaceListData {
  workspaces: WorkspaceInfo[];
  account: AccountInfo | null;
}

export type AuthStage =
  | "splash"
  | "login"
  | "signup"
  | "forgot-password"
  | "picker"
  | "loading-workspace"
  | "error";

export interface AuthState {
  stage: AuthStage;
  user: AwUser | null;
  error: string | null;
  apex: string;
  /** Last failed workspace open; the picker shows it with a Retry. */
  openError?: { slug: string; message: string } | null;
  /** Session could not be persisted to the Keychain (in-memory only). */
  storageWarning?: string | null;
}

export interface SessionResult {
  ok: boolean;
  user?: AwUser;
  error?: string;
}

/** Renderer-facing bridge exposed on `window.aw` by the preload script.
 * Every call is forwarded to the main process over ipcRenderer.invoke —
 * the renderer never talks to aw-backend directly (see SKILL note on the
 * SameSite cookie gotcha: a renderer-origin fetch silently drops it). */
export interface AwBridge {
  /** Live macOS permission rows plus whether the one-time guided step should be offered. Never prompts. */
  permissions?(): Promise<{ snapshot: import("./permissions").PermissionsSnapshot; setupNeeded: boolean }>;
  /** Re-fire a prompt or open the matching System Settings pane; user-initiated only. */
  requestPermission?(key: import("./permissions").PermissionKey): Promise<{ status: number; body: Record<string, unknown> }>;
  /** The guided step was answered or skipped: do not offer it again. */
  permissionsSetupDone?(): Promise<void>;
  /** Which kind of computer this is, for copy only ("this Mac" / "this PC"). Absent = mac. */
  host?: "mac" | "pc";
  getState(): Promise<AuthState>;
  login(email: string, password: string): Promise<SessionResult>;
  signup(email: string, password: string): Promise<SessionResult>;
  startEmailCode(email: string): Promise<{ ok: boolean; error?: string }>;
  verifyEmailCode(email: string, code: string): Promise<SessionResult>;
  startGoogleSignIn(): Promise<{ ok: boolean; error?: string }>;
  pickWorkspace(slug: string): Promise<{ ok: boolean; error?: string }>;
  listWorkspaces(): Promise<ApiResult<WorkspaceListData>>;
  /** Silent host check (nothing is installed or started). `ok:false` carries plain-language copy. */
  preflight(): Promise<PreflightResult>;
  /** Cap check (main process) + register a standalone local workspace + bring it up.
   * 402 `plan_limit_local_workspaces` when the signed-in user is at the cap. */
  createLocalWorkspace(name: string, storageRoot?: string): Promise<ApiResult<WorkspaceInfo>>;
  /** Storage location (per workspace). Absent on older test bridges. */
  storageInfo?(slug: string): Promise<StorageInfo | null>;
  storageVolumes?(): Promise<StorageVolume[]>;
  /** Native folder picker; null when cancelled. */
  storageChooseFolder?(): Promise<string | null>;
  /** Dry-run checks for a destination; slug null = a workspace about to be created. */
  storageCheck?(slug: string | null, root: string): Promise<StorageCheck>;
  /** Move one workspace's data (null = back to the default disk). Resolves when the workspace is running again. */
  storageMove?(slug: string, root: string | null): Promise<ApiResult<{ location: "default" | "external" }>>;
  /** Explicit delete of the copies a move kept. */
  storageDeletePrevious?(slug: string): Promise<ApiResult<{ removed: number }>>;
  /** APFS disk image on a non-APFS drive (macOS). Dry-run of the form: null = acceptable. */
  storageImageCheck?(req: ImageRequest): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
  /** Create the sparse image and mount it; the picker then runs the normal checks on the mount point. */
  storageImageCreate?(req: ImageRequest): Promise<ImageCreateResult>;
  /** Native save dialog for the image file; null when cancelled. */
  storageChooseImagePath?(defaultPath: string): Promise<string | null>;
  /** Stop the workspaces on this workspace's disk image, then eject it. */
  storageEject?(slug: string): Promise<ApiResult<null>>;
  /** Cap, stored bytes and shrink floor of the workspace's disk image (null = not on a mounted image). */
  storageImageStats?(slug: string): Promise<ImageStats | null>;
  /** Resize the workspace's disk image. Stops the workspaces on it first, never forces. A shrink needs `confirmShrink`. */
  storageImageResize?(slug: string, sizeGb: number, confirmShrink: boolean): Promise<ImageOpResult>;
  /** Rename the volume of the workspace's mounted disk image (nothing on it running). */
  storageImageRename?(slug: string, name: string): Promise<ImageOpResult>;
  storageMoves?(): Promise<StorageMoveState[]>;
  storageMoveDismiss?(slug: string): Promise<null>;
  onStorageProgress?(cb: (p: StorageProgress) => void): () => void;
  /** Start (or resume / retry) an existing local workspace and open it. Never creates one. */
  finishLocalSetup(slug: string): Promise<ApiResult<null>>;
  /** Explicit, user-confirmed in-place upgrade of one local workspace to the bundled core (data and apps preserved, rolled back on failure). Progress arrives as a `kind: "upgrade"` bootstrap progress. */
  upgradeLocalWorkspace(slug: string): Promise<ApiResult<null>>;
  /** Delete a local workspace and everything it owns (machine, containers, data, registry entry). */
  removeLocalWorkspace(slug: string): Promise<ApiResult<null>>;
  /** Stop one running local workspace (machine and containers; data kept, app and other workspaces untouched). */
  stopLocalWorkspace?(slug: string): Promise<ApiResult<null>>;
  getBootstrapProgress(): Promise<BootstrapProgress | null>;
  /** Settings > About asked to upgrade `slug`: open the confirm modal (nothing runs until the user confirms). Optional for older test bridges. */
  takePendingUpgrade?(): Promise<string | null>;
  onUpgradeRequested?(cb: (slug: string) => void): () => void;
  onBootstrapProgress(cb: (p: BootstrapProgress) => void): () => void;
  /** Recent diagnostics text for support, copied to the clipboard by main. Resolves false if there is nothing to copy. */
  copyDiagnostics(): Promise<boolean>;
  logout(): Promise<void>;
  /** A local workspace changed status (supervisor recovery); main sends the updated local row (no hosted API call needed). */
  onWorkspaceStatus(cb: (row: WorkspaceInfo) => void): () => void;
  onStateChanged(cb: (state: AuthState) => void): () => void;
}

export interface StorageInfo {
  supported: boolean;
  location: "default" | "external";
  root: string | null;
  /** false when the drive is missing: the workspace will refuse to start until it is back. */
  available: boolean;
  reason: string | null;
  previous: { paths: string[]; at: string } | null;
  defaultFreeBytes: number | null;
  /** Present when the workspace lives on an APFS disk image. */
  image?: { path: string; mounted: boolean; volname?: string } | null;
}
export interface StorageVolume {
  name: string;
  path: string;
  freeBytes: number | null;
  fsType: string | null;
  allowed: boolean;
  /** Set when the volume is an AW disk image: the name of the drive that holds the image file. */
  image?: { hostName: string };
}
export type StorageCheck = { ok: true; freeBytes: number | null; fsType: string | null; neededBytes: number } | { ok: false; code: string; message: string };
export interface StorageProgress {
  slug: string;
  phase: "checking" | "stopping" | "copying" | "verifying" | "switching" | "starting";
  doneBytes?: number;
  totalBytes?: number;
}

/** Main-process view of a storage move, for the workspace list. Survives closing the window. */
export interface StorageMoveState {
  slug: string;
  /** Folder the data is moving to; null = back to the default disk. */
  target: string | null;
  status: "running" | "done" | "failed";
  phase: StorageProgress["phase"];
  /** Bytes of the current phase; null outside copying/verifying. */
  doneBytes: number | null;
  totalBytes: number | null;
  percent: number | null;
  rateBytesPerSec: number | null;
  etaSec: number | null;
  elapsedSec: number;
  /** Result text once status is done/failed. */
  message: string | null;
  code: string | null;
  restored: boolean | null;
}

export type BootstrapStepId = "machine" | "image" | "postgres" | "redis" | "workspace" | "running";

export interface BootstrapProgress {
  slug: string;
  /** "upgrade" = an in-place core upgrade (absent = normal setup). Drives the modal copy only. */
  kind?: "upgrade";
  phase: "running" | "failed" | "done";
  step: BootstrapStepId | null;
  done: BootstrapStepId[];
  /** Last log lines, secrets redacted. */
  lines: string[];
  /** Plain-language message only; raw detail is in the diagnostics log. */
  error?: string;
  errorCode?: FailureCode;
  failedStep?: BootstrapStepId;
}
