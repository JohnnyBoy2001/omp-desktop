/**
 * Left-pane folder focus batch state (persisted to `localStorage`).
 * Drives the Workspace Rail and FolderMenu focus actions while keeping hidden sessions alive and preserving the saved batch.
 */
import { create } from "zustand";
import {
  EMPTY_FOLDER_FOCUS,
  addFolderToFocus,
  focusSingleFolder,
  parseFolderFocus,
  removeFolderFromFocus,
  setFolderFocusActiveState,
  toggleFolderFocusActive,
  toggleFolderInFocus,
  type FolderFocusState,
} from "./folderFocusCore";

const FOCUS_STORAGE_KEY = "omp.groups.focus";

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

export const useFolderFocus = create<FolderFocusState>(() => loadInitial());

function commit(next: FolderFocusState): void {
  save(next);
  useFolderFocus.setState(next);
}

/** Focuses exclusively on `key`, replacing any prior batch. */
export function focusFolder(key: string): void {
  commit(focusSingleFolder(key));
}

/** Adds `key` to the focus batch and activates focus. */
export function addFolderToFocusBatch(key: string): void {
  commit(addFolderToFocus(useFolderFocus.getState(), key));
}

/** Removes `key` from the focus batch; deactivates focus if no folders remain. */
export function removeFolderFromFocusBatch(key: string): void {
  commit(removeFolderFromFocus(useFolderFocus.getState(), key));
}

/** Toggles `key` in/out of the focus batch (Ctrl/Shift-click on rail tile or batch picker). */
export function toggleFolderInFocusBatch(key: string): void {
  commit(toggleFolderInFocus(useFolderFocus.getState(), key));
}

/** Toggles focus active/paused while keeping the saved batch intact. */
export function toggleFolderFocus(): void {
  commit(toggleFolderFocusActive(useFolderFocus.getState()));
}

/** Explicitly pauses or activates focus while keeping the saved batch intact. */
export function setFolderFocusActive(active: boolean): void {
  commit(setFolderFocusActiveState(useFolderFocus.getState(), active));
}

/** Clears the saved focus batch and shows all folders. */
export function clearFolderFocusBatch(): void {
  commit(EMPTY_FOLDER_FOCUS);
}
