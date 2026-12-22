/** macOS privacy grants AW Desktop asks for, both held by the AWInput helper (card 43e5bf3b). */
export type PermissionKey = "accessibility" | "screen";
export type PermissionStatus = "granted" | "missing" | "unknown";

export interface PermissionRow {
  key: PermissionKey;
  label: string;
  /** Why it is asked for, in plain words. Shown before any request. */
  purpose: string;
  /** The component that actually uses the grant. */
  component: "AWInput";
  status: PermissionStatus;
}

export interface PermissionsSnapshot {
  /** false off macOS or when the helper is not part of this build: nothing to show or request. */
  supported: boolean;
  rows: PermissionRow[];
  /** Plain-language reason when every row is unknown. */
  reason?: "helper_unavailable" | "unsupported_platform";
}

export const PERMISSION_KEYS: readonly PermissionKey[] = ["accessibility", "screen"];

export const PERMISSION_COPY: Record<PermissionKey, { label: string; purpose: string }> = {
  accessibility: {
    label: "Accessibility",
    purpose: "Lets AW Desktop's input helper click and type for you when you ask it to.",
  },
  screen: {
    label: "Screen & System Audio Recording",
    purpose: "Lets AW Desktop's input helper see your screen when you ask it to.",
  },
};

export const isPermissionKey = (v: unknown): v is PermissionKey => v === "accessibility" || v === "screen";
