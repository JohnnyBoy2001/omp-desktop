/** Right-panel UI state per session (active tab, open files, terminals), persisted across reloads. */
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { SessionRef } from "../host";
import type { DiffBase } from "./api";

export type TabId = "changes" | "files" | "terminal" | "raw" | "browser" | "pr";

/** Changes tab scope: the branch's net (pull request) diff, or uncommitted working-tree changes. */
export type ChangesScope = "branch" | "uncommitted";

/** An open editor file: `path` is relative to `root` (session cwd or repository root). */
export type EditorTabRef = { root: string; path: string };

export type SessionPanelState = {
  tab: TabId;
  files: {
    tabs: EditorTabRef[];
    /** `editorKey` of the active tab. */
    active: string | null;
    /** Expanded directory paths (relative to the session cwd). */
    expanded: string[];
    showIgnored: boolean;
    /** Tree width in px. */
    treeWidth: number;
  };
  changes: {
    base: DiffBase;
    selected: string | null;
    /** Unset until chosen, or decided once from the first branch result (sessions saved before scopes lack it). */
    scope?: ChangesScope;
  };
  /** Shell PTYs opened for this session, in tab order. */
  terminals: { ptyIds: number[]; active: number | null };
  /** Last use (ms) — bounds the persisted map. */
  touched: number;
};

const MAX_REMEMBERED_SESSIONS = 50;

export function editorKey(ref: EditorTabRef): string {
  return `${ref.root}|${ref.path}`;
}

function initialState(): SessionPanelState {
  return {
    tab: "changes",
    files: { tabs: [], active: null, expanded: [], showIgnored: false, treeWidth: 220 },
    changes: { base: "head", selected: null },
    terminals: { ptyIds: [], active: null },
    touched: Date.now(),
  };
}

type Store = {
  sessions: Record<string, SessionPanelState>;
  update: (key: string, fn: (state: SessionPanelState) => SessionPanelState) => void;
};

export const usePanesStore = create<Store>()(
  persist(
    (set) => ({
      sessions: {},
      update: (key, fn) =>
        set((store) => {
          const next = { ...fn(store.sessions[key] ?? initialState()), touched: Date.now() };
          const sessions = { ...store.sessions, [key]: next };
          const keys = Object.keys(sessions);
          if (keys.length > MAX_REMEMBERED_SESSIONS) {
            keys
              .sort((a, b) => sessions[a].touched - sessions[b].touched)
              .slice(0, keys.length - MAX_REMEMBERED_SESSIONS)
              .forEach((k) => delete sessions[k]);
          }
          return { sessions };
        }),
    }),
    {
      name: "omp-desktop:panes:v1",
      storage: createJSONStorage(() => localStorage),
      partialize: (store) => ({ sessions: store.sessions }),
    },
  ),
);

const DEFAULT_STATE = initialState();

export function usePanelState(key: string): SessionPanelState {
  return usePanesStore((store) => store.sessions[key] ?? DEFAULT_STATE);
}

export function updatePanel(key: string, fn: (state: SessionPanelState) => SessionPanelState): void {
  usePanesStore.getState().update(key, fn);
}

export function getPanelState(key: string): SessionPanelState {
  return usePanesStore.getState().sessions[key] ?? DEFAULT_STATE;
}

/** Panel state key of a session: live rows by instanceId, previous sessions by transcript path. */
export function panelKey(ref: SessionRef): string {
  return ref.kind === "live" ? `live:${ref.instanceId}` : `prev:${ref.path}`;
}

/** Switches a session's right panel to `tab` (the left pane's "Show terminal" opens Raw OMP). */
export function showPanelTab(ref: SessionRef, tab: TabId): void {
  updatePanel(panelKey(ref), (s) => ({ ...s, tab }));
}
