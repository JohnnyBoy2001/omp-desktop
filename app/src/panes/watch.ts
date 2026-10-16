/**
 * File-change hub: one native watcher set (`fs_watch`) for the panel's roots, fanned out to the
 * Files and Changes views as absolute paths.
 */
import { listen } from "@tauri-apps/api/event";
import { fsApi } from "./api";
import type { FsChanged } from "./api";
import { joinPath } from "./paths";
import { cwdKey } from "../state";

export type FsChange = {
  /** Canonical watched root the change was observed under. */
  root: string;
  /** Absolute paths of changed (non-ignored) files/dirs. */
  paths: string[];
  /** Too many changes or dropped OS events: refresh everything under `root`. */
  overflow: boolean;
  /** Index/HEAD/refs changed. */
  git: boolean;
};

type Listener = (change: FsChange) => void;

const listeners = new Set<Listener>();
let listening = false;
let desiredKey = "";
let desiredRoots: string[] = [];
let requested: Promise<unknown> = Promise.resolve();

function ensureListening(): void {
  if (listening) return;
  listening = true;
  void listen<FsChanged>("panes:fs-changed", ({ payload }) => {
    const change: FsChange = {
      root: payload.root,
      paths: payload.paths.map((rel) => joinPath(payload.root, rel)),
      overflow: payload.overflow,
      git: payload.git,
    };
    for (const listener of listeners) listener(change);
  });
}

/**
 * Declares the complete set of roots to watch (idempotent; replaces the previous set). Roots that
 * contain another are collapsed so each change is reported once.
 */
export function setWatchedRoots(roots: string[]): void {
  ensureListening();
  const byKey = new Map<string, string>();
  for (const root of roots) if (!byKey.has(cwdKey(root))) byKey.set(cwdKey(root), root);
  const keys = [...byKey.keys()];
  const unique = [...byKey]
    .filter(([key]) => !keys.some((other) => other !== key && key.startsWith(`${other}\\`)))
    .map(([, root]) => root);
  const key = unique.map(cwdKey).sort().join("|");
  if (key === desiredKey) return;
  desiredKey = key;
  desiredRoots = unique;
  requested = requested.then(() => fsApi.watch(unique)).catch((err) => console.warn("fs_watch failed", err));
}

/**
 * Sends the declared roots again after the backend stopped some on its own (`git_worktree_remove` stops the watchers
 * inside the worktree it deletes); roots that no longer exist fail like any other `fs_watch`.
 */
export function redeclareWatchedRoots(): void {
  if (!desiredKey) return;
  const roots = desiredRoots;
  requested = requested.then(() => fsApi.watch(roots)).catch((err) => console.warn("fs_watch failed", err));
}

export function clearWatchedRoots(): void {
  desiredKey = "";
  desiredRoots = [];
  requested = requested.then(() => fsApi.unwatch()).catch(() => undefined);
}

export function subscribeFs(listener: Listener): () => void {
  ensureListening();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
