/** Shell UI state: GuiShell modals, overlay refcount (native browser pane parks while any overlay is up), panels. */
import { useEffect } from "react";
import { create } from "zustand";
import type { LiveSession } from "../host";
import type { WorktreePlacement } from "../panes/api";

export type Modal =
  | "palette"
  | "newSession"
  | "settings"
  | "newWorktree"
  | "removeWorktree"
  | "renameSession"
  | "renameFolderAbbrev"
  | "endSession"
  | "swapProfile"
  | "phoneLink"
  | "speechSetup"
  | "login"
  | "logout"
  | "mcp"
  | "sessionInspector"
  | "feedback";
/**
 * The New worktree dialog's target: the folder whose menu opened it, its repository's main working tree, and the
 * placement folder (from `git_worktree_placements`) the new worktree goes in.
 */
export type WorktreeSource = { cwd: string; mainRoot: string; placement: WorktreePlacement };

/** Target of the open Rename folder label dialog (workspace rail tile). */
export type FolderAbbrevSource = { key: string; name: string; cwd: string };

export type InspectorTab = "context" | "tools" | "jobs";
export type InspectorSource = { session: LiveSession; tab: InspectorTab };
export type SwapProfileSource = { session: LiveSession; targetProfile: string };
export type LoginSource = { session: LiveSession; initialProvider?: string };

export type SettingsTab =
  | "appearance"
  | "notifications"
  | "speech"
  | "keys"
  | "models"
  | "usage"
  | "tools"
  | "network"
  | "host"
  | "updates";

type UiState = {
  modal: Modal | null;
  /** Snapshot of the live session targeted by the open Rename dialog. */
  renameSource: LiveSession | null;
  /** Target of the open Rename folder label dialog. */
  folderAbbrevSource: FolderAbbrevSource | null;
  /** Snapshot of the busy live session targeted by the End session confirmation. */
  endSource: LiveSession | null;
  /** Snapshot + target profile for the Swap profile confirmation dialog. */
  swapProfileSource: SwapProfileSource | null;
  /** Snapshot of the live session targeted by the open Open on phone dialog. */
  phoneSource: LiveSession | null;
  /** Snapshot + active tab for the Session inspector modal (`/context`, `/tools`, `/jobs`). */
  inspectorSource: InspectorSource | null;
  /** Snapshot + optional initial provider for the `/login` modal. */
  loginSource: LoginSource | null;
  /** Snapshot + optional initial provider for the `/logout` modal. */
  logoutSource: LoginSource | null;
  /** Snapshot of the live session targeted by the `/mcp` modal. */
  mcpSource: LiveSession | null;
  /** Target of the open New worktree dialog. */
  worktreeSource: WorktreeSource | null;
  /** Target of the open Remove worktree dialog: the linked worktree's toplevel. */
  removeWorktreePath: string | null;
  /** Refcount of overlays opened by any slice (popups, menus, dialogs). */
  overlays: number;
  rightCollapsed: boolean;
  /** Live transcripts show only prompts and each turn's final reply (composer eye toggle). */
  transcriptCondensed: boolean;
  /** Tab the Settings dialog opens on; null = its own choice (Updates when one is pending, else General). */
  settingsTab: SettingsTab | null;
  /** Live session whose catalog Settings → Models previews first (the picker that opened it). */
  modelSource: string | null;
  /**
   * Model visibility proposal shown in the review dialog (above any other dialog; key handling treats it as a
   * GuiShell modal). Independent of `modal`, so a proposal never replaces the dialog the user is in.
   */
  visibilityReview: string | null;
};

const RIGHT_COLLAPSED_KEY = "omp.layout.rightCollapsed";
const TRANSCRIPT_CONDENSED_KEY = "omp.transcript.condensed";

export const useUi = create<UiState>(() => ({
  modal: null,
  renameSource: null,
  folderAbbrevSource: null,
  endSource: null,
  swapProfileSource: null,
  phoneSource: null,
  inspectorSource: null,
  loginSource: null,
  logoutSource: null,
  mcpSource: null,
  worktreeSource: null,
  removeWorktreePath: null,
  overlays: 0,
  rightCollapsed: localStorage.getItem(RIGHT_COLLAPSED_KEY) === "1",
  transcriptCondensed: localStorage.getItem(TRANSCRIPT_CONDENSED_KEY) === "1",
  settingsTab: null,
  modelSource: null,
  visibilityReview: null,
}));

