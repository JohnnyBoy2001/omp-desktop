/** Shell UI state: GuiShell modals, overlay refcount (native browser pane parks while any overlay is up), panels. */
import { useEffect } from "react";
import { create } from "zustand";
import type { WorktreePlacement } from "../panes/api";

export type Modal = "palette" | "newSession" | "settings" | "newWorktree" | "removeWorktree" | "speechSetup";

/**
 * The New worktree dialog's target: the folder whose menu opened it, its repository's main working tree, and the
 * placement folder (from `git_worktree_placements`) the new worktree goes in.
 */
export type WorktreeSource = { cwd: string; mainRoot: string; placement: WorktreePlacement };

type UiState = {
  modal: Modal | null;
  /** Text to prefill when the palette opens (e.g. "/rename "). */
  paletteSeed: string;
  /** Target of the open New worktree dialog. */
  worktreeSource: WorktreeSource | null;
  /** Target of the open Remove worktree dialog: the linked worktree's toplevel. */
  removeWorktreePath: string | null;
  /** Refcount of overlays opened by any slice (popups, menus, dialogs). */
  overlays: number;
  rightCollapsed: boolean;
  /** Live transcripts show only prompts and each turn's final reply (composer eye toggle). */
  transcriptCondensed: boolean;
};

const RIGHT_COLLAPSED_KEY = "omp.layout.rightCollapsed";
const TRANSCRIPT_CONDENSED_KEY = "omp.transcript.condensed";

export const useUi = create<UiState>(() => ({
  modal: null,
  paletteSeed: "",
  worktreeSource: null,
  removeWorktreePath: null,
  overlays: 0,
  rightCollapsed: localStorage.getItem(RIGHT_COLLAPSED_KEY) === "1",
  transcriptCondensed: localStorage.getItem(TRANSCRIPT_CONDENSED_KEY) === "1",
}));

const NO_TARGETS = { worktreeSource: null, removeWorktreePath: null };

export function openModal(modal: Exclude<Modal, "newWorktree" | "removeWorktree">, paletteSeed = ""): void {
  useUi.setState({ modal, paletteSeed, ...NO_TARGETS });
}

export function openNewWorktree(source: WorktreeSource): void {
  useUi.setState({ modal: "newWorktree", paletteSeed: "", ...NO_TARGETS, worktreeSource: source });
}

export function openRemoveWorktree(path: string): void {
  useUi.setState({ modal: "removeWorktree", paletteSeed: "", ...NO_TARGETS, removeWorktreePath: path });
}

export function closeModal(): void {
  useUi.setState({ modal: null, paletteSeed: "", ...NO_TARGETS });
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
  return useUi((s) => s.modal !== null || s.overlays > 0);
}

/** Marks an overlay as open while `active` (refcounted across all callers). */
export function useOverlay(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    useUi.setState((s) => ({ overlays: s.overlays + 1 }));
    return () => useUi.setState((s) => ({ overlays: Math.max(0, s.overlays - 1) }));
  }, [active]);
}
