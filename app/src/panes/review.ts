/** Shared Branch review contexts, native watcher gates and React subscription wiring. */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { cwdKey } from "../state";
import { gitApi } from "./api";
import { branchFor } from "./branch";
import type { BranchSnapshot } from "./branch";
import { joinPath, relativeTo } from "./paths";
import { ReviewCore, ReviewPersistence, reviewContextKey } from "./reviewCore";
import type { ReviewRenderState, ReviewSnapshot } from "./reviewCore";
import { subscribeFs } from "./watch";

let persistence: ReviewPersistence | null = null;
function reviewPersistence(): ReviewPersistence {
  return persistence ??= new ReviewPersistence({
    getItem: (key) => localStorage.getItem(key),
    setItem: (key, value) => localStorage.setItem(key, value),
  });
}

function contextFor(repoRoot: string, branch: BranchSnapshot): string | null {
  const changes = branch.changes;
  return changes?.base ? reviewContextKey(cwdKey(repoRoot), changes.head, changes.headOid, changes.base.name) : null;
}

class ReviewController {
  readonly core: ReviewCore;
  readonly repoRoot: string;
  readonly context: string;
  #views = new Map<symbol, string | null>();
  #stop: (() => void) | null = null;
  #current = false;

  constructor(repoRoot: string, context: string) {
    this.repoRoot = repoRoot;
    this.context = context;
    this.core = new ReviewCore(reviewPersistence(), (mergeBase, entries) => gitApi.branchReviewTokens(repoRoot, mergeBase, entries));
  }