const NO_TARGETS = {
  worktreeSource: null,
  removeWorktreePath: null,
  renameSource: null,
  folderAbbrevSource: null,
  endSource: null,
  swapProfileSource: null,
  phoneSource: null,
  inspectorSource: null,
  loginSource: null,
  logoutSource: null,
  mcpSource: null,
  settingsTab: null,
  modelSource: null,
};

export function openModal(
  modal: Exclude<Modal, "newWorktree" | "removeWorktree" | "renameSession" | "renameFolderAbbrev" | "endSession" | "swapProfile" | "phoneLink" | "sessionInspector" | "login" | "logout" | "mcp">,
): void {
  useUi.setState({ modal, ...NO_TARGETS });
}

/** Opens Settings → Models (model visibility), previewing `instanceId`'s catalog when it is a live session. */
export function openModelVisibility(instanceId: string | null): void {
  useUi.setState({ modal: "settings", ...NO_TARGETS, settingsTab: "models", modelSource: instanceId });
}

/** Opens Settings directly on the Updates tab. */
export function openUpdates(): void {
  useUi.setState({ modal: "settings", ...NO_TARGETS, settingsTab: "updates" });
}

/** Opens Settings directly on `tab`. */
export function openSettingsTab(tab: SettingsTab): void {
  useUi.setState({ modal: "settings", ...NO_TARGETS, settingsTab: tab });
}

export function openNewWorktree(source: WorktreeSource): void {
  useUi.setState({ modal: "newWorktree", ...NO_TARGETS, worktreeSource: source });
}

export function openRemoveWorktree(path: string): void {
  useUi.setState({ modal: "removeWorktree", ...NO_TARGETS, removeWorktreePath: path });
}

export function openRenameSession(session: LiveSession): void {
  useUi.setState({ modal: "renameSession", ...NO_TARGETS, renameSource: session });
}

export function openRenameFolderAbbrev(source: FolderAbbrevSource): void {
  useUi.setState({ modal: "renameFolderAbbrev", ...NO_TARGETS, folderAbbrevSource: source });
}

export function openEndSession(session: LiveSession): void {
  useUi.setState({ modal: "endSession", ...NO_TARGETS, endSource: session });
}

export function openSwapProfile(source: SwapProfileSource): void {
  useUi.setState({ modal: "swapProfile", ...NO_TARGETS, swapProfileSource: source });
}

export function openPhoneLink(session: LiveSession): void {
  useUi.setState({ modal: "phoneLink", ...NO_TARGETS, phoneSource: session });
}

export function openSessionInspector(session: LiveSession, tab: InspectorTab): void {
  useUi.setState({ modal: "sessionInspector", ...NO_TARGETS, inspectorSource: { session, tab } });
}

export function openLoginDialog(session: LiveSession, initialProvider?: string): void {
  useUi.setState({ modal: "login", ...NO_TARGETS, loginSource: { session, initialProvider } });
}

export function openLogoutDialog(session: LiveSession, initialProvider?: string): void {
  useUi.setState({ modal: "logout", ...NO_TARGETS, logoutSource: { session, initialProvider } });
}

export function openMcpDialog(session: LiveSession): void {
  useUi.setState({ modal: "mcp", ...NO_TARGETS, mcpSource: session });
}

export function closeModal(): void {
  useUi.setState({ modal: null, ...NO_TARGETS });
}

export function setRightCollapsed(collapsed: boolean): void {
  localStorage.setItem(RIGHT_COLLAPSED_KEY, collapsed ? "1" : "0");
  useUi.setState({ rightCollapsed: collapsed });
}

export function toggleRightPanel(): void {
  setRightCollapsed(!useUi.getState().rightCollapsed);
}

export function useRightPanelCollapsed(): boolean {
  return useUi((s) => s.rightCollapsed);
}

export function setTranscriptCondensed(condensed: boolean): void {
  localStorage.setItem(TRANSCRIPT_CONDENSED_KEY, condensed ? "1" : "0");
  useUi.setState({ transcriptCondensed: condensed });
}

export function toggleTranscriptCondensed(): void {
  setTranscriptCondensed(!useUi.getState().transcriptCondensed);
}

export function useTranscriptCondensed(): boolean {
  return useUi((s) => s.transcriptCondensed);
}

/** True while any palette, modal, menu or popup overlay is open. */
export function useOverlayActive(): boolean {
  return useUi((s) => s.modal !== null || s.visibilityReview !== null || s.overlays > 0);
}

/** Marks an overlay as open while `active` (refcounted across all callers). */
export function useOverlay(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    useUi.setState((s) => ({ overlays: s.overlays + 1 }));
    return () => useUi.setState((s) => ({ overlays: Math.max(0, s.overlays - 1) }));
  }, [active]);
}
