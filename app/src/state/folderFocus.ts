/**
 * Left-pane folder focus batch state (persisted to `localStorage`).
 * Lets the user focus on one or more folders while keeping hidden sessions alive and preserving the batch across toggles.
 */
import { create } from "zustand";
import {
  EMPTY_FOLDER_FOCUS,
  addFolderToFocus,
  focusSingleFolder,
  parseFolderFocus,
  removeFolderFromFocus,
  toggleFolderFocusActive,
  toggleFolderInFocus,
  type FolderFocusState,
} from "./folderFocusCore";

const FOCUS_STORAGE_KEY = "omp.groups.focus";
const CALLOUT_AUTO_HIDE_MS = 6500;

type FolderFocusStore = FolderFocusState & {
  /** Ephemeral pointing callout above the footer focus button after activating focus. */
  calloutVisible: boolean;
};

function loadInitial(): FolderFocusState {
  try {
    return parseFolderFocus(localStorage.getItem(FOCUS_STORAGE_KEY));
  } catch {
    return EMPTY_FOLDER_FOCUS;
  }
}

function save(state: FolderFocusState): void {
  try {
    if (state.folders.length === 0) localStorage.removeItem(FOCUS_STORAGE_KEY);
    else localStorage.setItem(FOCUS_STORAGE_KEY, JSON.stringify({ active: state.active, folders: state.folders }));
  } catch {
    // Ignore storage quota/unavailable errors.
  }
}

export const useFolderFocus = create<FolderFocusStore>(() => ({
  ...loadInitial(),
  calloutVisible: false,
}));

let calloutTimer: number | undefined;

function scheduleCalloutHide(): void {
  window.clearTimeout(calloutTimer);
  calloutTimer = window.setTimeout(() => {
    calloutTimer = undefined;
    useFolderFocus.setState({ calloutVisible: false });
  }, CALLOUT_AUTO_HIDE_MS);
}

function clearCalloutTimer(): void {
  window.clearTimeout(calloutTimer);
  calloutTimer = undefined;
}

function commit(next: FolderFocusState, showCallout: boolean): void {
  save(next);
  if (showCallout && next.active) {
    scheduleCalloutHide();
    useFolderFocus.setState({ ...next, calloutVisible: true });
  } else {
    clearCalloutTimer();
    useFolderFocus.setState({ ...next, calloutVisible: false });
  }
}

/** Focuses exclusively on `key`, replacing any prior batch, and shows the footer callout. */
export function focusFolder(key: string): void {
  commit(focusSingleFolder(key), true);
}

/** Adds `key` to the focus batch, activates focus, and shows the footer callout. */
export function addFolderToFocusBatch(key: string): void {
  commit(addFolderToFocus(useFolderFocus.getState(), key), true);
}

/** Removes `key` from the focus batch; deactivates focus if no folders remain. */
export function removeFolderFromFocusBatch(key: string): void {
  commit(removeFolderFromFocus(useFolderFocus.getState(), key), false);
}

/** Toggles `key` in/out of the focus batch (used by the footer folder picker). */
export function toggleFolderInFocusBatch(key: string): void {
  const prev = useFolderFocus.getState();
  const next = toggleFolderInFocus(prev, key);
  commit(next, !prev.active && next.active);
}

/** Toggles focus active/paused while keeping the saved batch intact. */
export function toggleFolderFocus(): void {
  commit(toggleFolderFocusActive(useFolderFocus.getState()), false);
}

/** Clears the saved focus batch and shows all folders. */
export function clearFolderFocusBatch(): void {
  commit(EMPTY_FOLDER_FOCUS, false);
}

/** Hides the footer pointing callout without changing focus state. */
export function dismissFolderFocusCallout(): void {
  clearCalloutTimer();
  useFolderFocus.setState({ calloutVisible: false });
}
