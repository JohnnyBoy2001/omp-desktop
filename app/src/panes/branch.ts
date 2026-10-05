/**
 * Branch scope of the Changes tab: the branch's net (pull request) diff against its base, the open
 * PR (best-effort, never blocking), the per-repository base override and the explicit Fetch.
 */
import { useEffect, useSyncExternalStore } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { errorMessage, gitApi } from "./api";
import type { BranchChanges, PrLookup } from "./api";
import type { ChangesScope } from "./store";
import { cwdKey } from "../state";

type BaseStore = { bases: Record<string, string>; set: (repoRoot: string, base: string | null) => void };

/** Base override per repository (`origin/develop`) picked in the base picker; absent = automatic. */
const useBaseStore = create<BaseStore>()(
  persist(
    (set) => ({
      bases: {},
      set: (repoRoot, base) =>
        set((store) => {
          const bases = { ...store.bases };
          if (base) bases[cwdKey(repoRoot)] = base;
          else delete bases[cwdKey(repoRoot)];
          return { bases };
        }),
    }),
    {
      name: "omp-desktop:panes:bases:v1",
      storage: createJSONStorage(() => localStorage),
      partialize: (store) => ({ bases: store.bases }),
    },
  ),
);

export function useBaseOverride(repoRoot: string): string | null {
  return useBaseStore((store) => store.bases[cwdKey(repoRoot)] ?? null);
}

/** Sets (or with `null` clears) the repository's base override and recomputes its branch diff. */
export function setBaseOverride(repoRoot: string, base: string | null): void {
  useBaseStore.getState().set(repoRoot, base);
  branchFor(repoRoot).refresh();
}

export type BranchSnapshot = {
  changes: BranchChanges | null;
  loading: boolean;
  error: string | null;
  /** Incremented by every completed branch diff (the open file's diff refetches on it). */
  generation: number;
  pr: PrLookup | null;
  prLoading: boolean;
  fetching: boolean;
  fetchError: string | null;
};

const EMPTY: BranchSnapshot = {
  changes: null,
  loading: false,
  error: null,
  generation: 0,
  pr: null,
  prLoading: false,
  fetching: false,
  fetchError: null,
};

class BranchController {
  #snapshot: BranchSnapshot = EMPTY;
  #listeners = new Set<() => void>();
  #inflight = false;
  #again = false;
  /** Repo status generation the diff was last computed for (several views may report the same one). */
  #syncedGeneration = -1;
  /** Branch/upstream of the current PR lookup. */
  #prKey: string | null = null;
  #prSeq = 0;
  /** PR target the shown diff was computed with. */
  #prBaseUsed: string | null = null;

  constructor(readonly repoRoot: string) {}

  get snapshot(): BranchSnapshot {
    return this.#snapshot;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** Recomputes the diff once per repository status generation (agent turn end, file/git change, Refresh). */
  sync(generation: number): void {
    if (generation === this.#syncedGeneration) return;
    this.#syncedGeneration = generation;
    this.refresh();
  }

  /** Recomputes the branch diff; concurrent requests coalesce into one rerun. */
  refresh(): void {
    if (this.#inflight) {
      this.#again = true;
      return;
    }
    this.#inflight = true;
    this.#set({ loading: true });
    const prBase = this.#snapshot.pr?.pr?.baseBranch ?? null;
    const override = useBaseStore.getState().bases[cwdKey(this.repoRoot)] ?? null;
    gitApi
      .branchChanges(this.repoRoot, override, prBase)
      .then((changes) => {
        this.#prBaseUsed = prBase;
        this.#set({ changes, loading: false, error: null, generation: this.#snapshot.generation + 1 });
        this.#lookupPr(changes, false);
      })
      .catch((err) => this.#set({ loading: false, error: errorMessage(err) }))
      .finally(() => {
        this.#inflight = false;
        if (this.#again) {
          this.#again = false;
          this.refresh();
        }
      });
  }

  /** Re-queries the pull request now, bypassing the backend cache (manual Refresh). */
  refreshPr(): void {
    if (this.#snapshot.changes) this.#lookupPr(this.#snapshot.changes, true);
  }

  #lookupPr(changes: BranchChanges, force: boolean): void {
    // Keyed by what decides the PR: the checked-out branch and its upstream (none when detached).
    const key = changes.head && changes.remote ? `${changes.head}|${changes.upstream ?? ""}` : null;
    if (!force && key === this.#prKey) return;
    this.#prKey = key;
    const seq = ++this.#prSeq;
    if (key === null) {
      this.#set({ pr: null, prLoading: false });
      if (this.#prBaseUsed !== null) this.refresh();
      return;
    }
    // A different branch: the previous PR (and its target) no longer applies.
    if (!force) this.#set({ pr: null });
    if (!force && this.#prBaseUsed !== null) this.refresh();
    this.#set({ prLoading: true });
    gitApi
      .pullRequest(this.repoRoot, force)
      .then((pr) => {
        if (seq !== this.#prSeq) return;
        this.#set({ pr, prLoading: false });
        if ((pr.pr?.baseBranch ?? null) !== this.#prBaseUsed) this.refresh();
      })
      .catch((err) => {
        if (seq === this.#prSeq) this.#set({ pr: { provider: null, pr: null, note: errorMessage(err) }, prLoading: false });
      });
  }

  /** Fetches the base (or the requested base that is missing locally), then recomputes. */
  async fetch(): Promise<void> {
    const target = fetchTarget(this.#snapshot.changes);
    if (!target || this.#snapshot.fetching) return;
    this.#set({ fetching: true, fetchError: null });
    try {
      await gitApi.fetchBase(this.repoRoot, target);
      this.#set({ fetching: false });
    } catch (err) {
      this.#set({ fetching: false, fetchError: errorMessage(err) });
    }
    this.refresh();
  }

  dismissFetchError(): void {
    this.#set({ fetchError: null });
  }

  #set(patch: Partial<BranchSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...patch };
    for (const listener of this.#listeners) listener();
  }
}

/** The remote branch "Fetch" updates: a requested base missing locally first, else the base in use. */
export function fetchTarget(changes: BranchChanges | null): string | null {
  return changes?.requestedMissing ?? changes?.base?.name ?? null;
}

const controllers = new Map<string, BranchController>();

export function branchFor(repoRoot: string): BranchController {
  let controller = controllers.get(cwdKey(repoRoot));
  if (!controller) controllers.set(cwdKey(repoRoot), (controller = new BranchController(repoRoot)));
  return controller;
}

/** Default scope: Branch when a base resolves and the branch has commits beyond it, else Uncommitted. */
export function autoScope(changes: BranchChanges | null): ChangesScope | null {
  if (!changes) return null;
  return changes.base && changes.base.mergeBase !== changes.headOid ? "branch" : "uncommitted";
}

const noopSubscribe = () => () => undefined;

/**
 * Branch diff of `repoRoot`. While `active`, it is recomputed whenever the repository's status
 * generation changes; inactive views only read the last result (e.g. the tab badge).
 */
export function useBranch(repoRoot: string | null, active: boolean, repoGeneration: number): BranchSnapshot {
  const controller = repoRoot ? branchFor(repoRoot) : null;
  const snapshot = useSyncExternalStore(controller ? controller.subscribe : noopSubscribe, () => controller?.snapshot ?? EMPTY);
  useEffect(() => {
    if (active && controller && repoGeneration > 0) controller.sync(repoGeneration);
  }, [active, controller, repoGeneration]);
  return snapshot;
}
