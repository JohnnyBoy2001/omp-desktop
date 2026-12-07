/**
 * Pure folder-focus state transitions, tree filtering, and workspace rail helpers.
 * Kept DOM- and Zustand-free so `node --test` runs it directly.
 */

export type FolderFocusState = {
  /** Whether the sidebar currently hides folders outside `folders`. */
  active: boolean;
  /** Normalized folder keys (`cwdKey`) in the saved focus batch. */
  folders: string[];
};

export type FocusGroupLike<S = unknown> = {
  key: string;
  name: string;
  sessions: S[];
  children: FocusGroupLike<S>[];
};

export const EMPTY_FOLDER_FOCUS: FolderFocusState = { active: false, folders: [] };

/** Parses persisted JSON into a valid focus state; invalid or empty data falls back to inactive. */
export function parseFolderFocus(raw: string | null): FolderFocusState {
  if (!raw) return EMPTY_FOLDER_FOCUS;
  try {
    const parsed = JSON.parse(raw) as { active?: unknown; folders?: unknown };
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.folders)) return EMPTY_FOLDER_FOCUS;
    const seen = new Set<string>();
    const folders: string[] = [];
    for (const item of parsed.folders) {
      if (typeof item === "string" && item.length > 0 && !seen.has(item)) {
        seen.add(item);
        folders.push(item);
      }
    }
    if (folders.length === 0) return EMPTY_FOLDER_FOCUS;
    return { active: parsed.active === true, folders };
  } catch {
    return EMPTY_FOLDER_FOCUS;
  }
}

/** Replaces the focus batch with a single folder and activates focus. */
export function focusSingleFolder(key: string): FolderFocusState {
  return key ? { active: true, folders: [key] } : EMPTY_FOLDER_FOCUS;
}

/** Appends a folder to the focus batch (if absent) and activates focus. */
export function addFolderToFocus(state: FolderFocusState, key: string): FolderFocusState {
  if (!key) return state;
  const folders = state.folders.includes(key) ? state.folders : [...state.folders, key];
  return { active: true, folders };
}

/** Removes a folder from the focus batch; deactivates focus if the batch becomes empty. */
export function removeFolderFromFocus(state: FolderFocusState, key: string): FolderFocusState {
  const folders = state.folders.filter((k) => k !== key);
  return folders.length === 0 ? EMPTY_FOLDER_FOCUS : { active: state.active, folders };
}

/** Toggles membership of a folder in the batch; adding activates focus, removing the last deactivates it. */
export function toggleFolderInFocus(state: FolderFocusState, key: string): FolderFocusState {
  return state.folders.includes(key) ? removeFolderFromFocus(state, key) : addFolderToFocus(state, key);
}

/** Flips focus on/off while preserving the saved batch; no-op when the batch is empty. */
export function toggleFolderFocusActive(state: FolderFocusState): FolderFocusState {
  if (state.folders.length === 0) return EMPTY_FOLDER_FOCUS;
  return { active: !state.active, folders: state.folders };
}

/** Sets focus active/paused while preserving the saved batch; activating an empty batch stays inactive. */
export function setFolderFocusActiveState(state: FolderFocusState, active: boolean): FolderFocusState {
  if (state.folders.length === 0) return EMPTY_FOLDER_FOCUS;
  return { active, folders: state.folders };
}

/**
 * Filters grouped folders by the active focus batch.
 * Focusing a parent repo includes its nested linked worktrees; focusing a single linked worktree promotes it to top-level
 * so only that worktree shows.
 */
export function filterGroupsByFocus<G extends FocusGroupLike>(groups: G[], focus: FolderFocusState): G[] {
  if (!focus.active || focus.folders.length === 0) return groups;
  const set = new Set(focus.folders);
  const out: G[] = [];
  for (const group of groups) {
    if (set.has(group.key)) {
      out.push(group);
      continue;
    }
    for (const child of group.children) {
      if (set.has(child.key)) out.push(child as G);
    }
  }
  return out;
}

export type HiddenFolderBucket<S> = {
  key: string;
  name: string;
  sessions: S[];
};

/**
 * Returns every folder node (with its own sessions) currently hidden by focus mode.
 */
export function collectHiddenFolders<S>(
  groups: FocusGroupLike<S>[],
  focus: FolderFocusState,
): HiddenFolderBucket<S>[] {
  if (!focus.active || focus.folders.length === 0) return [];
  const set = new Set(focus.folders);
  const hidden: HiddenFolderBucket<S>[] = [];
  for (const group of groups) {
    if (set.has(group.key)) continue;
    if (group.sessions.length > 0) {
      hidden.push({ key: group.key, name: group.name, sessions: group.sessions });
    }
    for (const child of group.children) {
      if (!set.has(child.key) && child.sessions.length > 0) {
        hidden.push({ key: child.key, name: child.name, sessions: child.sessions });
      }
    }
  }
  return hidden;
}

/**
 * Derives a compact 1–2 character monogram for a workspace rail tile from a folder name.
 * Splits on `-`, `_`, `.`, and whitespace first; falls back to camelCase humps, then the first 2 characters.
 */
export function folderMonogram(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const parts = trimmed.split(/[-_.\s]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  const humps = trimmed.match(/[A-Z]/g);
  if (humps && humps.length >= 2) {
    return (humps[0] + humps[1]).toUpperCase();
  }
  return trimmed.slice(0, 2).toUpperCase();
}

/** Maximum characters allowed in a custom workspace rail folder abbreviation. */
export const FOLDER_ABBREV_MAX = 3;

/** Trims whitespace and caps a custom folder abbreviation to {@link FOLDER_ABBREV_MAX} Unicode code points. */
export function normalizeFolderAbbreviation(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return Array.from(trimmed).slice(0, FOLDER_ABBREV_MAX).join("");
}

/** Sanitizes persisted `folderAbbreviations` from untyped JSON; drops invalid or blank entries. */
export function sanitizeFolderAbbreviations(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || typeof value !== "string") continue;
    const norm = normalizeFolderAbbreviation(value);
    if (norm) out[key] = norm;
  }
  return out;
}

/** Returns the custom abbreviation for `key` when set, else falls back to {@link folderMonogram}. */
export function resolveFolderMonogram(
  name: string,
  key: string,
  custom?: Readonly<Record<string, string>>,
): string {
  const raw = custom?.[key];
  if (typeof raw === "string") {
    const norm = normalizeFolderAbbreviation(raw);
    if (norm) return norm;
  }
  return folderMonogram(name);
}

/**
 * Updates or clears `key` in a folder-abbreviation map. Returns `undefined` when the resulting map is empty so the
 * optional `settings.json` key can be omitted cleanly.
 */
export function setFolderAbbreviationInMap(
  current: Readonly<Record<string, string>> | undefined,
  key: string,
  raw: string,
): Record<string, string> | undefined {
  if (!key) return current && Object.keys(current).length > 0 ? { ...current } : undefined;
  const norm = normalizeFolderAbbreviation(raw);
  const next: Record<string, string> = { ...(current ?? {}) };
  if (norm) next[key] = norm;
  else delete next[key];
  return Object.keys(next).length > 0 ? next : undefined;
}
