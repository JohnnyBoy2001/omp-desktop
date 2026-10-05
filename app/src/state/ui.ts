/** Shell UI state: GuiShell modals, overlay refcount (native browser pane parks while any overlay is up), panels. */
import { useEffect } from "react";
import { create } from "zustand";

export type Modal = "palette" | "newSession" | "settings";

type UiState = {
  modal: Modal | null;
  /** Text to prefill when the palette opens (e.g. "/rename "). */
  paletteSeed: string;
  /** Refcount of overlays opened by any slice (popups, menus, dialogs). */
  overlays: number;
  rightCollapsed: boolean;
};

const RIGHT_COLLAPSED_KEY = "omp.layout.rightCollapsed";

export const useUi = create<UiState>(() => ({
  modal: null,
  paletteSeed: "",
  overlays: 0,
  rightCollapsed: localStorage.getItem(RIGHT_COLLAPSED_KEY) === "1",
}));

export function openModal(modal: Modal, paletteSeed = ""): void {
  useUi.setState({ modal, paletteSeed });
}

export function closeModal(): void {
  useUi.setState({ modal: null, paletteSeed: "" });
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
