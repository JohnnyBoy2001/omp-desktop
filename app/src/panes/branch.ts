/**
 * Branch scope of the Changes tab: the branch's net (pull request) diff against its base, the
 * branch's PR in any state (best-effort, never blocking; also looked up from git status alone for
 * the PR status tab, and without git status for the session rows' PR badge), the per-repository
 * base override and the explicit Fetch.
 */
import { useEffect, useSyncExternalStore } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { inTauri } from "../host/platform";
import { errorMessage, gitApi } from "./api";
import type { BranchChanges, PrLookup, PullRequest } from "./api";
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

/**
 * PR lookup key: what decides a branch's PR, the checked-out branch and its upstream (none when
 * detached). The diff and the status-driven lookups must agree on it to dedupe.
 */
function prKey(head: string | null, upstream: string | null): string | null {
  return head ? `${head}|${upstream ?? ""}` : null;
}

/**
 * PR lookup key of a lookup made without git status (session rows): whatever branch is checked
 * out. The first status-driven key replaces it without dropping its result.
 */
const CURRENT_BRANCH = "\0current";

/** The lookup's PR while it is open (draft included): the PR status tab, the PR link and the diff base. */
export function openPr(lookup: PrLookup | null): PullRequest | null {
  const pr = lookup?.pr ?? null;
  return pr && (pr.state === "open" || pr.state === "draft") ? pr : null;
}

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
  /** `#prSeq` of the PR query in flight (0: none); a recheck joins it. */
  #prPending = 0;
  /** Backoff retry of a lookup that ended with a note or error (`PR_RETRY_MS`). */
  #prRetry: number | undefined;
  /** PR target the shown diff was computed with. */
  #prBaseUsed: string | null = null;
  /** Views keeping the diff current (`useBranch` while active). */
  #activeViews = 0;
  /** Views keeping the PR rechecked (`watchPr`), and the stop of their shared schedule. */
  #prWatchers = 0;
  #stopPrSchedule: (() => void) | null = null;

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

  /** Registers a view that keeps the diff current; returns its release. */
  retain(): () => void {
    this.#activeViews++;
    return () => {
      this.#activeViews--;
    };
  }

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
    const prBase = openPr(this.#snapshot.pr)?.baseBranch ?? null;
    const override = useBaseStore.getState().bases[cwdKey(this.repoRoot)] ?? null;
    gitApi
      .branchChanges(this.repoRoot, override, prBase)
      .then((changes) => {
        this.#prBaseUsed = prBase;
        this.#set({ changes, loading: false, error: null, generation: this.#snapshot.generation + 1 });
        // No remote: no PR to look up (the status-driven lookup cannot tell; its note is replaced).
        this.#lookupPr(changes.remote ? prKey(changes.head, changes.upstream) : null, false);
        // A PR target the status-driven lookup found while this diff ran.
        this.#rebase();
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

  /**
   * Looks up the PR of the branch git status reports, without the branch diff (PR status tab). It
   * shares the snapshot, and the once-per-branch dedupe, with the diff's own lookup.
   */
  ensurePr(head: string | null, upstream: string | null): void {
    this.#lookupPr(prKey(head === "(detached)" ? null : head, upstream), false);
  }

  /** Re-queries the pull request now, bypassing the backend cache (manual Refresh). */
  refreshPr(): void {
    if (this.#prKey !== null) this.#lookupPr(this.#prKey, true);
  }

  /**
   * Asks the backend cache again for the current branch's PR: the once-per-branch dedupe would
   * never notice a PR opened after the push. Joins a query in flight; a newer lookup wins.
   */
  recheckPr(): void {
    if (this.#prKey !== null && this.#prPending !== this.#prSeq) this.#queryPr(false, true);
  }

  /**
   * Registers a view that keeps the PR current: rechecked now, on window focus and every two
   * minutes the document is visible, on one schedule however many views watch. Without a known
   * branch it first looks up whatever is checked out. Returns its release.
   */
  watchPr(): () => void {
    if (this.#prWatchers++ === 0) this.#stopPrSchedule = recheckSchedule(() => this.#recheckCurrent());
    this.#recheckCurrent();
    return () => {
      if (--this.#prWatchers > 0) return;
      this.#stopPrSchedule?.();
      this.#stopPrSchedule = null;
    };
  }

  #recheckCurrent(): void {
    if (this.#prKey !== null) this.recheckPr();
    else if (this.#prPending === 0) this.#lookupPr(CURRENT_BRANCH, false);
  }

  #lookupPr(key: string | null, force: boolean): void {
    if (!force && key === this.#prKey) return;
    const wasCurrent = this.#prKey === CURRENT_BRANCH;
    this.#prKey = key;
    ++this.#prSeq;
    if (key === null) {
      this.#set({ pr: null, prLoading: false });
      this.#rebase();
      return;
    }
    // A different branch: the previous PR (and its target) no longer applies. A lookup of the
    // checked-out branch named by git status refines one made without it: same branch, keep it.
    if (!force && !wasCurrent) {
      this.#set({ pr: null });
      this.#rebase();
    }
    this.#set({ prLoading: true });
    this.#queryPr(force, false);
  }

  /**
   * Queries the PR of the current key (`refresh` bypasses the backend cache); a newer lookup
   * discards it. A note or error (timed out, CLI busy or signed out) is retried with backoff,
   * bypassing the backend's cached note; `attempt` counts those retries.
   */
  #queryPr(refresh: boolean, recheck: boolean, attempt = 0): void {
    const seq = this.#prSeq;
    this.#prPending = seq;
    clearTimeout(this.#prRetry);
    gitApi
      .pullRequest(this.repoRoot, refresh)
      .then((pr) => {
        if (seq !== this.#prSeq) return;
        if (pr.note !== null) this.#retryPr(seq, attempt);
        // A recheck the CLI couldn't answer (signed out, timed out) keeps the known PR.
        if (recheck && pr.note !== null && this.#snapshot.pr?.pr) return;
        this.#set({ pr, prLoading: false });
        this.#rebase();
      })
      .catch((err) => {
        if (seq !== this.#prSeq) return;
        this.#retryPr(seq, attempt);
        if (!recheck) this.#set({ pr: { provider: null, pr: null, note: errorMessage(err) }, prLoading: false });
      })
      .finally(() => {
        if (this.#prPending === seq) this.#prPending = 0;
      });
  }

  /** Schedules retry `attempt + 1` of lookup `seq`, unless the retries ran out or another query took over. */
  #retryPr(seq: number, attempt: number): void {
    if (attempt >= PR_RETRY_MS.length) return;
    this.#prRetry = window.setTimeout(() => {
      if (seq === this.#prSeq && this.#prPending === 0) this.#queryPr(true, true, attempt + 1);
    }, PR_RETRY_MS[attempt]);
  }

  /**
   * Re-bases a diff computed with another PR target than the known one: now while a view keeps the
   * diff current, else at its next sync. Before the first diff there is nothing to re-base.
   */
  #rebase(): void {
    if (!this.#snapshot.changes || (openPr(this.#snapshot.pr)?.baseBranch ?? null) === this.#prBaseUsed) return;
    if (this.#activeViews > 0) this.refresh();
    else this.#syncedGeneration = -1;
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

/** Recheck period of a watched PR: the backend's no-PR cache TTL. */
const PR_RECHECK_MS = 2 * 60_000;
/** Delays of the retries after a lookup ends with a note or error; a no-PR answer is never retried. */
const PR_RETRY_MS = [5_000, 15_000, 45_000];

/** Runs `recheck` on window focus and every `PR_RECHECK_MS` while the document is visible; returns the stop. */
function recheckSchedule(recheck: () => void): () => void {
  let timer: number | undefined;
  const schedule = () => {
    clearInterval(timer);
    timer = document.hidden ? undefined : window.setInterval(recheck, PR_RECHECK_MS);
  };
  schedule();
  window.addEventListener("focus", recheck);
  document.addEventListener("visibilitychange", schedule);
  return () => {
    clearInterval(timer);
    window.removeEventListener("focus", recheck);
    document.removeEventListener("visibilitychange", schedule);
  };
}

const noopSubscribe = () => () => undefined;

/**
 * Branch diff of `repoRoot`. While `active`, it is recomputed whenever the repository's status
 * generation changes, or a new PR target re-bases it; inactive views only read the last result
 * (e.g. the tab badge, the PR status tab).
 */
export function useBranch(repoRoot: string | null, active: boolean, repoGeneration: number): BranchSnapshot {
  const controller = repoRoot ? branchFor(repoRoot) : null;
  const snapshot = useSyncExternalStore(controller ? controller.subscribe : noopSubscribe, () => controller?.snapshot ?? EMPTY);
  useEffect(() => (active && controller ? controller.retain() : undefined), [active, controller]);
  useEffect(() => {
    if (active && controller && repoGeneration > 0) controller.sync(repoGeneration);
  }, [active, controller, repoGeneration]);
  return snapshot;
}

/**
 * Keeps the PR of `repoRoot`'s checked-out branch (git status `head`/`upstream`) looked up without
 * the branch diff: on every branch/upstream change and, while the branch tracks a remote branch,
 * on mount, window focus and every two minutes the document is visible, so a PR opened after the
 * push appears. Rechecks go through the backend cache, which bounds the `gh`/`az` calls.
 */
export function useBranchPr(repoRoot: string | null, head: string | null, upstream: string | null): void {
  const controller = repoRoot ? branchFor(repoRoot) : null;
  useEffect(() => {
    controller?.ensurePr(head, upstream);
  }, [controller, head, upstream]);
  const tracking = upstream !== null;
  useEffect(() => (controller && tracking ? controller.watchPr() : undefined), [controller, tracking]);
}

/**
 * PR (any state) of the branch checked out in `repoRoot`, for a session row. Every row of the
 * repository and its right panel share one controller, so one lookup serves them all; the rows
 * keep it current themselves (`watchPr`), no git status or mounted right panel needed.
 */
export function useSessionPr(repoRoot: string | null): PullRequest | null {
  const controller = inTauri && repoRoot ? branchFor(repoRoot) : null;
  const lookup = useSyncExternalStore(controller ? controller.subscribe : noopSubscribe, () => controller?.snapshot.pr ?? null);
  useEffect(() => controller?.watchPr(), [controller]);
  return lookup?.pr ?? null;
}