  get active(): boolean { return this.#views.size > 0; }

  retain(owner: symbol, selected: string | null): () => void {
    this.#views.set(owner, selected);
    if (!this.#stop) {
      const stopBranch = branchFor(this.repoRoot).subscribe(() => this.sync());
      const stopFs = subscribeFs((change) => {
        if (relativeTo(change.root, this.repoRoot) === null && relativeTo(this.repoRoot, change.root) === null) return;
        if (change.git || change.overflow) {
          this.core.invalidate();
          return;
        }
        const changed = change.paths.map(cwdKey);
        const affected = Object.keys(this.core.snapshot.paths).filter((path) => {
          const abs = cwdKey(joinPath(this.repoRoot, path));
          return changed.some((candidate) => abs === candidate || abs.startsWith(`${candidate}\\`));
        });
        if (affected.length) this.core.invalidate(affected);
      });
      this.#stop = () => { stopBranch(); stopFs(); };
    }
    this.sync();
    return () => {
      this.#views.delete(owner);
      if (!this.#views.size) {
        this.#stop?.();
        this.#stop = null;
        this.#current = false;
        this.core.deactivate();
      } else this.sync();
    };
  }

  select(owner: symbol, selected: string | null): void {
    if (!this.#views.has(owner) || this.#views.get(owner) === selected) return;
    this.#views.set(owner, selected);
    this.sync();
  }

  sync(): void {
    const branch = branchFor(this.repoRoot).snapshot;
    const changes = branch.changes;
    const current = contextFor(this.repoRoot, branch) === this.context;
    if (!current || !changes?.base) {
      if (this.#current) this.core.invalidate();
      this.#current = false;
      return;
    }
    this.#current = true;
    this.core.configure({ context: this.context, mergeBase: changes.base.mergeBase, entries: changes.files,
      selected: [...new Set([...this.#views.values()].filter((path): path is string => path !== null))],
      complete: !changes.truncated, generation: branch.generation, loading: branch.loading, error: branch.error });
  }

  accept(state: ReviewRenderState): void {
    this.sync();
    if (this.#current && this.active) this.core.acceptSelected(this.context, state);
  }

  canMark(path: string, rendered: ReviewRenderState | null): boolean {
    this.sync();
    return this.#current && this.active && this.core.canMark(path, rendered);
  }

  mark(path: string, rendered: ReviewRenderState | null): boolean {
    return this.canMark(path, rendered) && this.core.mark(path, rendered);
  }
}

const controllers = new Map<string, ReviewController>();
function reviewFor(repoRoot: string, context: string): ReviewController {
  let controller = controllers.get(context);
  if (!controller) {
    // Live contexts are never discarded; inactive in-memory instances need not outlive persisted progress.
    if (controllers.size >= 20) {
      for (const [key, candidate] of controllers) {
        if (!candidate.active) {
          controllers.delete(key);
          if (controllers.size < 20) break;
        }
      }
    }
    controller = new ReviewController(repoRoot, context);
    controllers.set(context, controller);
  }
  return controller;
}

/** Manual Refresh is a gate now, rather than only when the asynchronous status result arrives. */
export function invalidateBranchReview(repoRoot: string): void {
  const root = cwdKey(repoRoot);
  for (const controller of controllers.values()) if (cwdKey(controller.repoRoot) === root && controller.active) controller.core.invalidate();
}

const EMPTY: ReviewSnapshot = { context: null, mergeBase: null, paths: {}, viewed: 0, checking: 0, errors: 0, notice: null, revision: 0 };

/** Renderer callbacks and actions are stable within a mounted context; no identities leak across a context switch. */
export function useBranchReview(repoRoot: string, branch: BranchSnapshot, selected: string | null) {
  const context = contextFor(repoRoot, branch);
  const controller = useMemo(() => context ? reviewFor(repoRoot, context) : null, [repoRoot, context]);
  const [owner] = useState(() => Symbol("branch-review-view"));
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const rendered = useRef<ReviewRenderState | null>(null);
  const mountedContext = useRef(controller);
  if (mountedContext.current !== controller) {
    mountedContext.current = controller;
    rendered.current = null;
  }
  const subscribe = useCallback((listener: () => void) => {
    if (!controller) return () => undefined;
    const release = controller.retain(owner, selectedRef.current);
    const unsubscribe = controller.core.subscribe(listener);
    return () => { unsubscribe(); release(); };
  }, [controller, owner]);
  const getSnapshot = useCallback(() => controller?.core.snapshot ?? EMPTY, [controller]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);
  useLayoutEffect(() => {
    controller?.select(owner, selected);
    controller?.sync();
  }, [controller, owner, selected, branch]);
  const onReviewStateChange = useCallback((state: ReviewRenderState) => {
    if (mountedContext.current !== controller || state.path !== selectedRef.current) return;
    controller?.sync();
    if (state.reviewEpoch !== controller?.core.snapshot.paths[state.path]?.epoch) return;
    rendered.current = state;
    controller?.accept(state);
  }, [controller]);
  const mark = useCallback((path: string) => {
    if (mountedContext.current === controller) controller?.mark(path, rendered.current);
  }, [controller]);
  const unmark = useCallback((path: string) => controller?.core.unmark(path), [controller]);
  const retry = useCallback((path: string) => {
    if (!controller || mountedContext.current !== controller) return;
    if (path === selectedRef.current) branchFor(controller.repoRoot).refresh();
    else controller.core.retry(path);
  }, [controller]);
  const reopen = useCallback((path: string) => controller?.core.setCollapsed(path, false), [controller]);
  const setCollapsed = useCallback((path: string, collapsed: boolean) => controller?.core.setCollapsed(path, collapsed), [controller]);
  const dismissNotice = useCallback(() => controller?.core.dismissNotice(), [controller]);
  // Read only: syncing here would publish an external-store update during React render.
  const canMark = (path: string) => snapshot.context === context && snapshot.mergeBase === branch.changes?.base?.mergeBase &&
    !branch.loading && !branch.error && !!controller?.core.canMark(path, rendered.current);
  return { context, snapshot, canMark, mark, unmark, retry, reopen, setCollapsed, dismissNotice, onReviewStateChange };
}
