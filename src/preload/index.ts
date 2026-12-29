import { contextBridge, ipcRenderer } from "electron";
import type { AwBridge, AuthState, BootstrapProgress, StorageProgress, WorkspaceInfo } from "../shared/types";

const bridge: AwBridge = {
  host: process.platform === "win32" ? "pc" : "mac",
  getState: () => ipcRenderer.invoke("aw:getState"),
  permissions: () => ipcRenderer.invoke("aw:permissions"),
  requestPermission: (key) => ipcRenderer.invoke("aw:permissionsRequest", key),
  permissionsSetupDone: () => ipcRenderer.invoke("aw:permissionsSetupDone"),
  login: (email, password) => ipcRenderer.invoke("aw:login", email, password),
  signup: (email, password) => ipcRenderer.invoke("aw:signup", email, password),
  startEmailCode: (email) => ipcRenderer.invoke("aw:startEmailCode", email),
  verifyEmailCode: (email, code) => ipcRenderer.invoke("aw:verifyEmailCode", email, code),
  startGoogleSignIn: () => ipcRenderer.invoke("aw:startGoogleSignIn"),
  pickWorkspace: (slug) => ipcRenderer.invoke("aw:pickWorkspace", slug),
  listWorkspaces: () => ipcRenderer.invoke("aw:listWorkspaces"),
  preflight: () => ipcRenderer.invoke("aw:preflight"),
  createLocalWorkspace: (name, storageRoot) => ipcRenderer.invoke("aw:createLocalWorkspace", name, storageRoot),
  storageInfo: (slug) => ipcRenderer.invoke("aw:storageInfo", slug),
  storageVolumes: () => ipcRenderer.invoke("aw:storageVolumes"),
  storageChooseFolder: () => ipcRenderer.invoke("aw:storageChooseFolder"),
  storageCheck: (slug, root) => ipcRenderer.invoke("aw:storageCheck", slug, root),
  storageMoves: () => ipcRenderer.invoke("aw:storageMoves"),
  storageMoveDismiss: (slug) => ipcRenderer.invoke("aw:storageMoveDismiss", slug),
  storageMove: (slug, root) => ipcRenderer.invoke("aw:storageMove", slug, root),
  storageDeletePrevious: (slug) => ipcRenderer.invoke("aw:storageDeletePrevious", slug),
  storageImageCheck: (req) => ipcRenderer.invoke("aw:storageImageCheck", req),
  storageImageCreate: (req) => ipcRenderer.invoke("aw:storageImageCreate", req),
  storageChooseImagePath: (defaultPath) => ipcRenderer.invoke("aw:storageChooseImagePath", defaultPath),
  storageEject: (slug) => ipcRenderer.invoke("aw:storageEject", slug),
  storageImageStats: (slug) => ipcRenderer.invoke("aw:storageImageStats", slug),
  storageImageResize: (slug, sizeGb, confirmShrink) => ipcRenderer.invoke("aw:storageImageResize", slug, sizeGb, confirmShrink),
  storageImageRename: (slug, name) => ipcRenderer.invoke("aw:storageImageRename", slug, name),
  onStorageProgress: (cb: (p: StorageProgress) => void) => {
    const listener = (_event: unknown, next: StorageProgress) => cb(next);
    ipcRenderer.on("aw:storage-progress", listener);
    return () => ipcRenderer.removeListener("aw:storage-progress", listener);
  },
  finishLocalSetup: (slug) => ipcRenderer.invoke("aw:finishLocalSetup", slug),
  upgradeLocalWorkspace: (slug) => ipcRenderer.invoke("aw:upgradeLocalWorkspace", slug),
  removeLocalWorkspace: (slug) => ipcRenderer.invoke("aw:removeLocalWorkspace", slug),
  stopLocalWorkspace: (slug) => ipcRenderer.invoke("aw:stopLocalWorkspace", slug),
  getBootstrapProgress: () => ipcRenderer.invoke("aw:getBootstrapProgress"),
  onBootstrapProgress: (cb: (p: BootstrapProgress) => void) => {
    const listener = (_event: unknown, next: BootstrapProgress) => cb(next);
    ipcRenderer.on("aw:bootstrap-progress", listener);
    return () => ipcRenderer.removeListener("aw:bootstrap-progress", listener);
  },
  onWorkspaceStatus: (cb: (row: WorkspaceInfo) => void) => {
    const listener = (_event: unknown, row: WorkspaceInfo) => cb(row);
    ipcRenderer.on("aw:workspace-status", listener);
    return () => ipcRenderer.removeListener("aw:workspace-status", listener);
  },
  onUpgradeRequested: (cb: (slug: string) => void) => {
    const listener = (_event: unknown, slug: string) => cb(slug);
    ipcRenderer.on("aw:request-upgrade", listener);
    return () => ipcRenderer.removeListener("aw:request-upgrade", listener);
  },
  takePendingUpgrade: (): Promise<string | null> => ipcRenderer.invoke("aw:takePendingUpgrade"),
  copyDiagnostics: () => ipcRenderer.invoke("aw:copyDiagnostics"),
  logout: () => ipcRenderer.invoke("aw:logout"),
  onStateChanged: (cb: (state: AuthState) => void) => {
    const listener = (_event: unknown, next: AuthState) => cb(next);
    ipcRenderer.on("aw:state-changed", listener);
    return () => ipcRenderer.removeListener("aw:state-changed", listener);
  },
};

contextBridge.exposeInMainWorld("aw", bridge);
