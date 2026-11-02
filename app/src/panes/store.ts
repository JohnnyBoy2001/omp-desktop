/** Right-panel UI state per session (active tab, open files, terminals), persisted across reloads. */
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { RestoreReport, SessionRef } from "../host";
import type { DiffBase } from "./api";

export type TabId = "changes" | "files" | "terminal" | "todos" | "raw" | "browser" | "pr";

/** Changes tab scope: the branch's net (pull request) diff, or uncommitted working-tree changes. */
export type ChangesScope = "branch" | "uncommitted";

/** Explicit Changes viewer layout, shared by Branch and Uncommitted. */
export type ChangeViewMode = "split" | "inline" | "file";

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
    /** Older saved sessions default to side by side. */
    view?: ChangeViewMode;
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

/**
 * Moves a session's panel state to another key (e.g. a `starting` row's `live:pty:<id>` once it is registered). With
 * `overwrite: false` an existing target wins and the source is dropped. No-op (and no persist write) without a source.
 */
export function movePanel(from: string, to: string, { overwrite }: { overwrite: boolean }): void {
  if (from === to || !usePanesStore.getState().sessions[from]) return;
  usePanesStore.setState((store) => {
    const { [from]: state, ...sessions } = store.sessions;
    if (overwrite || !sessions[to]) sessions[to] = state;
    return { sessions };
  });
}

/**
 * Upgrade restore (`host.restore`), one pass: rewrites every panel's terminal ids from the previous host run to the
 * restored shells (unrestored old ids are dropped; new ids start at `firstPtyId`), and moves each old omp panel to its
 * restored session, the session already live, its transcript, or drops it when there is nothing to show.
 */
export function remapForRestore(report: RestoreReport): void {
  const shells = new Map<number, number>();
  for (const e of report.entries) if (e.kind === "shell" && e.newPtyId !== null) shells.set(e.oldPtyId, e.newPtyId);
  const mapId = (id: number): number | null => shells.get(id) ?? (id < report.firstPtyId ? null : id);

  const moves: { from: string; to: string | null; overwrite: boolean }[] = [];
  for (const e of report.entries) {
    if (e.kind !== "omp" || !e.oldInstanceId) continue;
    const from = `live:${e.oldInstanceId}`;
    if (e.outcome === "resumed" && e.newPtyId !== null) {
      moves.push({ from, to: `live:pty:${e.newPtyId}`, overwrite: true });
    } else if (e.outcome === "alreadyLive" && e.instanceId) {
      moves.push({ from, to: `live:${e.instanceId}`, overwrite: false });
    } else if ((e.outcome === "skipped" || e.outcome === "failed") && e.sessionFile) {
      moves.push({ from, to: `prev:${e.sessionFile}`, overwrite: false });
    } else {
      moves.push({ from, to: null, overwrite: false });
    }
  }

  usePanesStore.setState((store) => {
    const sessions: Record<string, SessionPanelState> = {};
    for (const [key, state] of Object.entries(store.sessions)) {
      const { ptyIds, active } = state.terminals;
      const next = ptyIds.map(mapId).filter((id): id is number => id !== null);
      const mappedActive = active === null ? null : mapId(active);
      const nextActive = mappedActive !== null && next.includes(mappedActive) ? mappedActive : (next[0] ?? null);
      const same = next.length === ptyIds.length && next.every((id, i) => id === ptyIds[i]) && nextActive === active;
      sessions[key] = same ? state : { ...state, terminals: { ptyIds: next, active: nextActive } };
    }
    const moved = new Map(moves.map((m) => [m.from, sessions[m.from]]));
    for (const { from } of moves) delete sessions[from];
    for (const { from, to, overwrite } of moves) {
      const state = moved.get(from);
      if (state && to && (overwrite || !sessions[to])) sessions[to] = state;
    }
    return { sessions };
  });
}

/** Switches a session's right panel to `tab` (the left pane's "Show terminal" opens Raw OMP). */
export function showPanelTab(ref: SessionRef, tab: TabId): void {
  updatePanel(panelKey(ref), (s) => ({ ...s, tab }));
}
