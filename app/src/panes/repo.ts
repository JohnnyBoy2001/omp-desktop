/** Git status per working directory, refreshed on demand, on file/git changes and after agent turns. */
import { useCallback, useSyncExternalStore } from "react";
import { errorMessage, gitApi } from "./api";
import type { GitStatus } from "./api";
import { relativeTo } from "./paths";
import { subscribeFs } from "./watch";

export type RepoSnapshot = {
  status: GitStatus | null;
  /** Incremented by every completed `git status` (views refetch derived data on it). */
  generation: number;
  loading: boolean;
  error: string | null;
};

/** Quiet period after a burst of file changes before re-running `git status`. */
const FS_DEBOUNCE_MS = 400;

class RepoController {
  #snapshot: RepoSnapshot = { status: null, generation: 0, loading: false, error: null };
  #listeners = new Set<() => void>();
  #inflight = false;
  #again = false;
  #timer: number | undefined;
  #stale = true;
  #unsubscribeFs: (() => void) | null = null;

  constructor(readonly cwd: string) {}

  get snapshot(): RepoSnapshot {
    return this.#snapshot;
  }

  /** Root changes are tracked under: the repository toplevel once known, else the cwd. */
  get root(): string {
    return this.#snapshot.status?.repoRoot ?? this.cwd;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    if (this.#listeners.size === 1) {
      this.#unsubscribeFs = subscribeFs((change) => {
        const relevant =
          change.overflow ||
          (change.git && relativeTo(change.root, this.root) !== null) ||
          change.paths.some((p) => relativeTo(this.root, p) !== null);
        if (relevant) this.refresh(FS_DEBOUNCE_MS);
      });
      if (this.#stale) this.refresh();
    }
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0) {
        this.#unsubscribeFs?.();
        this.#unsubscribeFs = null;
        clearTimeout(this.#timer);
        this.#stale = true;
      }
    };
  };

  /** Re-runs `git status` after `delayMs` (debounced); concurrent requests coalesce into one rerun. */
  refresh(delayMs = 0): void {
    clearTimeout(this.#timer);
    if (delayMs > 0) {
      this.#timer = setTimeout(() => this.refresh(0), delayMs);
      return;
    }
    if (this.#inflight) {
      this.#again = true;
      return;
    }
    this.#inflight = true;
    this.#stale = false;
    this.#set({ loading: true });
    gitApi
      .status(this.cwd)
      .then((status) => this.#set({ status, generation: this.#snapshot.generation + 1, loading: false, error: null }))
      .catch((err) => this.#set({ loading: false, error: errorMessage(err) }))
      .finally(() => {
        this.#inflight = false;
        if (this.#again) {
          this.#again = false;
          this.refresh();
        }
      });
  }

  #set(patch: Partial<RepoSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...patch };
    for (const listener of this.#listeners) listener();
  }
}

const controllers = new Map<string, RepoController>();

export function repoFor(cwd: string): RepoController {
  let controller = controllers.get(cwd.toLowerCase());
  if (!controller) controllers.set(cwd.toLowerCase(), (controller = new RepoController(cwd)));
  return controller;
}

const EMPTY: RepoSnapshot = { status: null, generation: 0, loading: false, error: null };
const noopSubscribe = () => () => undefined;

/** Live git status for `cwd` (null = no session cwd). Subscribing starts change tracking. */
export function useRepo(cwd: string | null): RepoSnapshot & { refresh: () => void } {
  const controller = cwd ? repoFor(cwd) : null;
  const snapshot = useSyncExternalStore(
    controller ? controller.subscribe : noopSubscribe,
    () => controller?.snapshot ?? EMPTY,
  );
  const refresh = useCallback(() => controller?.refresh(), [controller]);
  return { ...snapshot, refresh };
}
