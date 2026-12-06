/**
 * Left-pane folder groups. Sessions group by exact cwd; a folder inside a linked git worktree nests under a group for
 * its repository's main working tree. Git facts come from `git_worktree_info`, fetched once per folder.
 */
import { create } from "zustand";
import type { LiveSession } from "../host";
import { inTauri } from "../host/platform";
import { gitApi } from "../panes/api";
import type { WorktreeInfo } from "../panes/api";
import { useFolderFocus } from "./folderFocus";
import { filterGroupsByFocus } from "./folderFocusCore";
import { baseName, cwdKey, useSessions } from "./sessions";

/** Git facts per folder (`cwdKey`). A folder's repository doesn't change under a live session: never refetched. */
export const useWorktreeInfo = create<{ info: Record<string, WorktreeInfo> }>(() => ({ info: {} }));

const NOT_A_REPO: WorktreeInfo = { toplevel: null, mainRoot: null, linked: false };
const pending = new Set<string>();

/** Looks up the folders not seen yet in one batched call; failures count as "not a repository". */
function requestInfo(live: LiveSession[]): void {
  const { info } = useWorktreeInfo.getState();
  const wanted = new Map<string, string>();
  for (const s of live) {
    const cwd = s.bridge?.cwd ?? s.cwd;
    const key = cwdKey(cwd);
    if (cwd && !(key in info) && !pending.has(key)) wanted.set(key, cwd);
  }
  if (wanted.size === 0) return;
  const keys = [...wanted.keys()];
  for (const key of keys) pending.add(key);
  const lookup = inTauri ? gitApi.worktreeInfo([...wanted.values()]) : Promise.resolve([]);
  void lookup
    .catch((err: unknown) => {
      console.warn("git_worktree_info failed", err);
      return [] as WorktreeInfo[];
    })
    .then((found) => {
      for (const key of keys) pending.delete(key);
      const next = Object.fromEntries(keys.map((key, i) => [key, found[i] ?? NOT_A_REPO]));
      useWorktreeInfo.setState((s) => ({ info: { ...s.info, ...next } }));
    });
}

/** Fetches git facts for every new session folder; call once. */
export function initWorktreeInfo(): void {
  useSessions.subscribe((state, prev) => {
    if (state.live !== prev.live) requestInfo(state.live);
  });
  requestInfo(useSessions.getState().live);
}

export type SessionGroup = {
  key: string;
  cwd: string;
  name: string;
  /** Sessions whose cwd is exactly this folder. */
  sessions: LiveSession[];
  /** Folders inside this repository's linked worktrees (only on a main working tree's group). */
  children: SessionGroup[];
  /** Git facts of the folder; `undefined` until looked up. */
  git: WorktreeInfo | undefined;
};

/**
 * Groups by exact cwd. A folder inside a linked worktree becomes a child of its main working tree's group, which exists
 * even when no session runs there. Groups sort by folder name then path, sessions by start time (stable for Ctrl+1..9).
 */
export function groupSessions(live: LiveSession[], worktrees: Readonly<Record<string, WorktreeInfo>>): SessionGroup[] {
  const groups = new Map<string, SessionGroup>();
  for (const s of live) {
    const cwd = s.bridge?.cwd ?? s.cwd;
    const key = cwdKey(cwd);
    let group = groups.get(key);
    if (!group) {
      groups.set(key, (group = { key, cwd, name: baseName(cwd), sessions: [], children: [], git: worktrees[key] }));
    }
    group.sessions.push(s);
  }
  // A linked worktree's main working tree gets a group even when no session runs there.
  for (const group of [...groups.values()]) {
    const mainRoot = group.git?.linked ? group.git.mainRoot : null;
    if (!mainRoot || groups.has(cwdKey(mainRoot))) continue;
    const key = cwdKey(mainRoot);
    const git: WorktreeInfo = { toplevel: mainRoot, mainRoot, linked: false };
    groups.set(key, { key, cwd: mainRoot, name: baseName(mainRoot), sessions: [], children: [], git });
  }
  const sorted = [...groups.values()].sort(
    (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.key.localeCompare(b.key),
  );
  const top: SessionGroup[] = [];
  for (const group of sorted) {
    group.sessions.sort((a, b) => a.startedAt - b.startedAt || a.instanceId.localeCompare(b.instanceId));
    const mainRoot = group.git?.linked ? group.git.mainRoot : null;
    const parent = mainRoot ? groups.get(cwdKey(mainRoot)) : undefined;
    // One level only: a parent that claims to be linked itself (stale facts) never adopts.
    if (parent && parent !== group && !parent.git?.linked) parent.children.push(group);
    else top.push(group);
  }
  return top;
}

/** Sessions in visual order: each group's own sessions, then its child groups'. */
export function flattenGroups(groups: SessionGroup[]): LiveSession[] {
  return groups.flatMap((g) => [...g.sessions, ...flattenGroups(g.children)]);
}

/** Live sessions in left-pane order (Ctrl+1..9, next/previous session). */
export function orderedSessions(): LiveSession[] {
  const groups = groupSessions(useSessions.getState().live, useWorktreeInfo.getState().info);
  return flattenGroups(filterGroupsByFocus(groups, useFolderFocus.getState()));
}
